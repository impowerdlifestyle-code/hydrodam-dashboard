import type { RequestStatus } from "@/lib/types";

/**
 * The one GHL API client. Consent sync (lib/ghl-sync.ts), the CRM snapshot
 * (lib/ghl-crm.ts) and the stage write-back (lib/crm-sync.ts) all go through it,
 * so retry and rate-limit handling live in one place.
 */

export const GHL_API = "https://services.leadconnectorhq.com";

export const ghlEnv = () => ({ token: process.env.GHL_PIT_TOKEN?.trim(), locationId: process.env.GHL_LOCATION_ID?.trim() });

export const GHL_LIVE = Boolean(ghlEnv().token && ghlEnv().locationId);

export const SALES_PIPELINE_ID = "ridgVG1bDKN8V4sjBAR6";

export class GhlError extends Error {
  constructor(message: string, readonly status: number, readonly body: string) {
    super(message);
  }
}

/** Retries 429 and 5xx with backoff; anything else non-2xx throws a GhlError carrying the body. */
export async function ghl<T>(method: string, path: string, body?: unknown): Promise<T> {
  const { token } = ghlEnv();
  for (let attempt = 0; ; attempt++) {
    const res = await fetch(`${GHL_API}${path}`, {
      method,
      headers: {
        Authorization: `Bearer ${token}`,
        Version: "2021-07-28",
        "Content-Type": "application/json",
        Accept: "application/json",
      },
      body: body === undefined ? undefined : JSON.stringify(body),
      cache: "no-store",
      signal: AbortSignal.timeout(20_000),
    });
    if ((res.status === 429 || res.status >= 500) && attempt < 4) {
      await new Promise((r) => setTimeout(r, 3000 * (attempt + 1)));
      continue;
    }
    const text = await res.text();
    if (!res.ok) throw new GhlError(`GHL ${method} ${path.split("?")[0]} ${res.status}: ${text.slice(0, 200)}`, res.status, text);
    return (text ? JSON.parse(text) : {}) as T;
  }
}

/** The "HydroDam Sales" pipeline as CUTOVER_SPEC.md defines it. Position is what "forward" means. */
export const SALES_STAGES = [
  { position: 0, id: "e7e9e9df-ddd0-466c-ab78-ef3a46a08f94", name: "New Lead", status: "new" },
  { position: 1, id: "024bacbf-75a2-4c26-ad20-1e852ea58e84", name: "Attempted Contact", status: "contacted" },
  { position: 2, id: "95577883-43db-42df-a1c2-498075d4e652", name: "Measurement Scheduled", status: "assessment_scheduled" },
  { position: 3, id: "111eaa09-83bd-4850-830b-3a9e304331ec", name: "Awaiting Measurements", status: "assessed" },
  { position: 4, id: "8f654803-05fd-4f5a-8646-84d9c36c7730", name: "Estimate Needed", status: "assessed" },
  { position: 5, id: "c6ea936e-6463-456e-b9b4-91172367b787", name: "Itemized Estimate Pending", status: "assessed" },
  { position: 6, id: "b1c8e5d7-5c77-4557-b030-05bfddcd52ca", name: "Estimate Created", status: "assessed" },
  { position: 7, id: "58e3f20d-a179-4435-8fb3-8c73b8e6e4e6", name: "Invoice Paid", status: "converted" },
] as const satisfies readonly { position: number; id: string; name: string; status: RequestStatus }[];

export type SalesStage = (typeof SALES_STAGES)[number];
export type SalesStageName = SalesStage["name"];

export const stageById = (id: string | null | undefined): SalesStage | undefined => SALES_STAGES.find((s) => s.id === id);
export const stageByName = (name: SalesStageName): SalesStage => SALES_STAGES.find((s) => s.name === name)!;

export type OpportunityStatus = "open" | "won" | "lost" | "abandoned";

export type GhlOpportunity = {
  id: string;
  name?: string | null;
  monetaryValue?: number | null;
  pipelineId: string;
  pipelineStageId: string;
  status: OpportunityStatus;
  contactId: string;
  createdAt?: string;
  updatedAt?: string;
  lastStageChangeAt?: string | null;
};

/**
 * The contact's opportunity that speaks for them: an open one if there is
 * one (only one can be open per pipeline), otherwise the most recently updated.
 */
export function primaryOpportunity(opps: GhlOpportunity[]): GhlOpportunity | undefined {
  return opps.find((o) => o.status === "open") ?? [...opps].sort((a, b) => (b.updatedAt ?? "").localeCompare(a.updatedAt ?? ""))[0];
}
