import "server-only";
import {
  ghl, ghlEnv, GHL_LIVE, GhlError, primaryOpportunity, SALES_PIPELINE_ID, stageById, stageByName,
  type GhlOpportunity, type OpportunityStatus, type SalesStageName,
} from "@/lib/ghl";
import * as pg from "@/lib/supabase";
import { SUPABASE_LIVE } from "@/lib/supabase";

/**
 * Pushing our own status changes into the contact's HydroDam Sales
 * opportunity in GHL, per ~/hd-ghl-migration/CUTOVER_SPEC.md.
 *
 * Rules that keep a sync bug from damaging the office's pipeline:
 *
 *  - **Forward only** by stage position. A replayed or out-of-order step is a
 *    no-op, and a won opportunity is never touched.
 *  - A lost/declined can be recorded from any open state.
 *  - With no opportunity, one is created at the target stage. Money is never
 *    invented: monetaryValue is written only when an invoice is paid, and
 *    only as that invoice's own total.
 *
 * Failures are logged and swallowed. GHL being down is not a reason to fail
 * the write that already landed in our own database.
 */

type Transition = { entity: string; from: string; to: string };

type Target = { kind: "stage"; stage: SalesStageName; won?: boolean } | { kind: "lost" };

const TARGET_FOR: Record<string, Target> = {
  "request:contacted": { kind: "stage", stage: "Attempted Contact" },
  "request:assessment_scheduled": { kind: "stage", stage: "Measurement Scheduled" },
  "request:assessed": { kind: "stage", stage: "Itemized Estimate Pending" },
  "quote:sent": { kind: "stage", stage: "Estimate Created" },
  "invoice:paid": { kind: "stage", stage: "Invoice Paid", won: true },
  "request:unqualified": { kind: "lost" },
  "quote:declined": { kind: "lost" },
};

export const targetFor = (t: Transition): Target | undefined => TARGET_FOR[`${t.entity}:${t.to}`];

type OppState = Pick<GhlOpportunity, "id" | "pipelineStageId" | "status">;

export type Decision =
  | { action: "none"; reason: string }
  | { action: "create"; pipelineStageId: string; status: OpportunityStatus; monetaryValue?: number }
  | { action: "update"; id: string; body: { pipelineStageId?: string; status?: OpportunityStatus; monetaryValue?: number } };

/** @param paidCents the paid invoice's total, written as monetaryValue only on a move to won. */
export function decide(opp: OppState | undefined, target: Target, paidCents?: number): Decision {
  if (opp?.status === "won") return { action: "none", reason: `opportunity ${opp.id} is won` };

  if (target.kind === "lost") {
    if (!opp) return { action: "none", reason: "no opportunity to mark lost" };
    if (opp.status !== "open") return { action: "none", reason: `opportunity ${opp.id} is already ${opp.status}` };
    return { action: "update", id: opp.id, body: { status: "lost" } };
  }

  const stage = stageByName(target.stage);
  const status: OpportunityStatus = target.won ? "won" : "open";
  const money = target.won && paidCents && paidCents > 0 ? { monetaryValue: paidCents / 100 } : {};
  if (!opp) return { action: "create", pipelineStageId: stage.id, status, ...money };

  const current = stageById(opp.pipelineStageId)?.position ?? -1;
  if (stage.position < current) {
    return { action: "none", reason: `opportunity ${opp.id} is past ${target.stage}` };
  }
  if (stage.position === current && opp.status === status) {
    return { action: "none", reason: `opportunity ${opp.id} is already at ${target.stage}` };
  }
  // A lost opportunity at or behind the target is reopened there: the office
  // has just done something forward with this person, such as re-sending a quote.
  return { action: "update", id: opp.id, body: { pipelineStageId: stage.id, status, ...money } };
}

/** The one backwards move: a cancelled assessment, only while it still sits where the booking put it. */
export function decideUnbook(opp: OppState | undefined): Decision {
  const booked = stageByName("Measurement Scheduled");
  if (!opp || opp.status !== "open" || opp.pipelineStageId !== booked.id) {
    return { action: "none", reason: "not at Measurement Scheduled" };
  }
  return { action: "update", id: opp.id, body: { pipelineStageId: stageByName("Attempted Contact").id } };
}

