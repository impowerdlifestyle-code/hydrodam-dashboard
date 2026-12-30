import "server-only";
import { bookAssessmentForClient, reinstateAssessment, releaseCancelledAssessment } from "@/lib/booking";
import { db, DB_LIVE, ensureData, getClient, getStaff, getVisit, invalidate, moveVisit, propertyFor, updateVisit } from "@/lib/db";
import { findContact } from "@/lib/ghl-sync";
import {
  allAppointments, ASSESSMENT_CALENDAR_ID, calendarFor, CALENDAR_SYNC_LIVE, createAppointment, decideSync, forPage, getAppointment,
  hostOf, stateOfVisit, statusPath, syncedAppointments, updateAppointment,
  type Appointment, type Snapshot, type SyncState,
} from "@/lib/ghl-calendar";
import * as pg from "@/lib/supabase";
import type { Visit } from "@/lib/types";

/**
 * Keeps the Schedule and the GHL calendars the same.
 *
 * One pass does everything: carries changes across for visits already linked,
 * brings in bookings made in GHL, and sends out visits GHL has not seen. It
 * runs after every booking change here and every five minutes from cron, so a
 * push that fails is simply picked up by the next pass.
 */

const DAY = 86_400_000;
const PAST_DAYS = 2;
const FUTURE_DAYS = 90;
/** Longer than a run is allowed to take, so a killed run cannot overlap the next. */
const LOCK_SECONDS = 320;

type LinkRow = {
  visit_id: string; appointment_id: string; calendar_id: string;
  synced_start: string; synced_end: string; synced_state: SyncState;
};

export type CalendarSyncResult = {
  dryRun: boolean;
  skipped?: string;
  pulled: string[];
  pushed: string[];
  imported: string[];
  created: string[];
  needsReview: string[];
  errors: string[];
};

const links = () => pg.select<LinkRow>("ghl_visit_links", {
  select: "visit_id,appointment_id,calendar_id,synced_start,synced_end,synced_state", limit: "5000",
});

async function saveLink(visitId: string, appointmentId: string, s: Snapshot): Promise<void> {
  await pg.insert("ghl_visit_links", {
    visit_id: visitId, appointment_id: appointmentId, calendar_id: s.calendarId,
    synced_start: s.startISO, synced_end: s.endISO, synced_state: s.state, updated_at: new Date().toISOString(),
  }, { onConflict: "visit_id" });
}

const emailsOf = (v: Visit) => v.assignedTo.map((id) => getStaff(id)?.email).filter((e): e is string => Boolean(e));

const staffIdFor = (calendarId: string) => {
  const host = hostOf(calendarId);
  return db().staff.find((s) => s.active && s.email.toLowerCase() === host)?.id;
};

const KIND_TITLE: Record<Visit["kind"], string> = {
  assessment: "Assessment", measure: "Measure", install: "Install", service: "Service", thirty_day_check: "30-day check",
};

const label = (v: Visit) => `${getClient(v.clientId)?.name ?? v.clientId} ${v.scheduledStart}`;

function writeFor(v: Visit, s: Snapshot) {
  const prop = db().properties.find((p) => p.id === v.propertyId);
  return {
    ...s,
    title: `${KIND_TITLE[v.kind]}: ${getClient(v.clientId)?.name ?? "HydroDam customer"}`,
    address: prop ? `${prop.address}, ${prop.city}, ${prop.state} ${prop.postalCode}` : undefined,
  };
}

/** Carry a change made in GHL onto the visit. */
async function pull(v: Visit, a: Appointment): Promise<void> {
  if (a.state === "cancelled" && stateOfVisit(v.status) === "active") {
    await updateVisit(v.id, { status: "cancelled" });
    if (v.kind === "assessment") await releaseCancelledAssessment(v, "ghl");
    return;
  }
  for (const status of statusPath(v.status, a.state)) {
    await updateVisit(v.id, {
      status, ...(status === "completed" ? { completedAt: new Date().toISOString() } : {}),
    });
  }
  if (a.state !== "active") return;
  if (v.status === "cancelled" && v.kind === "assessment") await reinstateAssessment(v, a.startISO);
  const moved = Date.parse(v.scheduledStart) !== Date.parse(a.startISO) || Date.parse(v.scheduledEnd) !== Date.parse(a.endISO);
  const reassigned = calendarFor(v.kind, emailsOf(v)) !== a.calendarId;
  if (!moved && !reassigned) return;
  const host = staffIdFor(a.calendarId);
  await moveVisit(v.id, a.startISO, reassigned && host ? [host] : undefined, a.endISO);
}

