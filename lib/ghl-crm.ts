import "server-only";
import { gunzipSync, gzipSync } from "node:zlib";
import { unstable_cache } from "next/cache";
import {
  ghl, ghlEnv, GHL_LIVE, primaryOpportunity, SALES_PIPELINE_ID, stageById,
  type GhlOpportunity,
} from "@/lib/ghl";
import type { Client, Property, ServiceRequest, RequestStatus } from "@/lib/types";

/**
 * GHL is HydroDam's CRM. Every HubSpot contact was migrated into it, and the
 * "HydroDam Sales" pipeline holds the ~200 people with a real opportunity.
 *
 * This maps contacts to Client + ServiceRequest, and attaches a Property only
 * where GHL actually holds a street address. An absent field stays absent and
 * the UI renders a dash.
 */

export const CRM_LIVE = GHL_LIVE;

type GhlContact = {
  id: string;
  firstName?: string | null;
  lastName?: string | null;
  contactName?: string | null;
  email?: string | null;
  phone?: string | null;
  address?: string | null;
  address1?: string | null;
  city?: string | null;
  state?: string | null;
  postalCode?: string | null;
  source?: string | null;
  tags?: string[];
  dateAdded?: string;
  dateUpdated?: string;
  customFields?: { id: string; value?: unknown }[];
  searchAfter?: unknown[];
};

/** Custom field holding the original HubSpot createdate, set on migrated contacts. */
const HUBSPOT_CREATED_FIELD = "7xlB1IOxvN7xKxsbqjee";

/** When we first met them: the HubSpot createdate for a migrated contact, else when GHL added them. */
export function createdAtFor(c: Pick<GhlContact, "customFields" | "dateAdded">): string {
  const raw = c.customFields?.find((f) => f.id === HUBSPOT_CREATED_FIELD)?.value;
  if (typeof raw === "string" && raw) {
    const iso = /^\d{4}-\d{2}-\d{2}$/.test(raw) ? `${raw}T00:00:00.000Z` : raw;
    if (!Number.isNaN(Date.parse(iso))) return new Date(iso).toISOString();
  }
  return c.dateAdded ?? new Date().toISOString();
}

/**
 * Contacts with no opportunity carry their old HubSpot lead status as a
 * migration tag (`hs-<key lowercased, spaces to dashes>`). Labels are the GHL
 * stage name where the old status maps onto a stage, otherwise HubSpot's own.
 */
const STATUS_TAG: Record<string, { status: RequestStatus; label: string }> = {
  "hs-new": { status: "new", label: "New Lead" },
  "hs-attempted_to_contact": { status: "contacted", label: "Attempted to Contact" },
  "hs-future-follow-up": { status: "contacted", label: "Future Follow Up" },
  "hs-bad_timing": { status: "contacted", label: "Bad Timing" },
  "hs-in_progress": { status: "assessment_scheduled", label: "Measurement Scheduled" },
  "hs-awiting-customer-measurements": { status: "assessed", label: "Awaiting Measurements" },
  "hs-open": { status: "assessed", label: "Estimate Needed" },
  "hs-itimized-estimate-pending": { status: "assessed", label: "Itemized Estimate Pending" },
  "hs-connected": { status: "assessed", label: "Estimate Created" },
  "hs-open_deal": { status: "converted", label: "Invoice Paid" },
  "hs-unqualified": { status: "unqualified", label: "Declined" },
  "hs-declined-itimized-estimate": { status: "unqualified", label: "Declined Itemized Estimate" },
  "hs-inadequate-contact-info": { status: "unqualified", label: "Inadequate Contact Info" },
};

// Said once per process so a new tag or stage shows up in the logs instead of
// quietly becoming a new lead.
const warned = new Set<string>();
function warnOnce(key: string, message: string): void {
  if (warned.has(key)) return;
  warned.add(key);
  console.warn(`[ghl-crm] ${message}`);
}

/** Where a contact's status lives, in the spec's order: opportunity, then migration tag, then new. */
export function statusFor(
  contact: Pick<GhlContact, "tags">,
  opp: GhlOpportunity | undefined,
): { status: RequestStatus; label?: string } {
  if (opp) {
    const stage = stageById(opp.pipelineStageId);
    if (!stage) warnOnce(`stage:${opp.pipelineStageId}`, `unknown HydroDam Sales stage ${opp.pipelineStageId}; add it to SALES_STAGES.`);
    if (opp.status === "won") return { status: "converted", label: stage?.name ?? "Won" };
    if (opp.status === "lost" || opp.status === "abandoned") {
      const word = opp.status === "lost" ? "Lost" : "Abandoned";
      return { status: "unqualified", label: stage ? `${word} at ${stage.name}` : word };
    }
    if (stage) return { status: stage.status, label: stage.name };
  }
  for (const tag of contact.tags ?? []) {
    const hit = STATUS_TAG[tag];
    if (hit) return hit;
    // hs-unmapped is the migration's own marker for a contact HubSpot had no status for.
    if (tag.startsWith("hs-") && tag !== "hs-unmapped") warnOnce(`tag:${tag}`, `unmapped status tag ${JSON.stringify(tag)}; treating as new.`);
  }
  return { status: "new" };
}

