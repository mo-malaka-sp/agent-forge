import { asanaTaskFocusUrl } from "@/lib/readonly-account/asana";
import type { OperatorAccountRow, OperatorAdoptionReport } from "@/lib/readonly-account/operator-adoption-report";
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
    "password_set",
    "test",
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
      row.passwordSet,
      row.test,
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

export function renderOperatorReportHtml(report: OperatorAdoptionReport): string {
  const links = report.asanaLinks;
  const rows = report.accounts
    .map((row) => {
      const badge = row.test ? '<span class="badge test">Test</span>' : "";
      const flags = row.flags.map((flag) => `<span class="badge">${escapeHtml(flag)}</span>`).join(" ");
      const taskCell = links
        ? `<a href="${escapeHtml(asanaTaskFocusUrl(links.workspaceGid, links.projectGid, row.taskGid))}" target="_blank" rel="noopener noreferrer">Open task</a>`
        : `<span class="mono">${escapeHtml(row.taskGid)}</span>`;
      return `<tr>
        <td class="col-date">${escapeHtml(row.accountCreatedAt ?? "—")}</td>
        <td>${escapeHtml(row.sandboxAccount)}${badge}</td>
        <td>${escapeHtml(row.company)}</td>
        <td>${escapeHtml(row.requestType)}</td>
        <td>${escapeHtml(row.asanaStatus)}</td>
        <td>${renderRequesterHtml(row, report.slackWorkspaceHost)}</td>
        <td class="num">${row.loginDateCount}</td>
        <td>${escapeHtml(row.lastLoginDate ?? "—")}</td>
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
    .badge.test { background: var(--pink); color: #fff; }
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
      <div class="tile"><div class="label">Implemented</div><div class="value">${t.implemented}</div></div>
      <div class="tile"><div class="label">Activated</div><div class="value">${t.activated}</div></div>
      <div class="tile"><div class="label">No snapshot</div><div class="value">${t.noSnapshot}</div></div>
      <div class="tile"><div class="label">Tenant only</div><div class="value">${t.onTenantOnly}</div></div>
      <div class="tile"><div class="label">Test flagged</div><div class="value">${t.testAccounts}</div></div>
    </div>
    <p class="note"><strong>Columns:</strong> Type = Request For in Asana (internal, customer, partner); <em>unknown</em> = line missing or not recognized. Requester = <em>Requester</em> in the task description or <em>Submitter Name</em> custom field. Password = <em>yes</em> when a login snapshot saw the customer change off the initial one-time password. Created = tenant account date when known, else AgentForge expiry time, else Asana request date.</p>
    <p class="note"><strong>Login snapshot:</strong> a scheduled job (≤10 accounts per tick) reads SailPoint auth-user login and password-change dates for accounts listed on an AgentForge <em>expiry</em> record (<code>READONLY_EXPIRY#</code> in Dynamo, written when credentials are issued—not when an ISC account merely exists). <em>Login days</em> stay 0 when snapshot is off, there is no expiry row for that task, identity cannot be resolved, or the backlog has not polled that account today. Stored login records: ${r.loginSnapshotRecords}.</p>
    <p class="note">Reconciliation: ${r.implementedWithoutSnapshot} implemented row(s) without snapshot · ${r.withoutExpiryRecord} implemented on tenant without AgentForge expiry record · ${r.tenantAccountsInPeriod} task(s) with tenant accounts in period · ${r.tenantAccountCount} Test Drive account(s) on tenant (${r.tenantLinkedToTaskCount} linked to a task via location${r.tenantScanError ? ` · tenant scan failed: ${escapeHtml(r.tenantScanError)}` : ""}).</p>
    <div class="scroll">
      <table>
        <thead><tr>
          <th class="col-date">Created</th><th>Sandbox account</th><th>Company</th><th title="Request For: internal, customer, partner">Type</th><th>Asana status</th><th>Requester</th>
          <th class="num">Login days</th><th>Last login</th><th title="Set own password (snapshot)">Password</th><th>On tenant</th><th>Task</th><th>Flags</th>
        </tr></thead>
        <tbody>${rows}</tbody>
      </table>
    </div>
  </main>
</body>
</html>`;
}