export async function syncCalendar(opts: { dryRun?: boolean } = {}): Promise<CalendarSyncResult> {
  const dryRun = Boolean(opts.dryRun);
  const r: CalendarSyncResult = { dryRun, pulled: [], pushed: [], imported: [], created: [], needsReview: [], errors: [] };
  if (!DB_LIVE || !CALENDAR_SYNC_LIVE) return { ...r, skipped: "Calendar sync is not switched on." };
  if (!dryRun && !(await pg.rpc<boolean>("api_ghl_calendar_lock", { p_seconds: LOCK_SECONDS }))) {
    return { ...r, skipped: "Another calendar sync is running." };
  }
  try {
    await run(r, dryRun);
  } finally {
    if (!dryRun) await pg.rpc("api_ghl_calendar_unlock", {});
    invalidate();
  }
  return r;
}

async function run(r: CalendarSyncResult, dryRun: boolean): Promise<void> {
  const from = Date.now() - PAST_DAYS * DAY;
  const to = Date.now() + FUTURE_DAYS * DAY;
  await ensureData({ fresh: true });
  const [appointments, linkRows] = await Promise.all([syncedAppointments(from, to), links()]);
  const byId = new Map(appointments.map((a) => [a.id, a]));
  const linkedVisits = new Set(linkRows.map((l) => l.visit_id));
  const linkedAppointments = new Set(linkRows.map((l) => l.appointment_id));
  const inWindow = (iso: string) => Date.parse(iso) >= from && Date.parse(iso) <= to;

  const attempt = async (what: string, work: () => Promise<void>) => {
    try {
      await work();
    } catch (err) {
      r.errors.push(`${what}: ${err instanceof Error ? err.message.slice(0, 200) : String(err)}`);
    }
  };

  for (const link of linkRows) {
    const v = getVisit(link.visit_id);
    if (!v?.scheduledStart || !(inWindow(v.scheduledStart) || inWindow(link.synced_start) || byId.has(link.appointment_id))) continue;
    await attempt(label(v), async () => {
      const last: Snapshot = { startISO: link.synced_start, endISO: link.synced_end, state: link.synced_state, calendarId: link.calendar_id };
      const found = byId.get(link.appointment_id) ?? (await getAppointment(link.appointment_id));
      if (!found && last.state === "cancelled" && stateOfVisit(v.status) === "cancelled") return;
      const a: Appointment = found ?? { ...last, id: link.appointment_id, title: "", state: "cancelled" };
      const mine: Snapshot = {
        startISO: v.scheduledStart, endISO: v.scheduledEnd, state: stateOfVisit(v.status),
        calendarId: calendarFor(v.kind, emailsOf(v)) ?? link.calendar_id,
      };
      const decision = decideSync(mine, a, last);
      if (decision === "none") return;
      if (decision === "pull") {
        r.pulled.push(label(v));
        if (!dryRun) await pull(v, a);
      }
      if (decision === "push") {
        r.pushed.push(label(v));
        if (!dryRun) await updateAppointment(a.id, writeFor(v, mine));
      }
      if (!dryRun) await saveLink(v.id, a.id, decision === "push" ? mine : a);
    });
  }

  for (const a of appointments) {
    if (linkedAppointments.has(a.id) || a.calendarId !== ASSESSMENT_CALENDAR_ID || a.state !== "active" || Date.parse(a.startISO) < Date.now()) continue;
    await attempt(`${a.title} ${a.startISO}`, async () => {
      const client = a.contactId ? db().clients.find((c) => c.ghlContactId === a.contactId) : undefined;
      if (!client) {
        r.needsReview.push(`${a.title} ${a.startISO}: the GHL contact is not in the dashboard yet`);
        return;
      }
      const twin = db().visits.find(
        (v) => v.clientId === client.id && !linkedVisits.has(v.id) && stateOfVisit(v.status) === "active" &&
          v.scheduledStart && Date.parse(v.scheduledStart) === Date.parse(a.startISO)
      );
      if (twin) {
        r.imported.push(`${a.title} ${a.startISO} (already on the Schedule, linked)`);
        linkedVisits.add(twin.id);
        if (!dryRun) await saveLink(twin.id, a.id, a);
        return;
      }
      if (!propertyFor(client.id)) {
        r.needsReview.push(`${a.title} ${a.startISO}: add a service address to put it on the Schedule`);
        return;
      }
      r.imported.push(`${a.title} ${a.startISO}`);
      if (dryRun) return;
      const host = staffIdFor(a.calendarId);
      const booked = await bookAssessmentForClient({
        clientId: client.id,
        startISO: a.startISO,
        minutes: Math.round((Date.parse(a.endISO) - Date.parse(a.startISO)) / 60_000),
        staffIds: host ? [host] : [],
        fromGhl: true,
        // Older bookings get the reminder only; a confirmation days later would read as a new booking.
        confirm: Boolean(a.createdISO) && Date.now() - Date.parse(a.createdISO!) < DAY,
      });
      if (!booked.visitId) throw new Error(booked.message);
      linkedVisits.add(booked.visitId);
      await saveLink(booked.visitId, a.id, a);
    });
  }

  await ensureData({ fresh: true });
  for (const v of db().visits) {
    if (linkedVisits.has(v.id) || stateOfVisit(v.status) !== "active" || !v.scheduledStart || Date.parse(v.scheduledStart) < Date.now() || !inWindow(v.scheduledStart)) continue;
    await attempt(label(v), async () => {
      const calendarId = calendarFor(v.kind, emailsOf(v));
      if (!calendarId) {
        r.needsReview.push(`${label(v)}: nobody with a GHL calendar is assigned`);
        return;
      }
      const client = getClient(v.clientId);
      const contactId = client?.ghlContactId ?? (await findContact(client?.phone, client?.email))?.id;
      if (!contactId) {
        r.needsReview.push(`${label(v)}: no matching GHL contact`);
        return;
      }
      r.created.push(label(v));
      if (dryRun) return;
      const mine: Snapshot = { startISO: v.scheduledStart, endISO: v.scheduledEnd, state: "active", calendarId };
      await saveLink(v.id, await createAppointment(contactId, writeFor(v, mine)), mine);
    });
  }
}

