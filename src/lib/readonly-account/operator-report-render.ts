import { asanaTaskFocusUrl } from "@/lib/readonly-account/asana";
import type { OperatorAccountRow, OperatorAdoptionReport } from "@/lib/readonly-account/operator-adoption-report";
import { formatLastSeenDisplay } from "@/lib/readonly-account/operator-report-display";
import { slackMemberProfileUrl } from "@/lib/readonly-account/slack-dm";

function escapeHtml(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}

function renderRequesterHtml(row: OperatorAccountRow, workspaceHost: string): string {
  const slackUserId = row.requesterSlackUserId;
  const label = row.requester === "—" ? "" : row.requester;
  const href = slackUserId ? slackMemberProfileUrl(workspaceHost, slackUserId) : null;
  if (href && label) {
    const handle = label.startsWith("@") ? label : `@${label}`;
    return `<a href="${escapeHtml(href)}" target="_blank" rel="noopener noreferrer">${escapeHtml(handle)}</a>`;
  }
  if (href) {
    return `<a href="${escapeHtml(href)}" target="_blank" rel="noopener noreferrer" class="mono">${escapeHtml(slackUserId!)}</a>`;
  }
  return escapeHtml(row.requester);
}

function csvCell(value: string): string {
  if (/^[=+\-@]/.test(value)) {
    return `'${value}`;
  }
  if (value.includes(",") || value.includes('"') || value.includes("\n")) {
    return `"${value.replaceAll('"', '""')}"`;
  }
  return value;
}

export function operatorReportSlackSummary(report: OperatorAdoptionReport): string {
  const t = report.totals;
  return [
    `SAF Test Drive operator report (${report.periodFrom} to ${report.periodTo})`,
    `Accounts: ${t.accounts} · Activated (ISC): ${t.activated}`,
    `Unclassified type: ${report.reconciliation.unknownTypeAccounts} · No snapshot: ${t.noSnapshot}`,
    "Sign in to Forge and open the report link for per TestDrive account detail (event days, sessions).",
  ].join("\n");
}

export function renderOperatorReportCsv(report: OperatorAdoptionReport): string {
  const header = [
    "account_created",
    "task_gid",
    "cohort_date",
    "company",
    "request_type",
    "asana_status",
    "sandbox_account",
    "identity_id",
    "login_dates",
    "last_login_date",
    "last_seen_at",
    "event_active_days",
    "login_events",
    "sessions",
    "password_set",
    "flags",
    "requester_slack_id",
    "on_tenant",
    "requester",
    "asana_task_url",
    "last_snapshot_at",
    "ended_at",
  ].join(",");
  const links = report.asanaLinks;
  const lines = report.accounts.map((row) =>
    [
      row.accountCreatedAt ?? "",
      row.taskGid,
      row.cohortDate,
      csvCell(row.company),
      row.requestType,
      csvCell(row.asanaStatus),
      csvCell(row.sandboxAccount),
      row.identityId ?? "",
      row.loginDateCount,
      row.lastLoginDate ?? "",
      row.lastSeenAt ?? "",
      row.eventActiveDays ?? "",
      row.loginEventCount ?? "",
      row.sessionCount ?? "",
      row.passwordSet,
      csvCell(row.flags.join("|")),
      row.requesterSlackUserId ?? "",
      row.onTenant,
      csvCell(row.requester),
      links ? asanaTaskFocusUrl(links.workspaceGid, links.projectGid, row.taskGid) : row.taskGid,
      row.lastSnapshotAt ?? "",
      row.endedAt ?? "",
    ].join(","),
  );
  return [header, ...lines].join("\n");
}

