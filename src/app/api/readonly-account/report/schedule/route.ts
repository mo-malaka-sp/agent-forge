import { withFeatureTenant } from "@/lib/isc/feature-tenant";
import type { NextRequest } from "next/server";

import { readSession, SESSION_COOKIE } from "@/lib/auth/session";
import { canViewAdoptionReport } from "@/lib/readonly-account/report-access";
import { loadReportSchedule, REPORT_SCHEDULE_KEY, type ReportSchedule } from "@/lib/readonly-account/report-schedule";
import { safError, safJson } from "@/lib/saf-poc/http";
import { getSafPocStore } from "@/lib/saf-poc/storage";
import { reportScheduleSchema } from "@/lib/validation/readonly-account-report.schema";

export const runtime = "nodejs";

async function authorize(request: NextRequest): Promise<Response | null> {
  const session = await readSession(request.cookies.get(SESSION_COOKIE)?.value);
  if (!canViewAdoptionReport(session)) {
    return safJson({ error: "Sign in required." }, 401);
  }
  return null;
}

async function GETUnscoped(request: NextRequest) {
  const denied = await authorize(request);
  if (denied) {
    return denied;
  }
  const store = getSafPocStore();
  const schedule = await loadReportSchedule(store);
  return safJson({ schedule, scheduleEnabled: process.env.READONLY_REPORT_SCHEDULE_ENABLED === "true" });
}

async function PUTUnscoped(request: NextRequest) {
  const denied = await authorize(request);
  if (denied) {
    return denied;
  }
  try {
    const body = reportScheduleSchema.parse(await request.json()) as ReportSchedule;
    if (body.frequency === "monthly" && body.day > 28) {
      return safJson({ error: "Monthly day must be 1–28." }, 400);
    }
    const store = getSafPocStore();
    await store.put(REPORT_SCHEDULE_KEY, body);
    return safJson({ schedule: body });
  } catch (error) {
    return safError(error);
  }
}

export const GET = withFeatureTenant("test-drive", GETUnscoped);
export const PUT = withFeatureTenant("test-drive", PUTUnscoped);