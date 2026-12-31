import "server-only";
import { ghl, ghlEnv, GHL_LIVE, GhlError } from "@/lib/ghl";
import type { VisitKind, VisitStatus } from "@/lib/types";

/**
 * HydroDam's GHL calendars: reading them, writing to them, and the rules for
 * which side wins. No database access here; lib/calendar-sync.ts does that.
 */

/** Off until the GHL token has the calendar scopes and migration 0011 is applied. */
export const CALENDAR_SYNC_LIVE = GHL_LIVE && process.env.GHL_CALENDAR_SYNC?.trim() === "on";

export const ASSESSMENT_CALENDAR_ID = "6v4VR3y54uMj1i8hQYQ2";
/** GHL allows one host on a personal calendar, and this one is Emma's. */
export const ASSESSMENT_HOST = "emma.scribner@thehydrodam.com";
const PERSONAL_CALENDAR: Record<string, string> = {
  "emma.scribner@thehydrodam.com": "CXHvQEIskRfDTA9WL5Nq",
  "info@thehydrodam.com": "JcxwoDyAH2OzN4rtRVrE",
};

/** The calendar a visit belongs on: assessments on Emma's booking calendar, anything else on its own host's. */
export function calendarFor(kind: VisitKind, assignedEmails: string[]): string | undefined {
  const emails = assignedEmails.map((e) => e.toLowerCase());
  if (kind === "assessment" && (emails.length === 0 || emails[0] === ASSESSMENT_HOST)) return ASSESSMENT_CALENDAR_ID;
  return emails.map((e) => PERSONAL_CALENDAR[e]).find(Boolean);
}

export function hostOf(calendarId: string): string | undefined {
  if (calendarId === ASSESSMENT_CALENDAR_ID) return ASSESSMENT_HOST;
  return Object.keys(PERSONAL_CALENDAR).find((email) => PERSONAL_CALENDAR[email] === calendarId);
}

export type SyncState = "active" | "cancelled" | "no_show" | "completed";

export function stateOfVisit(status: VisitStatus): SyncState {
  if (status === "cancelled" || status === "no_show" || status === "completed") return status;
  return status === "unscheduled" ? "cancelled" : "active";
}

export function stateOfAppointment(status: string, deleted?: boolean): SyncState {
  if (deleted) return "cancelled";
  switch (status) {
    case "cancelled":
    case "invalid":
      return "cancelled";
    case "noshow":
      return "no_show";
    case "showed":
    case "completed":
      return "completed";
    case "new":
    case "confirmed":
    case "active":
      return "active";
    default:
      throw new Error(`Unknown GHL appointment status ${JSON.stringify(status)}`);
  }
}

const APPOINTMENT_STATUS: Record<SyncState, string> = {
  active: "confirmed", cancelled: "cancelled", no_show: "noshow", completed: "showed",
};

/** A time without an offset could be off by hours, so it is refused rather than guessed. */
export function toISO(value: unknown): string {
  if (typeof value !== "string" || !/(Z|[+-]\d{2}:?\d{2})$/.test(value) || Number.isNaN(Date.parse(value))) {
    throw new Error(`GHL sent a time without a timezone: ${JSON.stringify(value)}`);
  }
  return new Date(value).toISOString();
}

export type Appointment = {
  id: string;
  calendarId: string;
  contactId?: string;
  title: string;
  startISO: string;
  endISO: string;
  state: SyncState;
  createdISO?: string;
};

type RawEvent = {
  id: string; calendarId: string; contactId?: string; title?: string; appointmentStatus?: string; deleted?: boolean;
  startTime: unknown; endTime: unknown; dateAdded?: unknown;
};

export const toAppointment = (e: RawEvent): Appointment => ({
  id: e.id,
  calendarId: e.calendarId,
  contactId: e.contactId || undefined,
  title: e.title?.trim() || "GHL appointment",
  startISO: toISO(e.startTime),
  endISO: toISO(e.endTime),
  state: stateOfAppointment(e.appointmentStatus ?? "", e.deleted),
  createdISO: e.dateAdded ? toISO(e.dateAdded) : undefined,
});

/* ------------------------------------------------------------- which side wins */

export type Snapshot = { startISO: string; endISO: string; state: SyncState; calendarId: string };

/** Once a booking is over on both sides, its time no longer matters. */
const same = (a: Snapshot, b: Snapshot): boolean =>
  a.state === b.state &&
  (a.state !== "active" ||
    (Date.parse(a.startISO) === Date.parse(b.startISO) &&
      Date.parse(a.endISO) === Date.parse(b.endISO) &&
      a.calendarId === b.calendarId));

/**
 * `last` is what both sides held after the previous sync. If GHL moved off it,
 * GHL wins, even when the dashboard changed too: that is where the office works.
 */
export function decideSync(visit: Snapshot, appointment: Snapshot, last: Snapshot): "none" | "relink" | "pull" | "push" {
  if (same(visit, appointment)) return same(visit, last) ? "none" : "relink";
  return same(appointment, last) ? "push" : "pull";
}

/** The database only allows a visit to complete by way of the crew's own steps. */
export function statusPath(from: VisitStatus, to: SyncState): VisitStatus[] {
  if (stateOfVisit(from) === to) return [];
  if (to === "active") return ["scheduled"];
  if (to !== "completed") return [to];
  const steps: VisitStatus[] = ["en_route", "in_progress", "completed"];
  return steps.slice(steps.indexOf(from) + 1);
}

