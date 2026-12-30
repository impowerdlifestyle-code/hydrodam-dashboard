"use server";

import { headers } from "next/headers";
import { after } from "next/server";
import { revalidatePath } from "next/cache";
import { AGREEMENT_VERSION, ESIGN_CONSENT } from "@/lib/agreement";
import {
  DB_LIVE, db, addTeammate, approveQuote, clockIn, clockOut, convertQuoteToJob, createInvoice,
  addOpening, createQuote, createVisit, ensureData, getJob, getQuote, getRequest, getVisit,
  moveVisit, openingsFor, realClientId, realRequestId, recordPayment, removeOpening, saveChecklist,
  saveProperty, getClient, existingClientId,
  setTeammateActive, toggleAutomation, updateInvoice, updateJob, updateQuote, updateRequest,
  updateVisit,
} from "@/lib/db";
import { specFor } from "@/lib/pricing";
import { mintPortalLink, portalOrigin, revokePortalLinks } from "@/lib/portal";
import { bookAssessmentForClient, cancelAssessmentByOffice, confirmOfficeBooking, ghlClash, textOnMyWay } from "@/lib/booking";
import { appointmentIdFor, syncCalendarQuietly } from "@/lib/calendar-sync";
import { syncTransition } from "@/lib/crm-sync";
import { CALENDAR_SYNC_LIVE } from "@/lib/ghl-calendar";
import { requireSession } from "@/lib/session";
import { logChange } from "@/lib/text-automations";
import { currentStaff } from "@/lib/whoami";
import type {
  InvoiceKind, JobStatus, OpeningType, PaymentMethod, RequestStatus, Role, Series, VisitKind,
  VisitStatus,
} from "@/lib/types";

/**
 * Every write the office and field UI can perform.
 *
 * One dispatcher rather than forty exported functions: the controls are small
 * and repetitive (a select, a button, a two-field form), and a discriminated
 * union keeps them type-checked at both ends while the client bundle stays a
 * single generic component. The union is the list of things this app can do.
 */

export type OpsInput =
  | { kind: "request.status"; id: string; status: RequestStatus }
  | { kind: "request.assign"; id: string; userId: string }
  | { kind: "request.schedule"; id: string; startISO: string; minutes: number; staffIds: string[] }
  | { kind: "client.schedule"; clientId: string; startISO: string; minutes: number; staffIds: string[] }
  | { kind: "request.quote"; id: string; series: Series }
  | { kind: "quote.send"; id: string }
  | { kind: "quote.decline"; id: string }
  | { kind: "quote.approve"; id: string; signerName: string }
  | { kind: "quote.job"; id: string }
  | { kind: "job.status"; id: string; status: JobStatus }
  | { kind: "job.fabrication"; id: string; stage: string }
  | { kind: "job.visit"; id: string; visitKind: VisitKind; startISO: string; minutes: number; staffIds: string[] }
  | { kind: "job.invoice"; id: string; invoiceKind: InvoiceKind }
  | { kind: "visit.status"; id: string; status: VisitStatus }
  | { kind: "visit.move"; id: string; startISO: string; staffIds?: string[] }
  | { kind: "visit.cancelAssessment"; id: string }
  | { kind: "visit.notes"; id: string; notes: string }
  | { kind: "invoice.send"; id: string }
  | { kind: "invoice.void"; id: string }
  | { kind: "invoice.pay"; id: string; amountCents: number; method: PaymentMethod; reference?: string }
  | { kind: "automation.toggle"; id: string; armed: boolean }
  | { kind: "team.add"; name: string; email: string; phone?: string; role: Role; hourlyCents: number }
  | { kind: "team.active"; id: string; active: boolean }
  | { kind: "clock.in"; userId: string; jobId?: string; visitId?: string }
  | { kind: "clock.out"; userId: string }
  | { kind: "checklist.save"; visitId: string; answers: Record<string, string>; submit: boolean }
  | {
      kind: "property.save"; clientId: string; label?: string; address: string; city: string;
      postalCode: string; floodZone?: string; accessNotes?: string;
    }
  | {
      kind: "opening.add"; propertyId: string; label: string; type: OpeningType;
      widthIn: number; protectionHeightIn: number; surface?: string;
    }
  | { kind: "opening.remove"; id: string }
  | { kind: "portal.link"; clientId: string; quoteId?: string; jobId?: string }
  | { kind: "portal.revoke"; clientId: string };

