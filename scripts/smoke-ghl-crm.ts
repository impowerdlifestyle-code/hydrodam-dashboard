// Read-only: builds the GHL snapshot the dashboard would serve and prints counts.
//   set -a; . ~/.config/ghl/hydrodam.env; set +a
//   npm run smoke:ghl
import { buildCrmSnapshot } from "@/lib/ghl-crm";

async function main() {
const started = Date.now();
const snap = await buildCrmSnapshot();
const ms = Date.now() - started;

const byStatus: Record<string, number> = {};
for (const r of snap.requests) byStatus[r.status] = (byStatus[r.status] ?? 0) + 1;
const byLabel: Record<string, number> = {};
for (const c of snap.clients) byLabel[c.crmStatusLabel ?? "(none)"] = (byLabel[c.crmStatusLabel ?? "(none)"] ?? 0) + 1;
const paid = snap.clients.filter((c) => c.paid);

console.log(JSON.stringify({
  ms,
  contacts: snap.contactCount,
  opportunities: snap.opportunityCount,
  withOpportunity: snap.clients.filter((c) => c.ghlOpportunityId).length,
  addressed: snap.addressedCount,
  requestsByStatus: byStatus,
  labels: byLabel,
  paid: {
    count: snap.paidCount,
    byVia: Object.fromEntries(["opportunity_won", "invoice_paid_stage"].map((v) => [v, paid.filter((c) => c.paid?.via === v).length])),
    withAmount: paid.filter((c) => c.paid?.amountCents).length,
    estimated: paid.filter((c) => c.paid?.estimated).length,
  },
  createdBeforeImportStart: snap.clients.filter((c) => c.createdAt < "2026-09-18").length,
  createdAtRange: [snap.clients.map((c) => c.createdAt).sort()[0], snap.clients.map((c) => c.createdAt).sort().at(-1)],
  sample: snap.requests.filter((_, i) => i % Math.floor(snap.requests.length / 5) === 0).slice(0, 5).map((r) => {
    const c = snap.clients.find((x) => x.id === r.clientId)!;
    return { request: r.id, client: c.id, status: r.status, label: c.crmStatusLabel, stage: c.crmStageName, opportunity: c.ghlOpportunityId, title: r.title, source: r.source, paid: c.paid };
  }),
}, null, 2));
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