/** For after(): never throws, because the booking it follows has already been saved. */
export async function syncCalendarQuietly(): Promise<void> {
  if (!CALENDAR_SYNC_LIVE) return;
  try {
    const result = await syncCalendar();
    if (result.errors.length || result.needsReview.length) console.warn("[calendar-sync]", JSON.stringify(result));
  } catch (err) {
    console.error("[calendar-sync] failed, cron will retry", err);
  }
}

export type GhlOnly = { id: string; title: string; startISO: string; endISO: string; calendarName: string; clientId?: string; needsAddress: boolean };

/** GHL appointments with no visit behind them, so the Schedule never hides one. Undefined when GHL cannot be read. */
export async function ghlOnlyAppointments(startMs: number, endMs: number): Promise<GhlOnly[] | undefined> {
  if (!CALENDAR_SYNC_LIVE) return [];
  try {
    const [all, linkRows] = await forPage(Promise.all([allAppointments(startMs, endMs), links()]));
    const linked = new Set(linkRows.map((l) => l.appointment_id));
    return all.filter((a) => !linked.has(a.id)).map((a) => {
      const client = a.contactId ? db().clients.find((c) => c.ghlContactId === a.contactId) : undefined;
      return {
        id: a.id, title: a.title, startISO: a.startISO, endISO: a.endISO, calendarName: a.calendarName, clientId: client?.id,
        needsAddress: a.calendarId === ASSESSMENT_CALENDAR_ID && Boolean(client) && !propertyFor(client!.id),
      };
    });
  } catch (err) {
    console.warn("[calendar-sync] could not read GHL for the Schedule", err);
    return undefined;
  }
}

/** The GHL appointment behind a visit, so moving it does not clash with itself. */
export async function appointmentIdFor(visitId: string): Promise<string | undefined> {
  const [row] = await pg.select<{ appointment_id: string }>("ghl_visit_links", {
    select: "appointment_id", visit_id: `eq.${visitId}`, limit: "1",
  });
  return row?.appointment_id;
}