export type OpsResult = {
  ok: boolean;
  message: string;
  href?: string;
  /** Shown once, for copying. A portal token is never recoverable afterwards. */
  reveal?: string;
};

/** Anything that changes what should be on the GHL calendar. An address can release a GHL booking waiting on one. */
const CALENDAR_KINDS = new Set<OpsInput["kind"]>([
  "request.schedule", "client.schedule", "job.visit", "visit.status", "visit.move", "visit.cancelAssessment", "property.save",
]);

const endOf = (startISO: string, minutes: number) => new Date(Date.parse(startISO) + minutes * 60_000).toISOString();
const clashMessage = (name: string) => `${name} already has something on the GHL calendar at that time.`;

const NEEDS_DB = "Connect Supabase first — this writes to the database.";

export async function runOps(input: OpsInput): Promise<OpsResult> {
  await requireSession();
  await ensureData({ fresh: true });

  try {
    const result = await dispatch(input);
    if (result.ok && CALENDAR_KINDS.has(input.kind)) after(syncCalendarQuietly);
    revalidateEverything();
    return result;
  } catch (err) {
    return { ok: false, message: humanise(err) };
  }
}

/**
 * The database refuses illegal moves rather than trusting the UI to hide them,
 * so its errors are the ones a user sees. They arrive wrapped in PostgREST's
 * JSON envelope; this pulls out the sentence a person can act on.
 */
function humanise(err: unknown): string {
  const raw = err instanceof Error ? err.message : String(err);
  const match = raw.match(/"message":"([^"]+)"/);
  const message = match ? match[1].replace(/\\"/g, '"') : raw;

  if (/a visit needs a client and a property on file/.test(message)) {
    return "Add the service address to this client first — a visit has to have somewhere to go.";
  }
  if (/already assigned to overlapping visit/.test(message)) {
    return "That crew member is already booked over this window.";
  }
  if (/cannot be completed without a submitted QA checklist/.test(message)) {
    return "The QA checklist has to be signed off before this job can complete.";
  }
  if (/cannot be approved without a recorded signature/.test(message)) {
    return "A quote needs a recorded signature before it can be approved.";
  }
  if (/missing required fields/.test(message)) {
    return "Some required checklist answers are still blank.";
  }
  if (/answers must be keyed by field id/.test(message)) {
    return "That checklist submission was keyed by question text, not field id.";
  }
  const transition = message.match(/^(\w+) cannot move from (\w+) to (\w+)$/);
  if (transition) {
    return `A ${transition[1]} cannot go from ${transition[2].replace(/_/g, " ")} to ${transition[3].replace(/_/g, " ")}.`;
  }
  return message;
}

/**
 * Mirror a quote's move into the contact's GHL opportunity.
 *
 * Read after the write, not before: the database is what decides whether the
 * move was legal, so syncing off the intended status would push a stage change
 * for a transition Postgres refused.
 */
/**
 * The origin a customer's portal link should point at.
 *
 * It used to be the request's own Host header, so minting while on a
 * deployment-specific preview URL — hydrodam-dashboard-5p4f08i7d-….vercel.app —
 * produced a ninety-day customer link on a hostname that stops resolving as
 * soon as the next deploy supersedes it. The canonical origin is a setting, not
 * something to read off whichever URL the office happened to be browsing.
 */

/** The GHL contact behind any request, job or invoice, if it came from the CRM. */
function contactFor(clientId: string | undefined): string | undefined {
  return clientId ? getClient(clientId)?.ghlContactId : undefined;
}

async function pushQuoteStage(
  quoteId: string,
  from: string | undefined,
  to: string,
  note?: string,
): Promise<void> {
  if (!from || from === to) return;
  const quote = getQuote(quoteId);
  if (quote?.status !== to) return;
  const contactId = getClient(quote.clientId)?.ghlContactId;
  await syncTransition({ entity: "quote", from, to }, contactId, { note });
}

function revalidateEverything(): void {
  for (const path of ["/", "/requests", "/quotes", "/jobs", "/schedule", "/invoices", "/clients", "/team", "/automations", "/reports", "/field"]) {
    revalidatePath(path, "layout");
  }
}

