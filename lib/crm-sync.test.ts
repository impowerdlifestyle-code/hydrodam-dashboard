import { test, before, beforeEach } from "node:test";
import assert from "node:assert/strict";
import type { SalesStageName } from "@/lib/ghl";

// GHL_LIVE and SUPABASE_LIVE are read at module load, so crm-sync is imported
// only after these are set. Every fetch is mocked below; nothing leaves the process.
process.env.GHL_PIT_TOKEN = "test-token";
process.env.GHL_LOCATION_ID = "loc_test";
process.env.SUPABASE_URL = "http://supabase.test";
process.env.SUPABASE_SERVICE_ROLE_KEY = "test-key";

let decide: typeof import("@/lib/crm-sync").decide;
let decideUnbook: typeof import("@/lib/crm-sync").decideUnbook;
let syncTransition: typeof import("@/lib/crm-sync").syncTransition;
let unbookAssessment: typeof import("@/lib/crm-sync").unbookAssessment;
let stageByName: typeof import("@/lib/ghl").stageByName;
before(async () => {
  ({ decide, decideUnbook, syncTransition, unbookAssessment } = await import("@/lib/crm-sync"));
  ({ stageByName } = await import("@/lib/ghl"));
});

const id = (name: SalesStageName) => stageByName(name).id;
const opp = (stage: SalesStageName, status: "open" | "won" | "lost" | "abandoned" = "open") => ({
  id: "opp1",
  pipelineId: "ridgVG1bDKN8V4sjBAR6",
  pipelineStageId: id(stage),
  status,
  contactId: "c1",
  updatedAt: "2026-10-01T00:00:00Z",
});

// ------------------------------------------------------------ pure decisions

test("moves forward", () => {
  assert.deepEqual(decide(opp("Attempted Contact"), { kind: "stage", stage: "Estimate Created" }), {
    action: "update", id: "opp1", body: { pipelineStageId: id("Estimate Created"), status: "open" },
  });
});

test("never moves backwards", () => {
  assert.equal(decide(opp("Estimate Needed"), { kind: "stage", stage: "Attempted Contact" }).action, "none");
});

test("same stage is a no-op", () => {
  assert.equal(decide(opp("Estimate Created"), { kind: "stage", stage: "Estimate Created" }).action, "none");
});

test("never touches a won opportunity", () => {
  assert.equal(decide(opp("Invoice Paid", "won"), { kind: "stage", stage: "Invoice Paid", won: true }).action, "none");
  assert.equal(decide(opp("Estimate Created", "won"), { kind: "lost" }).action, "none");
});

test("invoice paid marks won, including when already at the Invoice Paid stage", () => {
  assert.deepEqual(decide(opp("Estimate Created"), { kind: "stage", stage: "Invoice Paid", won: true }), {
    action: "update", id: "opp1", body: { pipelineStageId: id("Invoice Paid"), status: "won" },
  });
  assert.deepEqual(decide(opp("Invoice Paid"), { kind: "stage", stage: "Invoice Paid", won: true }), {
    action: "update", id: "opp1", body: { pipelineStageId: id("Invoice Paid"), status: "won" },
  });
});

test("lost from any open stage, never from closed or absent", () => {
  for (const stage of ["New Lead", "Measurement Scheduled", "Estimate Created"] as const) {
    assert.deepEqual(decide(opp(stage), { kind: "lost" }), { action: "update", id: "opp1", body: { status: "lost" } });
  }
  assert.equal(decide(opp("Estimate Needed", "lost"), { kind: "lost" }).action, "none");
  assert.equal(decide(opp("Estimate Needed", "abandoned"), { kind: "lost" }).action, "none");
  assert.equal(decide(undefined, { kind: "lost" }).action, "none");
});

test("creates at the target stage when there is no opportunity", () => {
  assert.deepEqual(decide(undefined, { kind: "stage", stage: "Measurement Scheduled" }), {
    action: "create", pipelineStageId: id("Measurement Scheduled"), status: "open",
  });
});

test("a lost opportunity reopens only at or past where it was", () => {
  assert.deepEqual(decide(opp("Estimate Created", "lost"), { kind: "stage", stage: "Estimate Created" }), {
    action: "update", id: "opp1", body: { pipelineStageId: id("Estimate Created"), status: "open" },
  });
  assert.equal(decide(opp("Estimate Created", "lost"), { kind: "stage", stage: "Attempted Contact" }).action, "none");
});

test("unbook only from Measurement Scheduled", () => {
  assert.deepEqual(decideUnbook(opp("Measurement Scheduled")), {
    action: "update", id: "opp1", body: { pipelineStageId: id("Attempted Contact") },
  });
  assert.equal(decideUnbook(opp("Estimate Needed")).action, "none");
  assert.equal(decideUnbook(opp("Measurement Scheduled", "lost")).action, "none");
  assert.equal(decideUnbook(undefined).action, "none");
});

