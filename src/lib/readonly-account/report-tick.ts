import type { SafPocStore } from "@/lib/saf-poc/storage";
import { resolveBaseUrl } from "@/lib/url";

import { buildAdoptionReportFromSources } from "@/lib/readonly-account/adoption-report-service";
import { adminChannelId } from "@/lib/readonly-account/admin-channel";
import {
  adoptionReportSlackSummary,
} from "@/lib/readonly-account/report-render";
import {
  claimReportRun,
  dueReportPeriod,
  loadReportSchedule,
  reportRunKey,
  reportScheduleEnabled,
  type ReportRunRecord,
} from "@/lib/readonly-account/report-schedule";
import { postChannelMessage } from "@/lib/readonly-account/slack-dm";

export async function runScheduledAdoptionReportIfDue(
  store: SafPocStore,
  options: { now?: Date; baseUrl?: string } = {},
): Promise<{ ran: boolean; periodId?: string; error?: string }> {
  if (!reportScheduleEnabled()) {
    return { ran: false };
  }
  const schedule = await loadReportSchedule(store);
  const now = options.now ?? new Date();
  const period = dueReportPeriod(schedule, now);
  if (!period) {
    return { ran: false };
  }
  const claimed = await claimReportRun(store, period);
  if (!claimed) {
    return { ran: false, periodId: period.periodId };
  }
  const channel = adminChannelId();
  if (!channel) {
    await store.put<ReportRunRecord>(reportRunKey(period.periodId), {
      periodId: period.periodId,
      periodFrom: period.from,
      periodTo: period.to,
      status: "failed",
      attempts: 1,
      lastError: "Admin channel not configured.",
    });
    return { ran: true, periodId: period.periodId, error: "Admin channel not configured." };
  }
  try {
    const report = await buildAdoptionReportFromSources(store, {
      from: period.from,
      to: period.to,
      now,
    });
    const base = options.baseUrl ?? process.env.AGENTFORGE_BASE_URL?.trim() ?? "";
    const link = base
      ? `${base.replace(/\/$/, "")}/api/readonly-account/report?from=${period.from}&to=${period.to}&format=html`
      : "(set AGENTFORGE_BASE_URL for a report link)";
    const text = `${adoptionReportSlackSummary(report)}\n${link}`;
    await postChannelMessage({ channel, text });
    await store.put<ReportRunRecord>(reportRunKey(period.periodId), {
      periodId: period.periodId,
      periodFrom: period.from,
      periodTo: period.to,
      status: "sent",
      attempts: 1,
      totals: {
        companiesRequested: report.totals.companiesRequested,
        companiesActivated: report.totals.companiesActivated,
      },
    });
    return { ran: true, periodId: period.periodId };
  } catch (error) {
    const message = error instanceof Error ? error.message : "unknown_error";
    const existing = await store.get<ReportRunRecord>(reportRunKey(period.periodId));
    await store.put<ReportRunRecord>(reportRunKey(period.periodId), {
      periodId: period.periodId,
      periodFrom: period.from,
      periodTo: period.to,
      status: "failed",
      attempts: existing?.attempts ?? 1,
      lastError: message,
    });
    return { ran: true, periodId: period.periodId, error: message };
  }
}

export function baseUrlFromRequest(headers: Headers): string {
  try {
    return resolveBaseUrl(headers);
  } catch {
    return process.env.AGENTFORGE_BASE_URL?.trim() ?? "";
  }
}