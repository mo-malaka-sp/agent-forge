import { asanaTaskFocusUrl } from "@/lib/readonly-account/asana";
import type { OperatorAccountRow, OperatorAdoptionReport } from "@/lib/readonly-account/operator-adoption-report";
import { activatedInPeriod, rowMetricsInput } from "@/lib/readonly-account/operator-report-activation";
import {
  formatLastSeenDisplay,
  sanitizeLastSeenIso,
} from "@/lib/readonly-account/operator-report-display";
import {
  buildOperatorLeadershipSummary,
  type OperatorLeadershipSummary,
} from "@/lib/readonly-account/operator-report-metrics";
import { expiryUtcDay } from "@/lib/readonly-account/operator-report-definitions";
import { slackMemberProfileUrl } from "@/lib/readonly-account/slack-dm";

export type OperatorReportUserPayload = {
  testdrive_account: string;
  company: string;
  user_type: string;
  asana_status: string;
  requester: string;
  requester_slack_url: string | null;
  task_gid: string;
  task_url: string | null;
  account_created: string | null;
  expires: string | null;
  status: string;
  last_seen: string | null;
  last_seen_display: string;
  event_days: number | null;
  login_events: number | null;
  session_count: number | null;
  password_set: boolean;
  on_tenant: boolean;
  activated: boolean;
  login_days_in_period: number;
};

export type OperatorReportPayload = {
  report_title: string;
  generated_at: string;
  report_date: string;
  time_range: { from: string; to: string };
  reconciliation_note: string;
  summary: OperatorLeadershipSummary;
  users: OperatorReportUserPayload[];
};

export function buildOperatorReportPayload(report: OperatorAdoptionReport): OperatorReportPayload {
  const links = report.asanaLinks;
  const users: OperatorReportUserPayload[] = report.accounts.map((row) => {
    const metrics = rowMetricsInput(
      {
        requestType: row.requestType,
        loginDates: row.loginDates,
        eventActiveDays: row.eventActiveDays,
        loginEventCount: row.loginEventCount,
        passwordSet: row.passwordSet,
        expiresAt: row.expiresAt,
      },
      report.periodFrom,
      report.periodTo,
      report.reportDate,
    );
    const activated = activatedInPeriod(metrics);
    return {
      testdrive_account: row.sandboxAccount,
      company: row.company === "—" ? "" : row.company,
      user_type: row.requestType,
      asana_status: row.asanaStatus,
      requester: row.requester,
      requester_slack_url: row.requesterSlackUserId
        ? slackMemberProfileUrl(report.slackWorkspaceHost, row.requesterSlackUserId)
        : null,
      task_gid: row.taskGid,
      task_url: links
        ? asanaTaskFocusUrl(links.workspaceGid, links.projectGid, row.taskGid)
        : null,
      account_created: row.accountCreatedAt,
      expires: expiryUtcDay(row.expiresAt),
      status: row.accountStatus,
      last_seen: sanitizeLastSeenIso(row.lastSeenAt),
      last_seen_display: formatLastSeenDisplay(row.lastSeenAt),
      event_days: row.eventActiveDays,
      login_events: row.loginEventCount,
      session_count: row.sessionCount,
      password_set: row.passwordSet,
      on_tenant: row.onTenant,
      activated,
      login_days_in_period: row.loginDates.filter(
        (day) => day >= report.periodFrom && day <= report.periodTo,
      ).length,
    };
  });

  const summary = buildOperatorLeadershipSummary(
    report.accounts,
    report.reportDate,
    report.periodFrom,
    report.periodTo,
  );

  const r = report.reconciliation;
  const reconciliationNote = [
    r.unknownTypeAccounts > 0 ? `${r.unknownTypeAccounts} unclassified Request For (type)` : "",
    r.missingExpiryAccounts > 0 ? `${r.missingExpiryAccounts} missing expiry date` : "",
    r.missingCompanyAccounts > 0 ? `${r.missingCompanyAccounts} missing company` : "",
    `${summary.no_snapshot} no login snapshot`,
    r.excludedByCohortAccountRows > 0
      ? `${r.excludedByCohortAccountRows} account row(s) excluded — task created outside ${report.periodFrom}–${report.periodTo}`
      : "",
    r.excludedSandboxRows > 0 ? `${r.excludedSandboxRows} hidden by exclude list` : "",
    r.tenantScanError ? `tenant scan: ${r.tenantScanError}` : "",
  ]
    .filter(Boolean)
    .join(" · ");

  return {
    report_title: "SAF Test Drive Activity Report",
    generated_at: new Date().toISOString(),
    report_date: report.reportDate,
    time_range: { from: report.periodFrom, to: report.periodTo },
    reconciliation_note: reconciliationNote,
    summary,
    users,
  };
}

/** Safe JSON inside a script tag. */
export function embedOperatorReportJson(payload: OperatorReportPayload): string {
  return JSON.stringify(payload).replaceAll("<", "\\u003c");
}