// ------------------------------------------------------- with fetch mocked

type Call = { method: string; url: string; body?: unknown };
let calls: Call[] = [];
let routes: ((c: Call) => Response | undefined)[] = [];

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

beforeEach(() => {
  calls = [];
  routes = [];
  globalThis.fetch = (async (input: string | URL, init?: RequestInit) => {
    const call: Call = { method: init?.method ?? "GET", url: String(input), body: init?.body ? JSON.parse(String(init.body)) : undefined };
    calls.push(call);
    for (const r of routes) {
      const res = r(call);
      if (res) return res;
    }
    throw new Error(`unexpected fetch ${call.method} ${call.url}`);
  }) as typeof fetch;
});

const searchReturns = (opps: unknown[]) =>
  routes.push((c) => (c.method === "GET" && c.url.includes("/opportunities/search?") ? json({ opportunities: opps }) : undefined));
const effectsReturn = (effects: string[]) =>
  routes.push((c) => (c.url.startsWith("http://supabase.test/rest/v1/status_transitions") ? json([{ effects }]) : undefined));
const ok = (method: string, fragment: string, body: unknown = {}) =>
  routes.push((c) => (c.method === method && c.url.includes(fragment) ? json(body) : undefined));
const writes = () => calls.filter((c) => c.method !== "GET");

test("search is scoped to the contact and the HydroDam Sales pipeline", async () => {
  searchReturns([]);
  ok("GET", "/contacts/c1", { contact: { firstName: "Ada", lastName: "Lovelace" } });
  ok("POST", "/opportunities/");
  await syncTransition({ entity: "request", from: "new", to: "contacted" }, "c1");
  const search = new URL(calls[0].url);
  assert.equal(search.searchParams.get("contact_id"), "c1");
  assert.equal(search.searchParams.get("pipeline_id"), "ridgVG1bDKN8V4sjBAR6");
  assert.equal(search.searchParams.get("location_id"), "loc_test");
});

test("a backwards step writes nothing", async () => {
  searchReturns([opp("Estimate Needed")]);
  await syncTransition({ entity: "request", from: "new", to: "contacted" }, "c1");
  assert.deepEqual(writes(), []);
});

test("a forward step PUTs the stage", async () => {
  searchReturns([opp("Attempted Contact")]);
  ok("PUT", "/opportunities/opp1");
  await syncTransition({ entity: "quote", from: "draft", to: "sent" }, "c1");
  assert.deepEqual(writes(), [{ method: "PUT", url: "https://services.leadconnectorhq.com/opportunities/opp1", body: { pipelineStageId: id("Estimate Created"), status: "open" } }]);
});

test("no opportunity: creates one at the target stage, named for the contact, with no money", async () => {
  searchReturns([]);
  ok("GET", "/contacts/c1", { contact: { firstName: "Ada", lastName: "Lovelace" } });
  ok("POST", "/opportunities/");
  await syncTransition({ entity: "request", from: "contacted", to: "assessment_scheduled" }, "c1");
  assert.deepEqual(writes(), [{
    method: "POST",
    url: "https://services.leadconnectorhq.com/opportunities/",
    body: { pipelineId: "ridgVG1bDKN8V4sjBAR6", locationId: "loc_test", pipelineStageId: id("Measurement Scheduled"), status: "open", name: "Ada Lovelace", contactId: "c1" },
  }]);
});

test("a duplicate on create falls back to the existing opportunity and keeps the forward rule", async () => {
  searchReturns([]);
  ok("GET", "/contacts/c1", { contact: { firstName: "Ada" } });
  routes.push((c) => (c.method === "POST" && c.url.endsWith("/opportunities/") ? json({ message: "OPPORTUNITY_NO_DUPLICATE", meta: { existingId: "opp9" } }, 400) : undefined));
  ok("GET", "/opportunities/opp9", { opportunity: { ...opp("New Lead"), id: "opp9" } });
  ok("PUT", "/opportunities/opp9");
  await syncTransition({ entity: "request", from: "new", to: "contacted" }, "c1");
  assert.deepEqual(writes().at(-1), { method: "PUT", url: "https://services.leadconnectorhq.com/opportunities/opp9", body: { pipelineStageId: id("Attempted Contact"), status: "open" } });
});

test("a won opportunity is never written, even for a decline", async () => {
  searchReturns([opp("Invoice Paid", "won")]);
  await syncTransition({ entity: "quote", from: "sent", to: "declined" }, "c1");
  assert.deepEqual(writes(), []);
});

