import { test } from "node:test";
import assert from "node:assert/strict";
import {
  ASSESSMENT_CALENDAR_ID, calendarFor, createAppointment, decideSync, hostOf, stateOfAppointment, stateOfVisit, statusPath, toISO, updateAppointment, type Snapshot,
} from "@/lib/ghl-calendar";

const EMMA = "emma.scribner@thehydrodam.com";
const MADY = "info@thehydrodam.com";
const at = (hour: number, extra: Partial<Snapshot> = {}): Snapshot => ({
  startISO: `2027-01-04T${hour}:00:00.000Z`, endISO: `2027-01-04T${hour + 1}:00:00.000Z`, state: "active", calendarId: ASSESSMENT_CALENDAR_ID, ...extra,
});

test("nothing changed is nothing to do, whatever the timestamp format", () => {
  assert.equal(decideSync(at(15), at(15), at(15, { startISO: "2027-01-04T10:00:00-05:00", endISO: "2027-01-04T16:00:00+00:00" })), "none");
});

test("the side that changed is the one that carries", () => {
  assert.equal(decideSync(at(17), at(15), at(15)), "push");
  assert.equal(decideSync(at(15), at(17), at(15)), "pull");
  assert.equal(decideSync(at(15, { state: "cancelled" }), at(15), at(15)), "push");
  assert.equal(decideSync(at(15), at(15, { state: "cancelled" }), at(15)), "pull");
  assert.equal(decideSync(at(15, { calendarId: "other" }), at(15), at(15)), "push");
});

test("GHL wins when both changed, and agreement only updates the link", () => {
  assert.equal(decideSync(at(17), at(18), at(15)), "pull");
  assert.equal(decideSync(at(17), at(17), at(15)), "relink");
});

test("two cancelled sides agree even if their times differ", () => {
  const off = { state: "cancelled" as const };
  assert.equal(decideSync(at(17, off), at(15, off), at(15, off)), "none");
});

test("assessments go on Emma's booking calendar, Mady's visits on Mady's own", () => {
  assert.equal(calendarFor("assessment", [EMMA]), ASSESSMENT_CALENDAR_ID);
  assert.equal(calendarFor("assessment", []), ASSESSMENT_CALENDAR_ID);
  assert.equal(hostOf(calendarFor("assessment", [MADY])!), MADY);
  assert.notEqual(calendarFor("install", [EMMA]), ASSESSMENT_CALENDAR_ID);
  assert.equal(calendarFor("install", []), undefined);
});

test("status words map, and an unknown one is refused", () => {
  assert.equal(stateOfAppointment("new"), "active");
  assert.equal(stateOfAppointment("noshow"), "no_show");
  assert.equal(stateOfAppointment("confirmed", true), "cancelled");
  assert.throws(() => stateOfAppointment("rescheduled"));
  assert.equal(stateOfVisit("en_route"), "active");
});

test("completing walks the steps the database allows", () => {
  assert.deepEqual(statusPath("scheduled", "completed"), ["en_route", "in_progress", "completed"]);
  assert.deepEqual(statusPath("in_progress", "completed"), ["completed"]);
  assert.deepEqual(statusPath("cancelled", "active"), ["scheduled"]);
  assert.deepEqual(statusPath("scheduled", "active"), []);
});

test("a time without an offset is refused", () => {
  assert.equal(toISO("2027-01-04T12:00:00-05:00"), "2027-01-04T17:00:00.000Z");
  assert.throws(() => toISO("2027-01-04 12:00:00"));
});

test("every write names the staff member, which GHL requires on a team calendar", async () => {
  const sent: { method: string; body: Record<string, unknown> }[] = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async (input: string | URL, init?: RequestInit) => {
    if (String(input).includes("/calendars/?")) {
      return Response.json({ calendars: [
        { id: ASSESSMENT_CALENDAR_ID, name: "Assessment", teamMembers: [{ userId: "someone-else" }, { userId: "emma" }] },
        { id: "CXHvQEIskRfDTA9WL5Nq", name: "Emma", teamMembers: [{ userId: "emma" }] },
        { id: "JcxwoDyAH2OzN4rtRVrE", name: "Mady", teamMembers: [{ userId: "mady" }] },
      ] });
    }
    sent.push({ method: init!.method!, body: JSON.parse(String(init!.body)) });
    return Response.json({ id: "appt" });
  }) as typeof fetch;
  try {
    await createAppointment("contact", { ...at(15), title: "Assessment" });
    await updateAppointment("appt", { ...at(16, { calendarId: "JcxwoDyAH2OzN4rtRVrE" }), title: "Measure" });
  } finally {
    globalThis.fetch = realFetch;
  }
  assert.deepEqual(sent.map((s) => [s.method, s.body.assignedUserId, s.body.toNotify]), [["POST", "emma", false], ["PUT", "mady", false]]);
});