/** Opportunity names carry the calculator's own range: "Name: Sentinel Series ($6,400 to $8,500)". */
function rangeFromName(name: string): { lowCents?: number; highCents?: number } {
  const m = name.match(/\$([\d,]+)\s*to\s*\$([\d,]+)/);
  if (!m) return {};
  const n = (s: string) => Number(s.replace(/,/g, "")) * 100;
  return { lowCents: n(m[1]), highCents: n(m[2]) };
}

/**
 * Money is committed only when the opportunity is won or sits at Invoice Paid.
 * The website writes the calculator midpoint as monetaryValue on new leads, so
 * a value equal to that midpoint is flagged as estimated rather than invoiced.
 */
export function paidFrom(opps: GhlOpportunity[]): Client["paid"] {
  const paidOpp = opps
    .filter((o) => o.status === "won" || stageById(o.pipelineStageId)?.name === "Invoice Paid")
    .sort((a, b) => (b.lastStageChangeAt ?? "").localeCompare(a.lastStageChangeAt ?? ""))[0];
  if (!paidOpp) return undefined;

  const via = paidOpp.status === "won" ? "opportunity_won" : "invoice_paid_stage";
  const at = paidOpp.lastStageChangeAt ?? undefined;
  const range = rangeFromName(paidOpp.name ?? "");
  const mid = range.lowCents && range.highCents ? Math.round((range.lowCents + range.highCents) / 2) : undefined;
  const value = Number(paidOpp.monetaryValue);
  if (Number.isFinite(value) && value > 0) {
    const amountCents = Math.round(value * 100);
    return { via, at, amountCents, estimated: amountCents === mid };
  }
  return { via, at, amountCents: mid, estimated: Boolean(mid) };
}

function displayName(c: GhlContact): string {
  const name = [c.firstName, c.lastName].filter(Boolean).join(" ").trim();
  return name || c.contactName?.trim() || c.email || c.phone || "Unnamed contact";
}

export type CrmSnapshot = {
  clients: Client[];
  properties: Property[];
  requests: ServiceRequest[];
  fetchedAt: string;
  contactCount: number;
  opportunityCount: number;
  addressedCount: number;
  /** Contacts with a won or Invoice Paid opportunity. Zero is a real answer. */
  paidCount: number;
};

async function allContacts(): Promise<GhlContact[]> {
  const { locationId } = ghlEnv();
  const out: GhlContact[] = [];
  let searchAfter: unknown[] | undefined;
  let total = 0;
  for (;;) {
    const page = await ghl<{ contacts?: GhlContact[]; total?: number }>("POST", "/contacts/search", {
      locationId,
      pageLimit: 100,
      ...(searchAfter ? { searchAfter } : {}),
    });
    const rows = page.contacts ?? [];
    total = page.total ?? total;
    out.push(...rows);
    searchAfter = rows.at(-1)?.searchAfter;
    if (rows.length < 100 || !searchAfter) break;
  }
  if (out.length < total) console.warn(`[ghl-crm] paged ${out.length} contacts of ${total} reported`);
  return out;
}

async function allSalesOpportunities(): Promise<GhlOpportunity[]> {
  const { locationId } = ghlEnv();
  const out: GhlOpportunity[] = [];
  let cursor: { startAfter?: string | number; startAfterId?: string } = {};
  for (;;) {
    const params = new URLSearchParams({ location_id: locationId!, pipeline_id: SALES_PIPELINE_ID, status: "all", limit: "100" });
    if (cursor.startAfter !== undefined && cursor.startAfterId) {
      params.set("startAfter", String(cursor.startAfter));
      params.set("startAfterId", cursor.startAfterId);
    }
    const page = await ghl<{ opportunities?: GhlOpportunity[]; meta?: { startAfter?: number; startAfterId?: string } }>(
      "GET",
      `/opportunities/search?${params}`,
    );
    const rows = page.opportunities ?? [];
    out.push(...rows);
    if (rows.length < 100 || !page.meta?.startAfterId) break;
    cursor = { startAfter: page.meta.startAfter, startAfterId: page.meta.startAfterId };
  }
  return out;
}