test("an open opportunity is preferred over a newer closed one", async () => {
  searchReturns([{ ...opp("Estimate Created", "lost"), id: "old", updatedAt: "2026-10-20T00:00:00Z" }, { ...opp("Attempted Contact"), id: "live" }]);
  ok("PUT", "/opportunities/live");
  await syncTransition({ entity: "request", from: "contacted", to: "assessment_scheduled" }, "c1");
  assert.equal(writes()[0].url, "https://services.leadconnectorhq.com/opportunities/live");
});

test("a crm.note effect writes the caller's note; hubspot.deal effects are ignored", async () => {
  searchReturns([opp("Measurement Scheduled")]);
  ok("PUT", "/opportunities/opp1");
  effectsReturn(["crm.note.assessment", "hubspot.deal.qualifiedtobuy"]);
  ok("POST", "/contacts/c1/notes");
  await syncTransition({ entity: "request", from: "assessment_scheduled", to: "assessed" }, "c1", { note: "Assessment completed." });
  assert.deepEqual(writes(), [
    { method: "PUT", url: "https://services.leadconnectorhq.com/opportunities/opp1", body: { pipelineStageId: id("Itemized Estimate Pending"), status: "open" } },
    { method: "POST", url: "https://services.leadconnectorhq.com/contacts/c1/notes", body: { body: "Assessment completed." } },
  ]);
});

test("no note without a crm.note effect", async () => {
  searchReturns([opp("Estimate Created")]);
  ok("PUT", "/opportunities/opp1");
  effectsReturn(["email.payment_receipt"]);
  await syncTransition({ entity: "invoice", from: "sent", to: "paid" }, "c1", { note: "Paid." });
  assert.equal(writes().filter((c) => c.url.includes("/notes")).length, 0);
});

test("GHL errors are swallowed", async () => {
  routes.push((c) => (c.url.includes("/opportunities/search?") ? json({ message: "bad" }, 400) : undefined));
  await assert.doesNotReject(syncTransition({ entity: "quote", from: "draft", to: "sent" }, "c1"));
});

test("no contact id, no calls", async () => {
  await syncTransition({ entity: "quote", from: "draft", to: "sent" }, undefined);
  assert.equal(calls.length, 0);
});

test("unbook steps back from Measurement Scheduled and notes it", async () => {
  searchReturns([opp("Measurement Scheduled")]);
  ok("PUT", "/opportunities/opp1");
  ok("POST", "/contacts/c1/notes");
  await unbookAssessment("c1", "Cancelled.");
  assert.deepEqual(writes(), [
    { method: "PUT", url: "https://services.leadconnectorhq.com/opportunities/opp1", body: { pipelineStageId: id("Attempted Contact") } },
    { method: "POST", url: "https://services.leadconnectorhq.com/contacts/c1/notes", body: { body: "Cancelled." } },
  ]);
});

test("unbook leaves a lead the office has moved on alone, but still notes it", async () => {
  searchReturns([opp("Estimate Needed")]);
  ok("POST", "/contacts/c1/notes");
  await unbookAssessment("c1", "Cancelled.");
  assert.deepEqual(writes().map((c) => c.url), ["https://services.leadconnectorhq.com/contacts/c1/notes"]);
});

test("invoice paid writes the paid invoice total, in dollars, and nothing when there is no amount", async () => {
  assert.deepEqual(decide(opp("Estimate Created"), { kind: "stage", stage: "Invoice Paid", won: true }, 745_050), {
    action: "update", id: "opp1", body: { pipelineStageId: id("Invoice Paid"), status: "won", monetaryValue: 7450.5 },
  });
  assert.deepEqual(decide(undefined, { kind: "stage", stage: "Invoice Paid", won: true }, 100_000), {
    action: "create", pipelineStageId: id("Invoice Paid"), status: "won", monetaryValue: 1000,
  });
  assert.equal("monetaryValue" in (decide(opp("Estimate Created"), { kind: "stage", stage: "Invoice Paid", won: true }) as { body: object }).body, false);
  assert.equal("monetaryValue" in (decide(opp("Attempted Contact"), { kind: "stage", stage: "Estimate Created" }, 5000) as { body: object }).body, false);
});

test("the paid amount reaches the PUT", async () => {
  searchReturns([opp("Estimate Created")]);
  ok("PUT", "/opportunities/opp1");
  effectsReturn([]);
  await syncTransition({ entity: "invoice", from: "sent", to: "paid" }, "c1", { note: "Paid.", paidCents: 320_000 });
  assert.deepEqual(writes()[0].body, { pipelineStageId: id("Invoice Paid"), status: "won", monetaryValue: 3200 });
});
