import { NextResponse } from "next/server";
import { syncCalendar } from "@/lib/calendar-sync";
import { hasSession } from "@/lib/session";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 300;

/** Every five minutes: keep the Schedule and the GHL calendars the same. A signed-in human only ever gets a dry run. */
export async function GET(req: Request) {
  const secret = process.env.CRON_SECRET;
  const fromCron = Boolean(secret) && (req.headers.get("authorization") ?? "") === `Bearer ${secret}`;
  if (!fromCron && !(await hasSession())) {
    return NextResponse.json({ error: "Unauthorized." }, { status: 401 });
  }
  const dryRun = !fromCron || new URL(req.url).searchParams.get("dry") === "1";
  try {
    const result = await syncCalendar({ dryRun });
    console.log("[calendar-sync]", JSON.stringify(result));
    return NextResponse.json({ ok: result.errors.length === 0, at: new Date().toISOString(), ...result });
  } catch (e) {
    console.error("[calendar-sync] failed", e);
    return NextResponse.json({ ok: false, error: e instanceof Error ? e.message.slice(0, 300) : "Run failed." }, { status: 500 });
  }
}
