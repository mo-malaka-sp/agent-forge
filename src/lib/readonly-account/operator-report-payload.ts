import { asanaTaskFocusUrl } from "@/lib/readonly-account/asana";
import type { OperatorAccountRow, OperatorAdoptionReport } from "@/lib/readonly-account/operator-adoption-report";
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
  login_days: number;
  last_login_day: string | null;
  last_seen: string | null;
  event_days: number | null;
  login_events: number | null;
  session_count: number | null;
  password_set: boolean;
  on_tenant: boolean;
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
  summary: {
    accounts: number;
    implemented: number;
    activated: number;
    no_snapshot: number;
    on_tenant_only: number;
    with_login_events: number;
    total_login_events: number;
    total_sessions: number;
    by_user_type: Array<{
      type: string;
      users: number;
      login_events: number;
      share_pct: number;
    }>;
  };
  users: OperatorReportUserPayload[];
};

function displayType(requestType: OperatorAccountRow["requestType"]): string {
  if (requestType === "internal") {
    return "SailPoint";
  }
  if (requestType === "customer") {
    return "Customer";
  }
  if (requestType === "partner") {
    return "Partner";
  }
  return "Other";
}

function saneLastSeen(value: string | null): string | null {
  if (!value?.trim() || value.startsWith("1970-")) {
    return null;
  }
  return value;
}

export function buildOperatorReportPayload(report: OperatorAdoptionReport): OperatorReportPayload {
  const links = report.asanaLinks;
  const users: OperatorReportUserPayload[] = report.accounts.map((row) => {
    const loginEvents = row.loginEventCount;
    const idle = (loginEvents ?? 0) === 0 && row.loginDateCount === 0;
    return {
      testdrive_account: row.sandboxAccount,
      company: row.company === "—" ? "" : row.company,
      user_type: displayType(row.requestType),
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
      login_days: row.loginDateCount,
      last_login_day: row.lastLoginDate,
      last_seen: saneLastSeen(row.lastSeenAt),
      event_days: row.eventActiveDays,
      login_events: row.loginEventCount,
      session_count: row.sessionCount,
      password_set: row.passwordSet,
      on_tenant: row.onTenant,
      flags: row.flags,
      idle,
    };
  });

  const typeBuckets = new Map<string, { users: number; login_events: number }>();
  for (const user of users) {
    const bucket = typeBuckets.get(user.user_type) ?? { users: 0, login_events: 0 };
    bucket.users += 1;
    bucket.login_events += user.login_events ?? 0;
    typeBuckets.set(user.user_type, bucket);
  }
  const totalLoginEvents = users.reduce((sum, user) => sum + (user.login_events ?? 0), 0);
  const by_user_type = [...typeBuckets.entries()]
    .map(([type, stats]) => ({
      type,
      users: stats.users,
      login_events: stats.login_events,
      share_pct:
        totalLoginEvents > 0 ? Math.round((stats.login_events / totalLoginEvents) * 1000) / 10 : 0,
    }))
    .sort((left, right) => right.login_events - left.login_events);

  const r = report.reconciliation;
  const reconciliationNote = [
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
      "Logins and session counts come from ISC Search (AUTH login-like events). Sessions are 30-minute gap buckets — counts only, no stored visit detail. Login days come from auth-user snapshot.",
    reconciliation_note: reconciliationNote,
    summary: {
      accounts: report.totals.accounts,
      implemented: report.totals.implemented,
      activated: report.totals.activated,
      no_snapshot: report.totals.noSnapshot,
      on_tenant_only: report.totals.onTenantOnly,
      with_login_events: users.filter((user) => (user.login_events ?? 0) > 0).length,
      total_login_events: totalLoginEvents,
      total_sessions: users.reduce((sum, user) => sum + (user.session_count ?? 0), 0),
      by_user_type,
    },
    users,
  };
}

/** Safe JSON inside a script tag. */
export function embedOperatorReportJson(payload: OperatorReportPayload): string {
  return JSON.stringify(payload).replaceAll("<", "\\u003c");
}