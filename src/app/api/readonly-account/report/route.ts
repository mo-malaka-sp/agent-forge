import { withFeatureTenant } from "@/lib/isc/feature-tenant";
import type { NextRequest } from "next/server";

import { readSession, SESSION_COOKIE } from "@/lib/auth/session";
import {
  buildAdoptionReportFromSources,
  buildOperatorReportFromSources,
} from "@/lib/readonly-account/adoption-report-service";
import { canViewAdoptionReport, canViewOperatorReport } from "@/lib/readonly-account/report-access";
import { reportOutputLooksLikeLeak } from "@/lib/readonly-account/report-leak";
import { renderAdoptionReportCsv, renderAdoptionReportHtml } from "@/lib/readonly-account/report-render";
import {
  renderOperatorReportCsv,
  renderOperatorReportHtml,
} from "@/lib/readonly-account/operator-report-render";
import { safError } from "@/lib/saf-poc/http";
import { getSafPocStore } from "@/lib/saf-poc/storage";
import { adoptionReportQuerySchema } from "@/lib/validation/readonly-account-report.schema";

export const runtime = "nodejs";

async function GETUnscoped(request: NextRequest) {
  const session = await readSession(request.cookies.get(SESSION_COOKIE)?.value);
  try {
    const url = new URL(request.url);
    const parsed = adoptionReportQuerySchema.parse({
      from: url.searchParams.get("from"),
      to: url.searchParams.get("to"),
      audience: url.searchParams.get("audience") ?? "leadership",
      format: url.searchParams.get("format") ?? "html",
      preview: url.searchParams.get("preview") ?? undefined,
    });
    const operator = parsed.audience === "operator";
    if (operator ? !canViewOperatorReport(session) : !canViewAdoptionReport(session)) {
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
    let body: string;
    if (operator) {
      const report = await buildOperatorReportFromSources(store, {
        from: parsed.from,
        to: parsed.to,
      });
      body = parsed.format === "csv" ? renderOperatorReportCsv(report) : renderOperatorReportHtml(report);
    } else {
      const report = await buildAdoptionReportFromSources(store, {
        from: parsed.from,
        to: parsed.to,
        previewTaskGids: parsed.preview,
      });
      body = parsed.format === "csv" ? renderAdoptionReportCsv(report) : renderAdoptionReportHtml(report);
    }
    const leak = reportOutputLooksLikeLeak(body, { operator });
    if (leak) {
      throw new Error(`Report output blocked: possible ${leak}.`);
    }
    if (parsed.format === "csv") {
      return new Response(body, {
        status: 200,
        headers: {
          "Content-Type": "text/csv; charset=utf-8",
          "Cache-Control": "no-store",
          "Content-Disposition": 'attachment; filename="saf-test-drive-adoption.csv"',
        },
      });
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