/** For pages: the shared client retries for half a minute, which nobody waits for on a screen. */
export function forPage<T>(work: Promise<T>): Promise<T> {
  return Promise.race([
    work,
    new Promise<never>((_, reject) => setTimeout(() => reject(new Error("GHL took too long")), 6_000)),
  ]);
}

/* --------------------------------------------------------------------- the API */

const range = (startMs: number, endMs: number) => ({ locationId: ghlEnv().locationId!, startTime: String(startMs), endTime: String(endMs) });

async function eventsBy(who: { calendarId: string } | { userId: string }, startMs: number, endMs: number): Promise<Appointment[]> {
  const q = new URLSearchParams({ ...range(startMs, endMs), ...who });
  const { events } = await ghl<{ events: RawEvent[] }>("GET", `/calendars/events?${q}`);
  return events.map(toAppointment);
}

type Calendar = { id: string; name: string; isActive?: boolean; teamMembers?: { userId: string }[] };

async function calendars(): Promise<Calendar[]> {
  const q = new URLSearchParams({ locationId: ghlEnv().locationId! });
  return (await ghl<{ calendars: Calendar[] }>("GET", `/calendars/?${q}`)).calendars;
}

/** Everything on the calendars the dashboard writes to. */
export async function syncedAppointments(startMs: number, endMs: number): Promise<Appointment[]> {
  const ids = [ASSESSMENT_CALENDAR_ID, ...Object.values(PERSONAL_CALENDAR)];
  return (await Promise.all(ids.map((calendarId) => eventsBy({ calendarId }, startMs, endMs)))).flat();
}

/** Every active appointment on any HydroDam calendar, with the calendar's name, for the Schedule screen. */
export async function allAppointments(startMs: number, endMs: number): Promise<(Appointment & { calendarName: string })[]> {
  const list = (await calendars()).filter((c) => c.isActive !== false);
  const found = await Promise.all(
    list.map(async (c) => (await eventsBy({ calendarId: c.id }, startMs, endMs)).map((a) => ({ ...a, calendarName: c.name })))
  );
  return found.flat().filter((a) => a.state === "active");
}

export async function getAppointment(id: string): Promise<Appointment | undefined> {
  try {
    const res = await ghl<{ appointment?: RawEvent; event?: RawEvent }>("GET", `/calendars/events/appointments/${id}`);
    const raw = res.appointment ?? res.event;
    if (!raw) throw new Error(`GHL returned no appointment for ${id}`);
    return toAppointment(raw);
  } catch (err) {
    if (err instanceof GhlError && err.status === 404) return undefined;
    throw err;
  }
}

export type Busy = { email: string; startISO: string; endISO: string; appointmentId?: string };

/** The GHL user behind a calendar. A team calendar can list several, so its host is read off their personal one. */
function userOf(list: Calendar[], calendarId: string): string {
  const host = hostOf(calendarId);
  const own = host ? PERSONAL_CALENDAR[host] : calendarId;
  const userId = list.find((c) => c.id === own)?.teamMembers?.[0]?.userId;
  if (!userId) throw new Error(`GHL calendar ${own} has no host`);
  return userId;
}

/** When Emma and Mady are taken in GHL: appointments on any calendar, plus time they blocked off. */
export async function busyInGhl(startMs: number, endMs: number): Promise<Busy[]> {
  const list = await calendars();
  const perHost = await Promise.all(
    Object.entries(PERSONAL_CALENDAR).map(async ([email, calendarId]) => {
      const userId = userOf(list, calendarId);
      const q = new URLSearchParams({ ...range(startMs, endMs), userId });
      const [events, blocked] = await Promise.all([
        eventsBy({ userId }, startMs, endMs),
        ghl<{ events: { startTime: unknown; endTime: unknown; deleted?: boolean }[] }>("GET", `/calendars/blocked-slots?${q}`),
      ]);
      return [
        ...events.filter((e) => e.state === "active").map((e) => ({ email, startISO: e.startISO, endISO: e.endISO, appointmentId: e.id })),
        ...blocked.events.filter((e) => !e.deleted).map((e) => ({ email, startISO: toISO(e.startTime), endISO: toISO(e.endTime) })),
      ];
    })
  );
  return perHost.flat();
}

type AppointmentWrite = Snapshot & { title: string; address?: string };

/**
 * toNotify is off because the dashboard already sends the customer's
 * confirmation. Slot checks are off because the visit is already booked here;
 * GHL refusing it would only hide it from the office. With them off, GHL
 * insists on being told who a team calendar's booking is for.
 */
const bodyFor = async (w: AppointmentWrite) => ({
  calendarId: w.calendarId,
  assignedUserId: userOf(await calendars(), w.calendarId),
  title: w.title,
  startTime: w.startISO,
  endTime: w.endISO,
  appointmentStatus: APPOINTMENT_STATUS[w.state],
  ...(w.address ? { address: w.address, meetingLocationType: "custom" } : {}),
  ignoreDateRange: true,
  ignoreFreeSlotValidation: true,
  toNotify: false,
});

export async function createAppointment(contactId: string, w: AppointmentWrite): Promise<string> {
  const { id } = await ghl<{ id: string }>("POST", "/calendars/events/appointments", {
    ...(await bodyFor(w)), contactId, locationId: ghlEnv().locationId,
  });
  if (!id) throw new Error("GHL created an appointment without returning its id");
  return id;
}

export async function updateAppointment(id: string, w: AppointmentWrite): Promise<void> {
  await ghl("PUT", `/calendars/events/appointments/${id}`, await bodyFor(w));
}
