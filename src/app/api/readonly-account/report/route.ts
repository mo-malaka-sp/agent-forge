import { withFeatureTenant } from "@/lib/isc/feature-tenant";
import type { NextRequest } from "next/server";

import { readSession, SESSION_COOKIE } from "@/lib/auth/session";
import { buildOperatorReportFromSources } from "@/lib/readonly-account/adoption-report-service";
import { canViewOperatorReport } from "@/lib/readonly-account/report-access";
import { reportOutputLooksLikeLeak } from "@/lib/readonly-account/report-leak";
import { renderOperatorReportHtml } from "@/lib/readonly-account/operator-report-v2-render";
import { safError } from "@/lib/saf-poc/http";
import { getSafPocStore } from "@/lib/saf-poc/storage";
import { operatorReportQuerySchema } from "@/lib/validation/readonly-account-report.schema";

export const runtime = "nodejs";

async function GETUnscoped(request: NextRequest) {
  const session = await readSession(request.cookies.get(SESSION_COOKIE)?.value);
  try {
    const url = new URL(request.url);
    const parsed = operatorReportQuerySchema.parse({
      from: url.searchParams.get("from"),
      to: url.searchParams.get("to"),
    });
    if (!canViewOperatorReport(session)) {
      return new Response(JSON.stringify({ error: "Sign in required." }), {
        status: 401,
        headers: { "Content-Type": "application/json", "Cache-Control": "no-store" },
      });
    }
    if (parsed.from > parsed.to) {
      return new Response(JSON.stringify({ error: "from must be on or before to." }), {
        status: 400,
        headers: { "Content-Type": "application/json" },
      });
    }
    const store = getSafPocStore();
    const report = await buildOperatorReportFromSources(store, {
      from: parsed.from,
      to: parsed.to,
    });
    const body = renderOperatorReportHtml(report);
    const leak = reportOutputLooksLikeLeak(body, { operator: true });
    if (leak) {
      throw new Error(`Report output blocked: ${leak}.`);
    }
    return new Response(body, {
      status: 200,
      headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" },
    });
  } catch (error) {
    return safError(error);
  }
}

export const GET = withFeatureTenant("test-drive", GETUnscoped);