async function salesOpportunity(contactId: string): Promise<GhlOpportunity | undefined> {
  const params = new URLSearchParams({
    location_id: ghlEnv().locationId!,
    pipeline_id: SALES_PIPELINE_ID,
    contact_id: contactId,
    status: "all",
    limit: "100",
  });
  const page = await ghl<{ opportunities?: GhlOpportunity[] }>("GET", `/opportunities/search?${params}`);
  return primaryOpportunity((page.opportunities ?? []).filter((o) => o.contactId === contactId && o.pipelineId === SALES_PIPELINE_ID));
}

async function contactName(contactId: string): Promise<string> {
  const { contact } = await ghl<{ contact?: { firstName?: string | null; lastName?: string | null; contactName?: string | null; email?: string | null } }>(
    "GET",
    `/contacts/${contactId}`,
  );
  const name = [contact?.firstName, contact?.lastName].filter(Boolean).join(" ").trim();
  return name || contact?.contactName?.trim() || contact?.email || "HydroDam enquiry";
}

async function apply(contactId: string, decision: Decision, label: string, retarget?: (opp: GhlOpportunity) => Decision): Promise<void> {
  if (decision.action === "none") {
    console.info(`[crm-sync] contact ${contactId} ${label}: ${decision.reason}`);
    return;
  }
  if (decision.action === "update") {
    await ghl("PUT", `/opportunities/${decision.id}`, decision.body);
    console.info(`[crm-sync] opportunity ${decision.id} ${label} -> ${JSON.stringify(decision.body)}`);
    return;
  }
  try {
    await ghl("POST", "/opportunities/", {
      pipelineId: SALES_PIPELINE_ID,
      locationId: ghlEnv().locationId,
      pipelineStageId: decision.pipelineStageId,
      status: decision.status,
      ...(decision.monetaryValue ? { monetaryValue: decision.monetaryValue } : {}),
      name: await contactName(contactId),
      contactId,
    });
    console.info(`[crm-sync] contact ${contactId} ${label}: created opportunity at ${stageById(decision.pipelineStageId)?.name}`);
  } catch (err) {
    // Another writer made one between our search and the create: apply the rules to that one instead.
    if (!(err instanceof GhlError && err.status === 400 && err.body.includes("OPPORTUNITY_NO_DUPLICATE")) || !retarget) throw err;
    const existingId = (JSON.parse(err.body) as { meta?: { existingId?: string } }).meta?.existingId;
    if (!existingId) throw err;
    const { opportunity } = await ghl<{ opportunity: GhlOpportunity }>("GET", `/opportunities/${existingId}`);
    const next = retarget(opportunity);
    if (next.action !== "create") await apply(contactId, next, label);
  }
}

async function note(contactId: string, body: string): Promise<void> {
  await ghl("POST", `/contacts/${contactId}/notes`, { body });
}

export async function unbookAssessment(contactId: string | undefined, noteBody: string): Promise<void> {
  if (!contactId || !GHL_LIVE) return;
  try {
    await apply(contactId, decideUnbook(await salesOpportunity(contactId)), "assessment cancelled");
    await note(contactId, noteBody);
  } catch (err) {
    console.warn("[crm-sync] unbook push failed", contactId, err);
  }
}

async function effectsFor({ entity, from, to }: Transition): Promise<string[]> {
  if (!SUPABASE_LIVE) return [];
  const [row] = await pg.select<{ effects: string[] }>("status_transitions", {
    select: "effects",
    entity: `eq.${entity}`,
    from_status: `eq.${from}`,
    to_status: `eq.${to}`,
    limit: "1",
  });
  return row?.effects ?? [];
}

/**
 * @param contactId GHL contact id, from `clients.ghl_contact_id`. A client
 *   that was never a CRM contact simply has nothing to sync.
 */
export async function syncTransition(
  transition: Transition,
  contactId: string | undefined,
  context: { note?: string; paidCents?: number } = {},
): Promise<void> {
  if (!contactId || !GHL_LIVE) return;

  const target = targetFor(transition);
  if (target) {
    try {
      const label = `${transition.entity} ${transition.from} -> ${transition.to}`;
      await apply(contactId, decide(await salesOpportunity(contactId), target, context.paidCents), label, (opp) => decide(opp, target, context.paidCents));
    } catch (err) {
      console.warn("[crm-sync] stage push failed", transition, err);
    }
  }

  if (!context.note) return;
  try {
    // A crm.note.* effect means "tell the CRM what just happened"; the suffix
    // only names which event, and the caller supplies the wording.
    if ((await effectsFor(transition)).some((e) => e.startsWith("crm.note."))) await note(contactId, context.note);
  } catch (err) {
    console.warn("[crm-sync] note push failed", transition, err);
  }
}
