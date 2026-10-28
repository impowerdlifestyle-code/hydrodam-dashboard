#!/usr/bin/env node
// One-off, for the GHL cutover. Run after migration 0009, before deploying.
//
//   SUPABASE_URL=... SUPABASE_SERVICE_ROLE_KEY=... node scripts/backfill-ghl-ids.mjs           # dry run
//   SUPABASE_URL=... SUPABASE_SERVICE_ROLE_KEY=... node scripts/backfill-ghl-ids.mjs --commit  # writes
//
// Options: --ledger <path> (default ~/hd-ghl-migration/ledger.json)
//
// For every client promoted from HubSpot it sets clients.ghl_contact_id from the
// ledger. For every request promoted from a HubSpot lead (external_id hsr_<contact>)
// it rewrites external_id to ghlr_<ghl contact>, which is the id the GHL snapshot
// gives that lead, so the dashboard does not show the promoted row and the lead
// side by side. It also sets requests.ghl_opportunity_id where the ledger has one.
// Never overwrites a ghl_contact_id or ghl_opportunity_id that is already set.

import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

const args = process.argv.slice(2);
const commit = args.includes("--commit");
const ledgerPath = args.includes("--ledger") ? args[args.indexOf("--ledger") + 1] : join(homedir(), "hd-ghl-migration", "ledger.json");

const url = process.env.SUPABASE_URL;
const key = process.env.SUPABASE_SERVICE_ROLE_KEY;
if (!url || !key) {
  console.error("SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY must be set.");
  process.exit(1);
}

/** @type {Record<string, { contact: string; opportunity?: string }>} */
const ledger = JSON.parse(readFileSync(ledgerPath, "utf8"));
const headers = { apikey: key, Authorization: `Bearer ${key}`, "Content-Type": "application/json" };

async function selectAll(table, query) {
  const rows = [];
  for (let offset = 0; ; offset += 1000) {
    const u = new URL(`${url}/rest/v1/${table}`);
    for (const [k, v] of Object.entries({ ...query, order: "id.asc", limit: "1000", offset: String(offset) })) u.searchParams.set(k, v);
    const res = await fetch(u, { headers });
    if (!res.ok) throw new Error(`select ${table} ${res.status}: ${(await res.text()).slice(0, 300)}`);
    const page = await res.json();
    rows.push(...page);
    if (page.length < 1000) return rows;
  }
}

async function patch(table, id, values) {
  const u = new URL(`${url}/rest/v1/${table}`);
  u.searchParams.set("id", `eq.${id}`);
  const res = await fetch(u, { method: "PATCH", headers: { ...headers, Prefer: "return=minimal" }, body: JSON.stringify(values) });
  if (!res.ok) throw new Error(`patch ${table} ${id} ${res.status}: ${(await res.text()).slice(0, 300)}`);
}

const clients = await selectAll("clients", { select: "id,company_id,hubspot_contact_id,ghl_contact_id", hubspot_contact_id: "not.is.null" });
const taken = new Map(
  (await selectAll("clients", { select: "id,company_id,ghl_contact_id", ghl_contact_id: "not.is.null" })).map((c) => [`${c.company_id}:${c.ghl_contact_id}`, c.id]),
);

const clientPlan = [];
const report = { clientsWithHubspotId: clients.length, alreadySet: 0, notInLedger: [], conflicts: [], duplicateTargets: [] };
for (const c of clients) {
  const ghlId = ledger[c.hubspot_contact_id]?.contact;
  if (!ghlId) { report.notInLedger.push(`${c.id} (hubspot ${c.hubspot_contact_id})`); continue; }
  if (c.ghl_contact_id === ghlId) { report.alreadySet++; continue; }
  if (c.ghl_contact_id) { report.conflicts.push(`${c.id}: has ${c.ghl_contact_id}, ledger says ${ghlId}`); continue; }
  const slot = `${c.company_id}:${ghlId}`;
  if (taken.has(slot)) { report.duplicateTargets.push(`${c.id}: ${ghlId} already on client ${taken.get(slot)}`); continue; }
  taken.set(slot, c.id);
  clientPlan.push({ id: c.id, values: { ghl_contact_id: ghlId } });
}

const requests = (await selectAll("requests", { select: "id,external_id,ghl_opportunity_id", external_id: "like.hsr*" }))
  .filter((r) => r.external_id.startsWith("hsr_"));
const requestPlan = [];
const requestReport = { promotedFromHubspot: requests.length, notInLedger: [] };
for (const r of requests) {
  const entry = ledger[r.external_id.slice("hsr_".length)];
  if (!entry) { requestReport.notInLedger.push(`${r.id} (${r.external_id})`); continue; }
  const values = { external_id: `ghlr_${entry.contact}` };
  if (entry.opportunity && !r.ghl_opportunity_id) values.ghl_opportunity_id = entry.opportunity;
  requestPlan.push({ id: r.id, values });
}

console.log(JSON.stringify({
  mode: commit ? "commit" : "dry-run",
  ledgerEntries: Object.keys(ledger).length,
  clients: { ...report, toSet: clientPlan.length },
  requests: { ...requestReport, toUpdate: requestPlan.length },
  sample: { clients: clientPlan.slice(0, 5), requests: requestPlan.slice(0, 5) },
}, null, 2));

if (!commit) {
  console.log("\nDry run. Nothing written. Re-run with --commit to apply.");
  process.exit(0);
}

let done = 0;
for (const { id, values } of clientPlan) { await patch("clients", id, values); done++; }
for (const { id, values } of requestPlan) { await patch("requests", id, values); done++; }
console.log(`\nWrote ${done} rows.`);
