import { test } from "node:test";
import assert from "node:assert/strict";
import { createdAtFor, paidFrom, statusFor } from "@/lib/ghl-crm";
import { stageByName, type GhlOpportunity, type SalesStageName } from "@/lib/ghl";

const opp = (stage: SalesStageName, status: GhlOpportunity["status"] = "open", extra: Partial<GhlOpportunity> = {}): GhlOpportunity => ({
  id: "o1", pipelineId: "ridgVG1bDKN8V4sjBAR6", pipelineStageId: stageByName(stage).id, status, contactId: "c1", ...extra,
});

test("the opportunity wins over the migration tag", () => {
  assert.deepEqual(statusFor({ tags: ["hs-unqualified"] }, opp("Estimate Created")), { status: "assessed", label: "Estimate Created" });
});

test("won is converted, lost and abandoned are unqualified", () => {
  assert.equal(statusFor({}, opp("Invoice Paid", "won")).status, "converted");
  assert.deepEqual(statusFor({}, opp("Estimate Needed", "lost")), { status: "unqualified", label: "Lost at Estimate Needed" });
  assert.equal(statusFor({}, opp("New Lead", "abandoned")).status, "unqualified");
});

test("tag-only contacts map through the old lead status", () => {
  assert.deepEqual(statusFor({ tags: ["hubspot-import", "hs-future-follow-up"] }, undefined), { status: "contacted", label: "Future Follow Up" });
  assert.deepEqual(statusFor({ tags: ["hs-declined-itimized-estimate"] }, undefined), { status: "unqualified", label: "Declined Itemized Estimate" });
  assert.deepEqual(statusFor({ tags: ["hs-awiting-customer-measurements"] }, undefined), { status: "assessed", label: "Awaiting Measurements" });
});

test("no opportunity and no tag is new", () => {
  assert.deepEqual(statusFor({ tags: ["hs-unmapped"] }, undefined), { status: "new" });
  assert.deepEqual(statusFor({}, undefined), { status: "new" });
});

test("paid only from won or Invoice Paid", () => {
  assert.equal(paidFrom([opp("Estimate Created", "open", { monetaryValue: 5000 })]), undefined);
  assert.deepEqual(paidFrom([opp("Estimate Created", "won", { monetaryValue: 7450, lastStageChangeAt: "2026-10-01T00:00:00Z" })]), {
    via: "opportunity_won", at: "2026-10-01T00:00:00Z", amountCents: 745000, estimated: false,
  });
  assert.equal(paidFrom([opp("Invoice Paid")])?.via, "invoice_paid_stage");
});

test("a value equal to the calculator midpoint is flagged estimated; no value falls back to the midpoint", () => {
  const name = "Ada: Sentinel Series ($6,400 to $8,500)";
  assert.equal(paidFrom([opp("Invoice Paid", "won", { name, monetaryValue: 7450 })])?.estimated, true);
  assert.deepEqual(paidFrom([opp("Invoice Paid", "won", { name, monetaryValue: 0 })]), { via: "opportunity_won", at: undefined, amountCents: 745000, estimated: true });
  assert.deepEqual(paidFrom([opp("Invoice Paid", "won")]), { via: "opportunity_won", at: undefined, amountCents: undefined, estimated: false });
});

test("createdAt uses the HubSpot created date field, else dateAdded", () => {
  const dateAdded = "2026-10-28T17:52:09.279Z";
  assert.equal(createdAtFor({ dateAdded, customFields: [{ id: "7xlB1IOxvN7xKxsbqjee", value: "2026-09-07T00:00:00.000Z" }] }), "2026-09-07T00:00:00.000Z");
  assert.equal(createdAtFor({ dateAdded, customFields: [{ id: "7xlB1IOxvN7xKxsbqjee", value: "2024-03-15" }] }), "2024-03-15T00:00:00.000Z");
  assert.equal(createdAtFor({ dateAdded, customFields: [{ id: "7xlB1IOxvN7xKxsbqjee", value: "not a date" }] }), dateAdded);
  assert.equal(createdAtFor({ dateAdded, customFields: [{ id: "other", value: "2024-03-15" }] }), dateAdded);
  assert.equal(createdAtFor({ dateAdded }), dateAdded);
});
