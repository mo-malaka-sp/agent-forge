import { asanaTaskFocusUrl } from "@/lib/readonly-account/asana";
import type { OperatorAccountRow, OperatorAdoptionReport } from "@/lib/readonly-account/operator-adoption-report";
import { accountActivated } from "@/lib/readonly-account/operator-report-activation";
import {
  formatLastSeenDisplay,
  sanitizeLastSeenIso,
} from "@/lib/readonly-account/operator-report-display";
import {
  buildOperatorLeadershipSummary,
  type OperatorLeadershipSummary,
} from "@/lib/readonly-account/operator-report-metrics";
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
  last_seen: string | null;
  last_seen_display: string;
  event_days: number | null;
  login_events: number | null;
  session_count: number | null;
  password_set: boolean;
  on_tenant: boolean;
  activated: boolean;
  flags: string[];
  idle: boolean;
};

export type OperatorReportPayload = {
  report_title: string;
  generated_at: string;
  report_date: string;
  time_range: { from: string; to: string };
  legend: string;
  reconciliation_note: string;
  summary: OperatorLeadershipSummary;
  users: OperatorReportUserPayload[];
};

export function buildOperatorReportPayload(report: OperatorAdoptionReport): OperatorReportPayload {
  const links = report.asanaLinks;
  const users: OperatorReportUserPayload[] = report.accounts.map((row) => {
    const activated = accountActivated({
      eventActiveDays: row.eventActiveDays,
      loginEventCount: row.loginEventCount,
    });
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
      last_seen: sanitizeLastSeenIso(row.lastSeenAt),
      last_seen_display: formatLastSeenDisplay(row.lastSeenAt),
      event_days: row.eventActiveDays,
      login_events: row.loginEventCount,
      session_count: row.sessionCount,
      password_set: row.passwordSet,
      on_tenant: row.onTenant,
      activated,
      flags: row.flags,
      idle: !activated,
    };
  });

  const summary = buildOperatorLeadershipSummary(report.accounts, report.reportDate);

  const r = report.reconciliation;
  const reconciliationNote = [
    r.unknownTypeAccounts > 0
      ? `${r.unknownTypeAccounts} account(s) with unclassified Request For — fix before external adoption is reported to leadership`
      : "",
    `${summary.no_snapshot} with no login snapshot`,
    `${r.implementedWithoutSnapshot} implemented without login snapshot`,
    `${r.tenantAccountCount} on TestDriveUsers source`,
    `${r.loginSnapshotRecords} login records in store`,
    r.excludedSandboxRows > 0 ? `${r.excludedSandboxRows} row(s) hidden by exclude list` : "",
    r.tenantScanError ? `tenant scan: ${r.tenantScanError}` : "",
  ]
    .filter(Boolean)
    .join(" · ");

  return {
    report_title: "SAF Test Drive Activity Report",
    generated_at: new Date().toISOString(),
    report_date: report.reportDate,
    time_range: { from: report.periodFrom, to: report.periodTo },
    legend:
      "External adoption is measured with ISC AUTH activity in the report period (event days or logins ≥ 1). Type comes from Asana Request For in notes or the Request For custom field. Snapshot login-day metrics are omitted here; they remain available in CSV exports from the server.",
    reconciliation_note: reconciliationNote,
    summary,
    users,
  };
}

/** Safe JSON inside a script tag. */
export function embedOperatorReportJson(payload: OperatorReportPayload): string {
  return JSON.stringify(payload).replaceAll("<", "\\u003c");
}