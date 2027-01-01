import type { OperatorAdoptionReport } from "@/lib/readonly-account/operator-adoption-report";
import {
  buildOperatorReportPayload,
  embedOperatorReportJson,
} from "@/lib/readonly-account/operator-report-payload";

/** Entro-inspired operator HTML (aggregates only — no stored session drill-down). */
export function renderOperatorReportHtml(report: OperatorAdoptionReport): string {
  const payload = buildOperatorReportPayload(report);
  const json = embedOperatorReportJson(payload);
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${payload.report_title}</title>
<link rel="preconnect" href="https://fonts.googleapis.com">
<link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>
<link href="https://fonts.googleapis.com/css2?family=Poppins:wght@400;500;600;700&display=swap" rel="stylesheet">
<style>
:root {
  --navy: #011c48; --cobalt: #0033a1; --blue: #0071ce; --accent: #0a6bbf;
  --pink: #d60eb5; --aqua: #54c0e8; --lime: #a3d639;
  --bg: #f6f7fa; --card: #fff; --soft: #f0f3f8; --text: #0b1f45; --muted: #5a6a80; --line: #dfe5ee;
  --c-customer: #0033a1; --c-partner: #54c0e8; --c-sailpoint: #d60eb5; --c-other: #8a98ad;
}
* { box-sizing: border-box; }
body { margin: 0; background: var(--bg); color: var(--text); font-family: Poppins, system-ui, sans-serif; font-size: 15px; line-height: 1.5; }
.top { color: #fff; padding: 28px 0 0; background: linear-gradient(115deg, #000 0%, #02112e 30%, #0033a1 74%, #0071ce 100%); }
.top::after { content: ""; display: block; height: 4px; background: linear-gradient(90deg, #d60eb5, #0033a1 42%, #54c0e8 74%, #a3d639); }
.topin { max-width: 1224px; margin: 0 auto; padding: 0 24px 26px; }
.eyebrow { font-size: 12px; letter-spacing: 2.4px; font-weight: 700; color: var(--pink); text-transform: uppercase; }
h1 { font-size: 32px; font-weight: 700; margin: 8px 0 8px; line-height: 1.1; }
.tsub { margin: 0 0 16px; font-size: 15px; color: rgba(255,255,255,.85); }
.pills { display: flex; flex-wrap: wrap; gap: 8px; }
.pill { font-size: 10px; font-weight: 700; letter-spacing: .9px; text-transform: uppercase; border-radius: 999px; padding: 5px 13px; background: rgba(255,255,255,.12); border: 1px solid rgba(255,255,255,.22); }
.wrap { max-width: 1224px; margin: 0 auto; padding: 24px 24px 48px; }
.hero { background: var(--card); border: 1px solid var(--line); border-top: 4px solid var(--accent); border-radius: 14px; padding: 22px 26px 20px; margin-bottom: 24px; }
.tiles { display: grid; grid-template-columns: repeat(auto-fit, minmax(148px, 1fr)); gap: 12px; }
.tile { background: var(--card); border: 1px solid var(--line); border-top: 3px solid var(--accent); border-radius: 8px; padding: 14px 16px; box-shadow: 0 1px 2px rgba(1,28,72,.04); }
.tile .label { font-size: 10px; text-transform: uppercase; letter-spacing: .8px; color: var(--muted); font-weight: 700; }
.tile .value { font-size: 24px; font-weight: 600; margin-top: 4px; font-variant-numeric: tabular-nums; }
.tile .sub { font-size: 11px; color: var(--muted); margin-top: 6px; line-height: 1.35; }
.intline { text-align: left; font-size: 13px; color: var(--muted); margin: 16px 0 0; line-height: 1.5; }
details.tablesec > summary { cursor: pointer; font-weight: 600; font-size: 15px; list-style: none; }
details.tablesec > summary::-webkit-details-marker { display: none; }
details.tablesec[open] .tabletools { display: flex; }
.tabletools { display: none; flex-wrap: wrap; align-items: center; gap: 12px; margin: 14px 0; }
details.tablesec .tableinner { margin-top: 8px; }
.srow.muted { opacity: .65; }
.intline b { color: var(--text); font-weight: 600; }
.sec { background: var(--card); border: 1px solid var(--line); border-radius: 14px; padding: 20px 22px; margin-bottom: 20px; }
.sh { display: flex; flex-wrap: wrap; align-items: center; gap: 12px; margin-bottom: 14px; }
.kick { font-size: 10px; letter-spacing: .9px; text-transform: uppercase; color: var(--pink); font-weight: 700; }
h3 { margin: 4px 0 0; font-size: 20px; font-weight: 600; }
.chipbs { display: flex; flex-wrap: wrap; gap: 6px; margin-left: auto; }
.chipb { font-size: 12px; font-weight: 600; padding: 6px 12px; border-radius: 999px; border: 1px solid var(--line); background: var(--card); cursor: pointer; }
.chipb.on { background: var(--navy); color: #fff; border-color: var(--navy); }
.stack { display: flex; flex-direction: column; gap: 10px; }
.srow { display: grid; grid-template-columns: 120px 1fr 48px; gap: 12px; align-items: center; font-size: 13px; }
.sbar { height: 10px; border-radius: 5px; background: var(--soft); overflow: hidden; }
.sbar i { display: block; height: 100%; border-radius: 5px; }
.search { flex: 1; min-width: 200px; padding: 8px 12px; border: 1px solid var(--line); border-radius: 8px; font: inherit; font-size: 13px; }
.btn { font: inherit; font-size: 12px; font-weight: 600; padding: 7px 12px; border-radius: 8px; border: 1px solid var(--line); background: var(--card); cursor: pointer; }
.btn.pri { background: var(--cobalt); color: #fff; border-color: var(--cobalt); }
.scroll { overflow-x: auto; }
table.main { width: 100%; border-collapse: collapse; font-size: 13px; }
table.main th { background: var(--navy); color: #fff; text-align: left; font-size: 10px; text-transform: uppercase; letter-spacing: .4px; padding: 10px 10px; white-space: nowrap; cursor: pointer; user-select: none; }
table.main td { border-bottom: 1px solid var(--line); padding: 10px 10px; vertical-align: top; }
table.main td.num { text-align: right; font-variant-numeric: tabular-nums; }
table.main th.col-date, table.main td.col-date { white-space: nowrap; font-variant-numeric: tabular-nums; }
.badge { display: inline-block; font-size: 9px; text-transform: uppercase; letter-spacing: .4px; padding: 2px 6px; border-radius: 4px; background: var(--soft); color: var(--muted); margin: 1px 3px 1px 0; }
a { color: var(--cobalt); }
.legend { font-size: 13px; color: var(--muted); line-height: 1.55; padding: 16px 18px; border: 1px solid var(--line); border-radius: 12px; background: var(--card); }
.ft { text-align: center; font-size: 11px; color: var(--muted); margin-top: 16px; }
@media (max-width: 720px) { h1 { font-size: 24px; } .srow { grid-template-columns: 1fr; } }
</style>
</head>
<body>
<header class="top">
  <div class="topin">
    <div class="eyebrow">Internal use only</div>
    <h1 id="title">SAF Test Drive Activity Report</h1>
    <p class="tsub" id="tsub"></p>
    <div class="pills" id="pills"></div>
  </div>
</header>
<main class="wrap">
  <section class="hero">
    <div class="tiles" id="tiles"></div>
    <p class="intline" id="internalLine"></p>
  </section>
  <section class="sec" id="shareSec">
    <div class="sh">
      <div><div class="kick">Adoption</div><h3>Activation rate by type</h3></div>
    </div>
    <div class="stack" id="stack"></div>
  </section>
  <details class="sec tablesec" id="detailSec">
    <summary id="detailSummary">Account details</summary>
    <div class="tabletools sh">
      <input class="search" id="q" type="search" placeholder="Filter TestDrive account or company" autocomplete="off">
      <div class="chipbs" id="typefilter" role="group"></div>
      <button class="btn pri" id="csv" type="button">Download CSV</button>
    </div>
    <div class="tableinner scroll">
    <table class="main">
      <thead><tr id="thead"></tr></thead>
      <tbody id="body"></tbody>
    </table>
    </div>
  </details>
  <p class="legend" id="recon"></p>
  <p class="ft">AgentForge operator report · activity layout v2 · aggregates only</p>
</main>
<script>
const R = ${json};
const TYPE_COLOR = { customer: "var(--c-customer)", partner: "var(--c-partner)", internal: "var(--c-sailpoint)", other: "var(--c-other)" };
let typeFilter = "all";
let query = "";
let sortKey = "account_created";
let sortDir = 1;

function esc(s) {
  return String(s ?? "").replace(/&/g,"&amp;").replace(/</g,"&lt;").replace(/"/g,"&quot;");
}
function requesterLabel(name) {
  if (!name || name === "—") return "—";
  return name.startsWith("@") ? name : "@" + name;
}
function visibleUsers() {
  return R.users.filter((u) => {
    if (typeFilter !== "all" && u.user_type !== typeFilter) return false;
  if (query) {
      const q = query.toLowerCase();
      const hay = (u.testdrive_account + " " + u.company + " " + u.requester).toLowerCase();
      if (!hay.includes(q)) return false;
    }
    return true;
  });
}
function renderHeader() {
  document.getElementById("title").textContent = R.report_title;
  document.getElementById("tsub").innerHTML = "ISC tenant <b>activity</b> by TestDrive account · " + esc(R.time_range.from) + " → " + esc(R.time_range.to);
  document.getElementById("pills").innerHTML = [
    "<span class=\\"pill\\">Report " + esc(R.report_date) + "</span>",
    R.summary.unknown_type_accounts > 0
      ? "<span class=\\"pill\\">" + R.summary.unknown_type_accounts + " unclassified</span>"
      : "",
  ].join("");
  document.getElementById("recon").textContent = R.reconciliation_note;
}
function cardText(metric) {
  if (metric && metric.kind === "na") return { main: "Not available", sub: metric.reason };
  const value = metric && metric.kind === "count" ? metric.value : metric;
  const detail = metric && metric.kind === "count" ? metric.detail : "";
  return { main: String(value ?? ""), sub: detail || "" };
}
function renderTiles() {
  const e = R.summary.external;
  const extSub = e.customer + " customer · " + e.partner + " partner";
  const actPct = e.activation_pct == null ? "—" : e.activation_pct + "%";
  const wk = cardText(e.active_last_7);
  const wkSub =
    e.active_last_7_delta == null
      ? (wk.sub || "prior week comparison hidden when both weeks are zero")
      : ((e.active_last_7_delta > 0 ? "+" : "") + e.active_last_7_delta + " vs prior week");
  const expMain = cardText(e.unused_expiring);
  const expiredLine =
    e.unused_expired.kind === "count"
      ? e.unused_expired.value + " expired unused"
      : e.unused_expired.kind === "na"
        ? e.unused_expired.reason
        : "";
  const i = R.summary.internal;
  document.getElementById("internalLine").innerHTML =
    "Internal use: <b>" + i.activated + " of " + i.accounts + " accounts logged in (" + i.activation_pct + "%)</b>";
  const tiles = [
    ["External accounts", String(e.accounts), extSub, "var(--c-customer)"],
    ["External activation", e.activation_main, actPct + " of external", "var(--blue)"],
    ["Returning", String(e.returning), "2+ login days in period", "var(--aqua)"],
    ["Active last 7 days", wk.main, wkSub, "var(--pink)"],
    ["Unused", expMain.main, e.unused_expiring.kind === "na" ? expMain.sub : (expiredLine ? expiredLine + " · " : "") + "expiring within 7 days", "var(--lime)"],
  ];
  document.getElementById("tiles").innerHTML = tiles.map(([label, value, sub, col]) =>
    "<div class=\\"tile\\" style=\\"border-top-color:" + col + "\\"><div class=\\"label\\">" + esc(label) + "</div><div class=\\"value\\">" + esc(String(value)) + "</div><div class=\\"sub\\">" + esc(sub) + "</div></div>"
  ).join("");
}
function renderShare() {
  let html = R.summary.chart_by_type.map((row) => {
    const pct = row.accounts === 0 ? 0 : row.rate_pct;
    const col = TYPE_COLOR[String(row.type).toLowerCase()] || "var(--accent)";
    return "<div class=\\"srow\\"><span>" + esc(row.type) + " · " + row.activated + "/" + row.accounts + "</span><div class=\\"sbar\\"><i style=\\"width:" + pct + "%;background:" + col + "\\"></i></div><span class=\\"num\\">" + pct + "%</span></div>";
  }).join("");
  if (R.summary.unknown_type_accounts > 0) {
    const u = R.summary.activation_by_type.find((row) => row.type === "unknown");
    html += "<div class=\\"srow muted\\"><span>unknown · " + (u ? u.activated + "/" + u.accounts : "0/0") + " (excluded from adoption)</span><div class=\\"sbar\\"></div><span class=\\"num\\">—</span></div>";
  }
  document.getElementById("stack").innerHTML = html;
}
document.getElementById("detailSummary").textContent = "Account details (" + R.users.length + ")";
const COLS = [
  { k: "account_created", label: "Created", num: false, date: true },
  { k: "testdrive_account", label: "TestDrive account", num: false },
  { k: "company", label: "Company", num: false },
  { k: "user_type", label: "Type", num: false, title: "Request For: internal, customer, partner" },
  { k: "expires", label: "Expires", num: false, date: true },
  { k: "status", label: "Status", num: false },
  { k: "requester", label: "Requester", num: false },
  { k: "last_seen", label: "Last seen", num: false, date: true },
  { k: "event_days", label: "Event days", num: true },
  { k: "login_events", label: "Logins", num: true },
  { k: "session_count", label: "Sessions", num: true },
  { k: "password_set", label: "Password", num: false },
  { k: "on_tenant", label: "On tenant", num: false },
];
function cellValue(u, k) {
  if (k === "last_seen") return esc(u.last_seen_display || "—");
  if (k === "password_set") return u.password_set ? "yes" : "no";
  if (k === "on_tenant") return u.on_tenant ? "yes" : "no";
  if (k === "expires") return u.expires ? esc(u.expires) : "—";
  if (k === "login_events" || k === "session_count" || k === "event_days") return u[k] == null ? "—" : u[k];
  return esc(u[k] ?? "—");
}
function renderTable() {
  const users = [...visibleUsers()].sort((a, b) => {
    let av = a[sortKey] ?? "";
    let bv = b[sortKey] ?? "";
    if (sortKey === "account_created") {
      av = av || "9999-99-99";
      bv = bv || "9999-99-99";
    }
    if (typeof av === "number" && typeof bv === "number") return (av - bv) * sortDir;
    return String(av).localeCompare(String(bv)) * sortDir;
  });
  document.getElementById("thead").innerHTML = COLS.map((c) => {
    const cls = [c.num ? "num" : "", c.date ? "col-date" : ""].filter(Boolean).join(" ");
    const title = c.title ? ' title="' + esc(c.title) + '"' : "";
    return "<th class=\\"" + cls + "\\" data-k=\\"" + c.k + "\\"" + title + ">" + esc(c.label) + "</th>";
  }).join("") + "<th>Task</th>";
  document.getElementById("body").innerHTML = users.map((u) => {
    const task = u.task_url ? '<a href="' + esc(u.task_url) + '" target="_blank" rel="noopener">Task</a>' : esc(u.task_gid);
    const handle = requesterLabel(u.requester);
    const req = u.requester_slack_url ? '<a href="' + esc(u.requester_slack_url) + '" target="_blank" rel="noopener">' + esc(handle) + "</a>" : esc(handle);
    const cells = COLS.map((c) => {
      const val = c.k === "requester" ? req : cellValue(u, c.k);
      const cls = [c.num ? "num" : "", c.date ? "col-date" : ""].filter(Boolean).join(" ");
      return "<td class=\\"" + cls + "\\">" + val + "</td>";
    });
    return "<tr>" + cells.join("") + "<td>" + task + "</td></tr>";
  }).join("");
}
function renderTypeFilter() {
  const types = ["all", ...new Set(R.users.map((u) => u.user_type))];
  document.getElementById("typefilter").innerHTML = types.map((t) =>
    "<button type=\\"button\\" class=\\"chipb" + (typeFilter === t ? " on" : "") + "\\" data-t=\\"" + t + "\\">" + esc(t === "all" ? "All" : t) + "</button>"
  ).join("");
}
document.getElementById("typefilter").addEventListener("click", (e) => {
  const t = e.target.closest("[data-t]");
  if (!t) return;
  typeFilter = t.getAttribute("data-t");
  renderTypeFilter();
  renderTable();
});
document.getElementById("q").addEventListener("input", (e) => { query = e.target.value; renderTable(); });
document.getElementById("thead").addEventListener("click", (e) => {
  const th = e.target.closest("th[data-k]");
  if (!th) return;
  const k = th.getAttribute("data-k");
  if (sortKey === k) sortDir *= -1; else { sortKey = k; sortDir = -1; }
  renderTable();
});
document.getElementById("csv").addEventListener("click", () => {
  const cols = ["account_created","testdrive_account","company","user_type","expires","status","asana_status","requester","last_seen","event_days","login_events","session_count","password_set","on_tenant","activated","task_gid"];
  const lines = [cols.join(",")];
  for (const u of visibleUsers()) {
    lines.push(cols.map((c) => {
      let v = c === "password_set" ? (u.password_set ? "yes" : "no") : c === "on_tenant" ? (u.on_tenant ? "yes" : "no") : c === "activated" ? (u.activated ? "yes" : "no") : c === "last_seen" ? (u.last_seen ?? "") : (u[c] ?? "");
      v = String(v);
      return /[",\\n]/.test(v) ? '"' + v.replace(/"/g, '""') + '"' : v;
    }).join(","));
  }
  const a = document.createElement("a");
  a.href = URL.createObjectURL(new Blob([lines.join("\\n")], { type: "text/csv" }));
  a.download = "saf-test-drive-operator-" + R.time_range.from + "_" + R.time_range.to + ".csv";
  a.click();
});
renderHeader();
renderTiles();
renderShare();
renderTypeFilter();
renderTable();
</script>
</body>
</html>`;
}