/** Flat table layout (legacy); API serves {@link import("./operator-report-v2-render").renderOperatorReportHtml} instead. */
export function renderOperatorReportTableHtml(report: OperatorAdoptionReport): string {
  const links = report.asanaLinks;
  const orderedAccounts = [...report.accounts].sort((left, right) => {
    const leftCreated = left.accountCreatedAt ?? left.cohortDate;
    const rightCreated = right.accountCreatedAt ?? right.cohortDate;
    return (
      leftCreated.localeCompare(rightCreated) ||
      left.sandboxAccount.localeCompare(right.sandboxAccount)
    );
  });
  const rows = orderedAccounts
    .map((row) => {
      const flags = row.flags.map((flag) => `<span class="badge">${escapeHtml(flag)}</span>`).join(" ");
      const taskCell = links
        ? `<a href="${escapeHtml(asanaTaskFocusUrl(links.workspaceGid, links.projectGid, row.taskGid))}" target="_blank" rel="noopener noreferrer">Open task</a>`
        : `<span class="mono">${escapeHtml(row.taskGid)}</span>`;
      return `<tr>
        <td class="col-date">${escapeHtml(row.accountCreatedAt ?? "—")}</td>
        <td>${escapeHtml(row.sandboxAccount)}</td>
        <td>${escapeHtml(row.company)}</td>
        <td>${escapeHtml(row.requestType)}</td>
        <td>${escapeHtml(row.asanaStatus)}</td>
        <td>${renderRequesterHtml(row, report.slackWorkspaceHost)}</td>
        <td class="col-date" title="Latest login from auth-user snapshot or ISC events">${escapeHtml(formatLastSeenDisplay(row.lastSeenAt))}</td>
        <td class="num" title="Distinct UTC days with AUTH login-like events (ISC search)">${row.eventActiveDays === null ? "—" : row.eventActiveDays}</td>
        <td class="num" title="Login-like AUTH events in report period">${row.loginEventCount === null ? "—" : row.loginEventCount}</td>
        <td class="num" title="Login events grouped with 30-minute gap">${row.sessionCount === null ? "—" : row.sessionCount}</td>
        <td title="Customer set their own password (SailPoint snapshot)">${row.passwordSet ? "yes" : "no"}</td>
        <td>${row.onTenant ? "yes" : "no"}</td>
        <td>${taskCell}</td>
        <td>${flags}</td>
      </tr>`;
    })
    .join("");

  const t = report.totals;
  const r = report.reconciliation;

  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>SAF Test Drive operator report</title>
  <style>
    :root {
      --navy: #011c48; --blue: #0071ce; --bg: #f6f7fa; --card: #fff; --muted: #5a6a80; --line: #dfe5ee; --text: #0b1f45;
      --pink: #d60eb5;
    }
    body { margin: 0; font-family: Poppins, system-ui, sans-serif; background: var(--bg); color: var(--text); font-size: 14px; }
    .top { background: linear-gradient(115deg, #02112e, #0033a1 70%, #0071ce); color: #fff; padding: 24px 28px; }
  .top h1 { margin: 8px 0 4px; font-size: 28px; }
  .top p { margin: 0; opacity: .88; font-size: 14px; }
    .wrap { max-width: 1320px; margin: 0 auto; padding: 20px 24px 40px; }
    .tiles { display: grid; grid-template-columns: repeat(auto-fit, minmax(140px, 1fr)); gap: 12px; margin-bottom: 20px; }
    .tile { background: var(--card); border: 1px solid var(--line); border-top: 3px solid var(--blue); border-radius: 10px; padding: 12px 14px; }
    .tile .label { font-size: 10px; text-transform: uppercase; letter-spacing: .8px; color: var(--muted); font-weight: 600; }
    .tile .value { font-size: 22px; font-weight: 600; margin-top: 4px; }
    .note { background: #fff; border-left: 3px solid var(--blue); padding: 12px 16px; margin-bottom: 20px; color: var(--muted); }
    table { width: 100%; border-collapse: collapse; background: var(--card); border: 1px solid var(--line); border-radius: 12px; overflow: hidden; }
    th { background: var(--navy); color: #fff; text-align: left; font-size: 11px; text-transform: uppercase; letter-spacing: .4px; padding: 10px 12px; }
    td { border-bottom: 1px solid var(--line); padding: 10px 12px; vertical-align: top; }
    td.num { text-align: right; font-variant-numeric: tabular-nums; }
    th.col-date, td.col-date { min-width: 6.5rem; white-space: nowrap; }
    .mono { font-family: ui-monospace, monospace; font-size: 12px; color: var(--muted); }
    .badge { display: inline-block; font-size: 10px; text-transform: uppercase; letter-spacing: .5px; padding: 2px 6px; border-radius: 4px; background: #eef2f8; color: var(--muted); margin-right: 4px; }
    .scroll { overflow-x: auto; }
  </style>
</head>
<body>
  <header class="top">
    <div class="eyebrow" style="font-size:11px;letter-spacing:2px;text-transform:uppercase;color:#f0a8e8;font-weight:700">Internal · Operators</div>
    <h1>SAF Test Drive operator report</h1>
    <p>${escapeHtml(report.periodFrom)} → ${escapeHtml(report.periodTo)} · Report date ${escapeHtml(report.reportDate)}</p>
  </header>
  <main class="wrap">
    <div class="tiles">
      <div class="tile"><div class="label">Accounts</div><div class="value">${t.accounts}</div></div>
      <div class="tile"><div class="label">Activated (ISC)</div><div class="value">${t.activated}</div></div>
      <div class="tile"><div class="label">Unclassified type</div><div class="value">${r.unknownTypeAccounts}</div></div>
      <div class="tile"><div class="label">No snapshot</div><div class="value">${t.noSnapshot}</div></div>
    </div>
    <p class="note">${r.implementedWithoutSnapshot} implemented without login snapshot · ${r.tenantAccountCount} on TestDriveUsers source · ${r.loginSnapshotRecords} login records in store · <strong>Event days / Logins / Sessions</strong> come from ISC Search (<code>type:AUTH</code>, login-like, 30‑min session gap) for up to 30 TestDrive accounts per report load${r.excludedSandboxRows > 0 ? ` · ${r.excludedSandboxRows} row(s) hidden by exclude list` : ""}${r.tenantScanError ? ` · tenant scan: ${escapeHtml(r.tenantScanError)}` : ""}</p>
    <div class="scroll">
      <table>
        <thead><tr>
          <th class="col-date">Created</th><th>TestDrive account</th><th>Company</th><th title="Request For: internal, customer, partner">Type</th><th>Asana status</th><th>Requester</th>
          <th>Last seen</th><th class="num" title="From ISC AUTH events">Event days</th><th class="num">Logins</th><th class="num">Sessions</th><th title="Set own password (snapshot)">Password</th><th>On tenant</th><th>Task</th><th>Flags</th>
        </tr></thead>
        <tbody>${rows}</tbody>
      </table>
    </div>
  </main>
</body>
</html>`;
}