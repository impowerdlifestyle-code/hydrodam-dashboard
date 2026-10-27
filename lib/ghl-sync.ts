import * as pg from "@/lib/supabase";
import { toE164 } from "@/lib/telnyx";

/**
 * Keeps GHL's do-not-disturb and consent tags in line with our own records,
 * so the GHL sub-account can never text or email someone who opted out here.
 *
 * One direction only: we set DND and remove consent tags, and add consent tags
 * for a positive yes. We never clear a DND. If someone opted out and later
 * opted back in, that is flagged for a person to look at.
 */

const API = "https://services.leadconnectorhq.com";
const TOKEN = process.env.GHL_PIT_TOKEN;
const LOCATION = process.env.GHL_LOCATION_ID;
export const GHL_LIVE = Boolean(TOKEN && LOCATION);

const TAG = { sms_transactional: "sms-consent", sms_marketing: "sms-marketing-consent" } as const;

type GhlContact = {
  id: string;
  phone?: string | null;
  tags?: string[];
  dndSettings?: { SMS?: { status?: string }; Email?: { status?: string } };
};

async function ghl<T>(method: string, path: string, body?: unknown): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    const res = await fetch(`${API}${path}`, {
      method,
      headers: {
        Authorization: `Bearer ${TOKEN}`,
        Version: "2021-07-28",
        "Content-Type": "application/json",
        Accept: "application/json",
      },
      body: body === undefined ? undefined : JSON.stringify(body),
      cache: "no-store",
    });
    if ((res.status === 429 || res.status >= 500) && attempt < 4) {
      await new Promise((r) => setTimeout(r, 3000 * (attempt + 1)));
      continue;
    }
    const text = await res.text();
    if (!res.ok) throw new Error(`GHL ${method} ${path.split("?")[0]} ${res.status}: ${text.slice(0, 200)}`);
    return (text ? JSON.parse(text) : {}) as T;
  }
}

async function findContact(phone?: string | null, email?: string | null): Promise<GhlContact | undefined> {
  const tries: Record<string, string>[] = [];
  const e164 = phone ? toE164(phone) : "";
  if (e164.length >= 12) tries.push({ number: e164 });
  if (email) tries.push({ email: email.toLowerCase() });
  for (const q of tries) {
    const params = new URLSearchParams({ locationId: LOCATION!, ...q });
    const d = await ghl<{ contact?: { id: string } }>("GET", `/contacts/search/duplicate?${params}`);
    if (d.contact?.id) {
      return (await ghl<{ contact: GhlContact }>("GET", `/contacts/${d.contact.id}`)).contact;
    }
  }
  return undefined;
}

const dndOn = (c: GhlContact, ch: "SMS" | "Email") => c.dndSettings?.[ch]?.status === "active";

async function setDnd(c: GhlContact, ch: "SMS" | "Email", message: string) {
  await ghl("PUT", `/contacts/${c.id}`, { dndSettings: { [ch]: { status: "active", message } } });
}

async function removeTags(c: GhlContact, tags: string[]) {
  const present = tags.filter((t) => c.tags?.includes(t));
  if (present.length) await ghl("DELETE", `/contacts/${c.id}/tags`, { tags: present });
  return present.length;
}

/** Called right after the dashboard records a text opt-out (STOP, or the office). */
export async function pushSmsOptOut(phone: string, email?: string | null): Promise<void> {
  if (!GHL_LIVE) return;
  const c = await findContact(phone, email);
  if (!c) return;
  if (!dndOn(c, "SMS")) await setDnd(c, "SMS", "Opted out of texts (HydroDam dashboard)");
  await removeTags(c, Object.values(TAG));
}

export type GhlSyncResult = {
  dryRun: boolean;
  smsDnd: number;
  emailDnd: number;
  tagsAdded: number;
  tagsRemoved: number;
  notInGhl: string[];
  needsReview: string[];
  errors: string[];
};

type ConsentRow = {
  client_id: string | null;
  phone: string | null;
  email: string | null;
  channel: "sms_transactional" | "sms_marketing" | "email_marketing";
  granted: boolean;
};

