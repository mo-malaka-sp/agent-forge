import type { AdoptionReportResult } from "@/lib/readonly-account/adoption-report";

function escapeHtml(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}

export function csvSafeCell(value: string): string {
  if (/^[=+\-@]/.test(value)) {
    return `'${value}`;
  }
  if (value.includes(",") || value.includes('"') || value.includes("\n")) {
    return `"${value.replaceAll('"', '""')}"`;
  }
  return value;
}

export function renderAdoptionReportHtml(report: AdoptionReportResult): string {
  const rows = report.companies
    .map((row) => {
      const flags = [
        row.provisioned ? "provisioned" : "",
        row.activated ? "activated" : "",
        row.returned ? "returned (min)" : "",
        row.declined ? `declined:${row.declineBucket ?? "other"}` : "",
        row.activationUnknown ? "activation-unknown" : "",
        row.stillInProgress ? "in-progress" : "",
        row.preview ? "preview" : "",
      ]
        .filter(Boolean)
        .join(", ");
      return `<tr><td>${escapeHtml(row.company)}</td><td>${escapeHtml(flags)}</td></tr>`;
    })
    .join("");

  const coverage =
    report.coverage.loginRecordsActive > 0
      ? Math.min(
          100,
          Math.round(
            (report.coverage.loginRecordsCheckedLast48h / report.coverage.loginRecordsActive) * 100,
          ),
        )
      : 0;

  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <title>SAF Test Drive adoption report</title>
  <style>
    body { font-family: system-ui, sans-serif; margin: 2rem; color: #18181b; }
    table { border-collapse: collapse; width: 100%; margin-top: 1rem; }
    th, td { border: 1px solid #d4d4d8; padding: 0.5rem 0.75rem; text-align: left; }
    th { background: #f4f4f5; }
    .muted { color: #52525b; font-size: 0.9rem; }
  </style>
</head>
<body>
  <h1>SAF Test Drive adoption report</h1>
  <p class="muted">Report date: ${escapeHtml(report.reportDate)} · Period: ${escapeHtml(report.periodFrom)} to ${escapeHtml(report.periodTo)}</p>
  <p class="muted">Returned logins are a minimum (at most one SailPoint check per day). Activation unknown means no login snapshot before deprovision.</p>
  <p><strong>Coverage:</strong> ${coverage}% of active login records checked in the last 48 hours (${report.coverage.cohortTasksWithLoginRecord} of ${report.coverage.cohortTasks} tasks in this period have a snapshot row).</p>
  <h2>Totals</h2>
  <ul>
    <li>Companies requested: ${report.totals.companiesRequested}</li>
    <li>Provisioned: ${report.totals.companiesProvisioned}</li>
    <li>Activated: ${report.totals.companiesActivated}</li>
    <li>Returned (at least): ${report.totals.companiesReturned}</li>
    <li>Declined: ${report.totals.companiesDeclined}</li>
    <li>Activation unknown: ${report.totals.companiesActivationUnknown}</li>
    <li>Code never used: ${report.totals.companiesCodeNeverUsed}</li>
    <li>Extended: ${report.totals.companiesExtended}</li>
    <li>Expired (system): ${report.totals.companiesExpired}</li>
    <li>Still in progress: ${report.totals.companiesStillInProgress}</li>
  </ul>
  <h2>Decline reasons</h2>
  <ul>
    <li>MNDA: ${report.declineReasons.mnda}</li>
    <li>Too many emails: ${report.declineReasons.too_many_emails}</li>
    <li>Technical: ${report.declineReasons.technical}</li>
    <li>Other: ${report.declineReasons.other}</li>
  </ul>
  <h2>Companies</h2>
  <table>
    <thead><tr><th>Company</th><th>Status flags</th></tr></thead>
    <tbody>${rows}</tbody>
  </table>
</body>
</html>`;
}

export function renderAdoptionReportCsv(report: AdoptionReportResult): string {
  const header = "company,provisioned,activated,returned,declined,activation_unknown,still_in_progress,preview";
  const lines = report.companies.map((row) =>
    [
      csvSafeCell(row.company),
      row.provisioned,
      row.activated,
      row.returned,
      row.declined,
      row.activationUnknown,
      row.stillInProgress,
      row.preview,
    ].join(","),
  );
  return [header, ...lines].join("\n");
}

export function adoptionReportSlackSummary(report: AdoptionReportResult): string {
  const t = report.totals;
  return [
    `SAF Test Drive adoption (${report.periodFrom} to ${report.periodTo})`,
    `Requested: ${t.companiesRequested} · Provisioned: ${t.companiesProvisioned} · Activated: ${t.companiesActivated}`,
    `Returned (≥): ${t.companiesReturned} · In progress: ${t.companiesStillInProgress} · Unknown activation: ${t.companiesActivationUnknown}`,
    "Open the signed-in report link for company detail.",
  ].join("\n");
}