async function dispatch(input: OpsInput): Promise<OpsResult> {
  switch (input.kind) {
    // ------------------------------------------------------------ requests

    case "request.status": {
      const before = getRequest(input.id);
      const { requestId } = await realRequestId(input.id);
      // The first time anyone moves a lead off `new`, that IS the first
      // response. The Requests screen reports speed to lead off this.
      const patch: Parameters<typeof updateRequest>[1] = { status: input.status };
      if (!before?.firstResponseAt && input.status !== "new") {
        patch.firstResponseAt = new Date().toISOString();
      }
      await updateRequest(requestId, patch);
      // The journey the customer sees in the portal is the same one Mady sees
      // as a pipeline stage. crm-sync maps each step to its GHL stage.
      if (before && before.status !== input.status) {
        await syncTransition({ entity: "request", from: before.status, to: input.status }, contactFor(before.clientId), {
          note: input.status === "assessed" ? "Assessment completed. Marked in HydroDam Ops." : undefined,
        });
      }
      return { ok: true, message: `Moved to ${input.status.replace(/_/g, " ")}.` };
    }

    case "request.assign": {
      const { requestId } = await realRequestId(input.id);
      await updateRequest(requestId, { assignedTo: input.userId });
      return { ok: true, message: input.userId ? "Assigned." : "Unassigned." };
    }

    case "client.schedule":
      return bookAssessmentForClient(input);

    case "request.schedule": {
      if (!DB_LIVE) return { ok: false, message: NEEDS_DB };
      const before = getRequest(input.id);
      const clash = await ghlClash(input.staffIds, input.startISO, endOf(input.startISO, input.minutes));
      if (clash) return { ok: false, message: clashMessage(clash) };
      const { requestId, clientId } = await realRequestId(input.id);
      await createVisit({
        requestId,
        kind: "assessment",
        title: "On-site assessment",
        startISO: input.startISO,
        minutes: input.minutes,
        staffIds: input.staffIds,
      });
      if (before && before.status !== "assessment_scheduled") {
        await syncTransition({ entity: "request", from: before.status, to: "assessment_scheduled" }, contactFor(before.clientId));
      }
      confirmOfficeBooking(clientId, input.startISO, input.minutes);
      return { ok: true, message: "Assessment booked. The customer gets a confirmation." };
    }

    case "request.quote": {
      if (!DB_LIVE) return { ok: false, message: NEEDS_DB };
      const req = getRequest(input.id);
      if (!req) return { ok: false, message: "That request no longer exists." };

      const { requestId, clientId, propertyId } = await realRequestId(input.id);
      if (!propertyId) {
        return { ok: false, message: "Add a service address to this client before quoting." };
      }

      const specs = openingsFor(propertyId).map((o) => specFor(o, input.series));
      if (specs.length === 0) {
        return { ok: false, message: "No openings on file at this property yet — measure it first." };
      }

      const id = await createQuote({
        clientId,
        propertyId,
        requestId,
        title: `${input.series[0].toUpperCase()}${input.series.slice(1)} — ${specs.length} opening${specs.length === 1 ? "" : "s"}`,
        series: input.series,
        specs,
      });
      return { ok: true, message: "Quote drafted.", href: `/quotes/${id}` };
    }

    // -------------------------------------------------------------- quotes

    case "quote.send": {
      const before = getQuote(input.id)?.status;
      await updateQuote(input.id, { status: "sent" });
      await pushQuoteStage(input.id, before, "sent");
      return { ok: true, message: "Marked as sent." };
    }

    case "quote.decline": {
      const before = getQuote(input.id)?.status;
      await updateQuote(input.id, { status: "declined" });
      await pushQuoteStage(input.id, before, "declined");
      return { ok: true, message: "Marked declined." };
    }

    case "quote.approve": {
      const name = input.signerName.trim();
      if (name.length < 2) return { ok: false, message: "Who approved it? A signer name is required." };
      const before = getQuote(input.id)?.status;
      await approveQuote(input.id, name, "", "HydroDam Ops (office)", AGREEMENT_VERSION, ESIGN_CONSENT);
      await pushQuoteStage(input.id, before, "approved");
      return { ok: true, message: `Approved and signed by ${name}.` };
    }

    case "quote.job": {
      if (!DB_LIVE) return { ok: false, message: NEEDS_DB };
      const before = getQuote(input.id)?.status;
      const id = await convertQuoteToJob(input.id);
      const number = getQuote(input.id)?.number;
      await pushQuoteStage(input.id, before, "converted", `Agreement signed — quote #${number} converted to a job in HydroDam Ops.`);
      return { ok: true, message: `Quote #${number} is now a job.`, href: `/jobs/${id}` };
    }

    // ---------------------------------------------------------------- jobs

    case "job.status": {
      const before = getJob(input.id);
      await updateJob(input.id, { status: input.status });
      if (before && before.status !== input.status) {
        await syncTransition({ entity: "job", from: before.status, to: input.status }, contactFor(before.clientId), {
          note: input.status === "completed" ? `Installation complete on job #${before.number}. Marked in HydroDam Ops.` : undefined,
        });
      }
      return { ok: true, message: `Job is ${input.status.replace(/_/g, " ")}.` };
    }

    case "job.fabrication":
      await updateJob(input.id, { fabricationStatus: input.stage as never });
      return { ok: true, message: `Fabrication: ${input.stage.replace(/_/g, " ")}.` };

    case "job.visit": {
      if (!DB_LIVE) return { ok: false, message: NEEDS_DB };
      const job = getJob(input.id);
      const clash = await ghlClash(input.staffIds, input.startISO, endOf(input.startISO, input.minutes));
      if (clash) return { ok: false, message: clashMessage(clash) };
      await createVisit({
        jobId: input.id,
        kind: input.visitKind,
        title: `${input.visitKind.replace(/_/g, " ")} — ${job?.title ?? "job"}`,
        startISO: input.startISO,
        minutes: input.minutes,
        staffIds: input.staffIds,
      });
      return { ok: true, message: "Visit added to the schedule." };
    }

    case "job.invoice": {
      if (!DB_LIVE) return { ok: false, message: NEEDS_DB };
      const id = await createInvoice(input.id, input.invoiceKind);
      return { ok: true, message: "Invoice raised.", href: `/invoices/${id}` };
    }

    // -------------------------------------------------------------- visits

    case "visit.status": {
      const patch: Parameters<typeof updateVisit>[1] = { status: input.status };
      const now = new Date().toISOString();
      if (input.status === "en_route") patch.enRouteAt = now;
      if (input.status === "in_progress") patch.checkedInAt = now;
      if (input.status === "completed") patch.completedAt = now;
      await updateVisit(input.id, patch);
      if (input.status === "en_route" && DB_LIVE) after(() => textOnMyWay(input.id));
      return { ok: true, message: `Visit ${input.status.replace(/_/g, " ")}.` };
    }

    case "visit.move": {
      const visit = getVisit(input.id);
      if (visit && CALENDAR_SYNC_LIVE) {
        const minutes = Math.max(30, (Date.parse(visit.scheduledEnd) - Date.parse(visit.scheduledStart)) / 60_000 || 0);
        const clash = await ghlClash(
          input.staffIds ?? visit.assignedTo, input.startISO, endOf(input.startISO, minutes), await appointmentIdFor(visit.id)
        );
        if (clash) return { ok: false, message: clashMessage(clash) };
      }
      await moveVisit(input.id, input.startISO, input.staffIds);
      return { ok: true, message: "Rescheduled. The customer has not been told, so let them know." };
    }

    case "visit.cancelAssessment":
      if (!DB_LIVE) return { ok: false, message: NEEDS_DB };
      return cancelAssessmentByOffice(input.id);

    case "visit.notes":
      await updateVisit(input.id, { crewNotes: input.notes });
      return { ok: true, message: "Notes saved." };

    // ------------------------------------------------------------ invoices

    case "invoice.send":
      await updateInvoice(input.id, { status: "sent" });
      return { ok: true, message: "Marked as sent." };

    case "invoice.void":
      await updateInvoice(input.id, { status: "void" });
      return { ok: true, message: "Voided." };

    case "invoice.pay": {
      if (input.amountCents <= 0) return { ok: false, message: "Enter an amount." };
      const before = db().invoices.find((i) => i.id === input.id);
      await recordPayment(input.id, input.amountCents, input.method, input.reference);
      const after = db().invoices.find((i) => i.id === input.id);
      if (before && after && before.status !== after.status) {
        await syncTransition({ entity: "invoice", from: before.status, to: after.status }, contactFor(before.clientId), {
          note: `Payment of $${(input.amountCents / 100).toFixed(2)} by ${input.method} on invoice #${before.number}. Recorded in HydroDam Ops.`,
          paidCents: after.status === "paid" ? after.totalCents : undefined,
        });
      }
      return {
        ok: true,
        message:
          input.method === "ach"
            ? "ACH recorded as processing — it clears in 3–5 business days."
            : "Payment recorded.",
      };
    }

    // ---------------------------------------------------------- automations

    case "automation.toggle": {
      await toggleAutomation(input.id, input.armed);
      const auto = db().automations.find((a) => a.id === input.id);
      if (auto) {
        await logChange(auto.key, (await currentStaff())?.name, `Turned "${auto.name.replace(/\s*[—–]\s*/g, ", ")}" ${input.armed ? "on" : "off"}`, { armed: input.armed });
        revalidatePath("/automations");
        revalidatePath(`/automations/${auto.key}`);
      }
      return {
        ok: true,
        message: input.armed
          ? "Turned on. It only counts things from this moment on, so it never catches up on older customers."
          : "Turned off. It still checks who is due each morning but sends nothing.",
      };
    }

    // ---------------------------------------------------------------- team

    case "team.add": {
      if (!DB_LIVE) return { ok: false, message: NEEDS_DB };
      if (!input.name.trim() || !input.email.trim()) return { ok: false, message: "Name and email are required." };
      await addTeammate({
        name: input.name.trim(),
        email: input.email.trim().toLowerCase(),
        phone: input.phone?.trim(),
        role: input.role,
        costRateCentsPerHour: input.hourlyCents,
      });
      return { ok: true, message: `${input.name.trim()} added.` };
    }

    case "team.active":
      await setTeammateActive(input.id, input.active);
      return { ok: true, message: input.active ? "Reactivated." : "Deactivated." };

    // --------------------------------------------------------------- clock

    case "clock.in":
      await clockIn(input.userId, input.jobId, input.visitId);
      return { ok: true, message: "Clocked in." };

    case "clock.out":
      await clockOut(input.userId);
      return { ok: true, message: "Clocked out." };

    // ------------------------------------------------- property + openings

    case "property.save": {
      if (!DB_LIVE) return { ok: false, message: NEEDS_DB };
      if (!input.address.trim() || !input.city.trim() || !input.postalCode.trim()) {
        return { ok: false, message: "Street, city and ZIP are all needed." };
      }
      await saveProperty(input.clientId, {
        label: input.label,
        address: input.address.trim(),
        city: input.city.trim(),
        postalCode: input.postalCode.trim(),
        floodZone: input.floodZone,
        accessNotes: input.accessNotes,
      });
      return { ok: true, message: "Address saved." };
    }

    case "opening.add": {
      if (!DB_LIVE) return { ok: false, message: NEEDS_DB };
      if (!input.label.trim()) return { ok: false, message: "Name the opening." };
      if (!(input.widthIn > 0) || !(input.protectionHeightIn > 0)) {
        return { ok: false, message: "Width and protection height are both needed, in inches." };
      }
      await addOpening(input.propertyId, {
        label: input.label.trim(),
        type: input.type,
        widthIn: input.widthIn,
        protectionHeightIn: input.protectionHeightIn,
        surface: input.surface,
      });
      return { ok: true, message: "Opening added." };
    }

    case "opening.remove":
      await removeOpening(input.id);
      return { ok: true, message: "Opening removed." };

    // -------------------------------------------------------------- portal

    case "portal.link": {
      if (!DB_LIVE) return { ok: false, message: NEEDS_DB };
      const { clientId } = await realClientId(input.clientId);
      const token = await mintPortalLink({ clientId, quoteId: input.quoteId, jobId: input.jobId });
      if (!token) return { ok: false, message: "Could not mint a link." };

      return {
        ok: true,
        message: "Link created. It is shown once — copy it now.",
        reveal: `${portalOrigin((await headers()).get("host"))}/p/${token}`,
      };
    }

    case "portal.revoke": {
      if (!DB_LIVE) return { ok: false, message: NEEDS_DB };
      // Deliberately NOT realClientId: that promotes a GHL lead into a real
      // client row, and creating a record is a strange thing for a revoke to
      // do. A lead that was never promoted cannot hold a link either.
      const clientId = existingClientId(input.clientId);
      if (!clientId) return { ok: true, message: "No links have ever been issued for this contact." };
      await revokePortalLinks(clientId);
      return { ok: true, message: "Every outstanding link for this client is dead." };
    }

    // ----------------------------------------------------------- checklist

    case "checklist.save": {
      const visit = getVisit(input.visitId);
      if (!visit) return { ok: false, message: "That visit no longer exists." };
      const installer = (input.answers.installer ?? "").trim();
      if (input.submit && !installer) {
        return { ok: false, message: "Installer name is required to sign off." };
      }
      await saveChecklist(visit.jobId, input.visitId, input.answers, input.submit, installer || "Crew");
      return { ok: true, message: input.submit ? "Installation signed off." : "Progress saved." };
    }
  }
}