async function resendUnsubscribed(): Promise<string[]> {
  const key = process.env.RESEND_API_KEY;
  if (!key) throw new Error("RESEND_API_KEY is not set");
  const get = async <T>(path: string): Promise<T> => {
    const res = await fetch(`https://api.resend.com${path}`, { headers: { Authorization: `Bearer ${key}` }, cache: "no-store" });
    if (!res.ok) throw new Error(`Resend ${path} ${res.status}`);
    return res.json() as Promise<T>;
  };
  const audiences = await get<{ data: { id: string }[] }>("/audiences");
  const out = new Set<string>();
  for (const a of audiences.data) {
    const contacts = await get<{ data: { email: string; unsubscribed: boolean }[] }>(`/audiences/${a.id}/contacts`);
    for (const c of contacts.data) if (c.unsubscribed) out.add(c.email.toLowerCase());
  }
  return [...out];
}

export async function syncGhl(opts: { dryRun: boolean }): Promise<GhlSyncResult> {
  if (!GHL_LIVE) throw new Error("GHL_PIT_TOKEN / GHL_LOCATION_ID are not set");
  const r: GhlSyncResult = { dryRun: opts.dryRun, smsDnd: 0, emailDnd: 0, tagsAdded: 0, tagsRemoved: 0, notInGhl: [], needsReview: [], errors: [] };

  const [consents, clients, unsubscribed] = await Promise.all([
    pg.select<ConsentRow>("v_current_consent", { select: "client_id,phone,email,channel,granted" }),
    pg.select<{ id: string; phone: string | null; email: string | null; display_name: string | null }>("clients", {
      select: "id,phone,email,display_name",
    }),
    resendUnsubscribed(),
  ]);
  const clientById = new Map(clients.map((c) => [c.id, c]));

  const people = new Map<string, { label: string; phone?: string | null; email?: string | null; state: Partial<Record<ConsentRow["channel"], boolean>> }>();
  for (const row of consents) {
    const c = row.client_id ? clientById.get(row.client_id) : undefined;
    const key = row.client_id ?? row.phone ?? row.email ?? "";
    const p = people.get(key) ?? { label: c?.display_name || row.client_id?.slice(0, 8) || row.phone || row.email || "?", phone: row.phone ?? c?.phone, email: row.email ?? c?.email, state: {} };
    p.state[row.channel] = row.granted;
    people.set(key, p);
  }

  for (const p of people.values()) {
    try {
      const smsRevoked = p.state.sms_transactional === false;
      const c = await findContact(p.phone, p.email);
      if (!c) {
        if (p.state.sms_transactional || p.state.sms_marketing || smsRevoked) r.notInGhl.push(p.label);
        continue;
      }
      if (smsRevoked) {
        if (!dndOn(c, "SMS")) {
          r.smsDnd++;
          if (!opts.dryRun) await setDnd(c, "SMS", "Opted out of texts (HydroDam dashboard)");
        }
        const stale = Object.values(TAG).filter((t) => c.tags?.includes(t));
        r.tagsRemoved += stale.length;
        if (!opts.dryRun) await removeTags(c, stale);
        continue;
      }
      if (p.state.sms_marketing === false && c.tags?.includes(TAG.sms_marketing)) {
        r.tagsRemoved++;
        if (!opts.dryRun) await removeTags(c, [TAG.sms_marketing]);
      }
      const want = (["sms_transactional", "sms_marketing"] as const).filter((ch) => p.state[ch]).map((ch) => TAG[ch]);
      const missing = want.filter((t) => !c.tags?.includes(t));
      if (missing.length && !c.phone) continue; // consent is to a number; a GHL record without one has nothing to text
      if (missing.length && dndOn(c, "SMS")) {
        r.needsReview.push(`${p.label}: consent on record but SMS DND is on in GHL`);
        continue;
      }
      if (missing.length) {
        r.tagsAdded += missing.length;
        if (!opts.dryRun) await ghl("POST", `/contacts/${c.id}/tags`, { tags: missing });
      }
    } catch (e) {
      r.errors.push(`${p.label}: ${e instanceof Error ? e.message : String(e)}`);
    }
  }

  for (const email of unsubscribed) {
    try {
      const c = await findContact(null, email);
      if (!c || dndOn(c, "Email")) continue;
      r.emailDnd++;
      if (!opts.dryRun) await setDnd(c, "Email", "Unsubscribed via HydroDam email link");
    } catch (e) {
      r.errors.push(`${email}: ${e instanceof Error ? e.message : String(e)}`);
    }
  }
  return r;
}