/** The uncached pull. Throws on any failure so a broken pull is never cached as an empty CRM. */
export async function buildCrmSnapshot(): Promise<CrmSnapshot> {
  // Both are cursor-paged, so each chain is sequential; the two run side by
  // side. Page-number paging in parallel was tried and dropped: under the
  // location rate limit it came back ~800 contacts short. ghl() retries 429s.
  const [contacts, opportunities] = await Promise.all([allContacts(), allSalesOpportunities()]);
  if (!contacts.length) throw new Error("GHL returned no contacts: token, location or rate limit.");

  const oppsByContact = new Map<string, GhlOpportunity[]>();
  for (const o of opportunities) oppsByContact.set(o.contactId, [...(oppsByContact.get(o.contactId) ?? []), o]);

  const clients: Client[] = [];
  const properties: Property[] = [];
  const requests: ServiceRequest[] = [];
  let number = 1000;

  for (const c of contacts) {
    const id = `ghl_${c.id}`;
    const opps = oppsByContact.get(c.id) ?? [];
    const opp = primaryOpportunity(opps);
    const { status, label } = statusFor(c, opp);
    const name = displayName(c);
    const createdAt = createdAtFor(c);
    const leadSource = c.source?.trim() || (c.tags?.includes("hubspot-import") ? "CRM import" : "GHL");
    const street = (c.address1 ?? c.address)?.trim();

    clients.push({
      id,
      name,
      email: c.email ?? undefined,
      phone: c.phone ?? undefined,
      // GHL holds no property-type field for these contacts, so everything
      // reads residential until the office classifies them.
      type: "residential",
      leadSource,
      // Consent lives in our own ledger, not in GHL tags.
      smsConsent: false,
      tags: label ? [label] : [],
      createdAt,
      ghlContactId: c.id,
      crmStatus: status,
      crmStatusLabel: label,
      ghlOpportunityId: opp?.id,
      crmStageName: stageById(opp?.pipelineStageId)?.name,
      paid: paidFrom(opps),
    });

    if (street) {
      properties.push({
        id: `ghlp_${c.id}`,
        clientId: id,
        label: "Property",
        address: street,
        city: c.city ?? "",
        state: c.state ?? "",
        postalCode: c.postalCode ?? "",
      });
    }

    const range = rangeFromName(opp?.name ?? "");
    requests.push({
      id: `ghlr_${c.id}`,
      number: number++,
      clientId: id,
      propertyId: street ? `ghlp_${c.id}` : undefined,
      status,
      source: leadSource,
      title: opp?.name?.trim() || `Enquiry: ${name}`,
      estimateLowCents: range.lowCents,
      estimateHighCents: range.highCents,
      createdAt,
      // GHL's dateUpdated moves on any edit to the contact, tags included. It
      // is "last changed in the CRM", not "last spoken to".
      lastTouchAt: c.dateUpdated ?? undefined,
    });
  }

  return {
    clients,
    properties,
    requests,
    fetchedAt: new Date().toISOString(),
    contactCount: contacts.length,
    opportunityCount: opportunities.length,
    addressedCount: properties.length,
    paidCount: clients.filter((c) => c.paid).length,
  };
}

/**
 * Shared across server instances via the Next data cache, so one cold lambda
 * pays for the pull and the rest read it.
 *
 * A failure THROWS rather than returning null: the data cache stores whatever
 * the function returns, so a returned null would pin an empty CRM in front of
 * every visitor until the next revalidate. Errors are not cached.
 *
 * Stored gzipped: the plain JSON of ~3,400 contacts runs past the data cache's
 * 2MB per-entry limit, and an oversized entry is silently never stored.
 */
const cachedFetch = unstable_cache(
  async () => {
    const started = Date.now();
    const json = JSON.stringify(await buildCrmSnapshot());
    const packed = gzipSync(json).toString("base64");
    console.log(`[crm] GHL pull ${Date.now() - started}ms, ${json.length}B json, ${packed.length}B cached`);
    return packed;
  },
  ["ghl-crm-snapshot-v1-gz"],
  { revalidate: 300, tags: ["crm"] },
);

export async function fetchCrm(): Promise<CrmSnapshot | null> {
  if (!CRM_LIVE) return null;
  return JSON.parse(gunzipSync(Buffer.from(await cachedFetch(), "base64")).toString()) as CrmSnapshot;
}
