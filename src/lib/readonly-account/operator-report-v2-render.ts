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
.hero { background: var(--card); border: 1px solid var(--line); border-top: 4px solid var(--accent); border-radius: 14px; padding: 22px 26px; margin-bottom: 24px; }
.box { border-left: 3px solid var(--accent); background: var(--soft); padding: 12px 18px; border-radius: 0 10px 10px 0; font-size: 14px; color: var(--muted); margin-bottom: 16px; }
.tiles { display: grid; grid-template-columns: repeat(auto-fit, minmax(140px, 1fr)); gap: 12px; }
.tile { background: var(--soft); border-top: 3px solid var(--accent); border-radius: 8px; padding: 12px 16px; }
.tile .label { font-size: 10px; text-transform: uppercase; letter-spacing: .8px; color: var(--muted); font-weight: 700; }
.tile .value { font-size: 24px; font-weight: 600; margin-top: 4px; font-variant-numeric: tabular-nums; }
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
    <div class="eyebrow">Internal · Operators</div>
    <h1 id="title">SAF Test Drive Activity Report</h1>
    <p class="tsub" id="tsub"></p>
    <div class="pills" id="pills"></div>
  </div>
</header>
<main class="wrap">
  <section class="hero">
    <div class="box" id="legendBox"></div>
    <div class="tiles" id="tiles"></div>
  </section>
  <section class="sec" id="shareSec">
    <div class="sh">
      <div><div class="kick">Utilization</div><h3>Share of login events</h3></div>
    </div>
    <div class="stack" id="stack"></div>
  </section>
  <section class="sec tablesec">
    <div class="sh">
      <div><div class="kick">Detail</div><h3>TestDrive accounts</h3></div>
      <input class="search" id="q" type="search" placeholder="Filter TestDrive account or company" autocomplete="off">
      <div class="chipbs" id="typefilter" role="group"></div>
      <button class="btn pri" id="csv" type="button">Download CSV</button>
    </div>
    <div class="scroll">
    <table class="main">
      <thead><tr id="thead"></tr></thead>
      <tbody id="body"></tbody>
    </table>
    </div>
  </section>
  <p class="legend" id="recon"></p>
  <p class="ft">AgentForge operator report · activity layout v2 · aggregates only</p>
</main>
<script>
const R = ${json};
const TYPE_COLOR = { customer: "var(--c-customer)", partner: "var(--c-partner)", internal: "var(--c-sailpoint)", other: "var(--c-other)" };
let typeFilter = "all";
let query = "";
let sortKey = "login_events";
let sortDir = -1;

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
    "<span class=\\"pill\\">" + R.summary.accounts + " accounts</span>",
  ].join("");
  document.getElementById("legendBox").textContent = R.legend;
  document.getElementById("recon").textContent = R.reconciliation_note;
}
function renderTiles() {
  const s = R.summary;
  const tiles = [
    ["Accounts", s.accounts],
    ["Implemented", s.implemented],
    ["Activated", s.activated],
    ["With logins", s.with_login_events],
    ["ISC logins", s.total_login_events],
    ["Session buckets", s.total_sessions],
    ["No snapshot", s.no_snapshot],
  ];
  document.getElementById("tiles").innerHTML = tiles.map(([label, value]) =>
    "<div class=\\"tile\\"><div class=\\"label\\">" + esc(label) + "</div><div class=\\"value\\">" + value + "</div></div>"
  ).join("");
}
function renderShare() {
  const max = Math.max(1, ...R.summary.by_user_type.map((x) => x.login_events));
  document.getElementById("stack").innerHTML = R.summary.by_user_type.map((row) => {
    const pct = Math.round((row.login_events / max) * 100);
    const col = TYPE_COLOR[String(row.type).toLowerCase()] || "var(--accent)";
    return "<div class=\\"srow\\"><span>" + esc(row.type) + " · " + row.users + "</span><div class=\\"sbar\\"><i style=\\"width:" + pct + "%;background:" + col + "\\"></i></div><span class=\\"num\\">" + row.login_events + "</span></div>";
  }).join("") || "<p class=\\"muted\\">No login events in range.</p>";
}
const COLS = [
  { k: "account_created", label: "Created", num: false, date: true },
  { k: "testdrive_account", label: "TestDrive account", num: false },
  { k: "company", label: "Company", num: false },
  { k: "user_type", label: "Type", num: false, title: "Request For: internal, customer, partner" },
  { k: "asana_status", label: "Asana status", num: false },
  { k: "requester", label: "Requester", num: false },
  { k: "login_days", label: "Login days", num: true, title: "Distinct UTC days from auth-user snapshot" },
  { k: "last_login_day", label: "Last login day", num: false, date: true, title: "Latest snapshot login day (UTC date only)" },
  { k: "last_seen", label: "Last seen", num: false, date: true, title: "Latest login timestamp from ISC events or auth snapshot" },
  { k: "event_days", label: "Event days", num: true, title: "Distinct UTC days with AUTH login-like events" },
  { k: "login_events", label: "Logins", num: true, title: "Login-like AUTH events in report period" },
  { k: "session_count", label: "Sessions", num: true, title: "30-minute session gap buckets (count only)" },
  { k: "password_set", label: "Password", num: false, title: "Customer set own password (snapshot)" },
  { k: "on_tenant", label: "On tenant", num: false },
];
function cellValue(u, k) {
  if (k === "last_seen") return esc(u.last_seen_display || "—");
  if (k === "last_login_day") return u.last_login_day ? esc(u.last_login_day) : "—";
  if (k === "password_set") return u.password_set ? "yes" : "no";
  if (k === "on_tenant") return u.on_tenant ? "yes" : "no";
  if (k === "login_events" || k === "session_count" || k === "event_days") return u[k] == null ? "—" : u[k];
  return u[k] ?? "—";
}
function renderTable() {
  const users = [...visibleUsers()].sort((a, b) => {
    const av = a[sortKey] ?? "";
    const bv = b[sortKey] ?? "";
    if (typeof av === "number" && typeof bv === "number") return (av - bv) * sortDir;
    return String(av).localeCompare(String(bv)) * sortDir;
  });
  document.getElementById("thead").innerHTML = COLS.map((c) => {
    const cls = [c.num ? "num" : "", c.date ? "col-date" : ""].filter(Boolean).join(" ");
    const title = c.title ? ' title="' + esc(c.title) + '"' : "";
    return "<th class=\\"" + cls + "\\" data-k=\\"" + c.k + "\\"" + title + ">" + esc(c.label) + "</th>";
  }).join("") + "<th>Task</th><th>Flags</th>";
  document.getElementById("body").innerHTML = users.map((u) => {
    const flags = (u.flags || []).map((f) => "<span class=\\"badge\\">" + esc(f) + "</span>").join("");
    const task = u.task_url ? '<a href="' + esc(u.task_url) + '" target="_blank" rel="noopener">Task</a>' : esc(u.task_gid);
    const handle = requesterLabel(u.requester);
    const req = u.requester_slack_url ? '<a href="' + esc(u.requester_slack_url) + '" target="_blank" rel="noopener">' + esc(handle) + "</a>" : esc(handle);
    const cells = COLS.map((c) => {
      const val = c.k === "requester" ? req : cellValue(u, c.k);
      const cls = [c.num ? "num" : "", c.date ? "col-date" : ""].filter(Boolean).join(" ");
      return "<td class=\\"" + cls + "\\">" + val + "</td>";
    });
    return "<tr>" + cells.join("") + "<td>" + task + "</td><td>" + flags + "</td></tr>";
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
  const cols = ["account_created","testdrive_account","company","user_type","asana_status","requester","login_days","last_login_day","last_seen","event_days","login_events","session_count","password_set","on_tenant","flags","task_gid"];
  const lines = [cols.join(",")];
  for (const u of visibleUsers()) {
    lines.push(cols.map((c) => {
      let v = c === "flags" ? (u.flags || []).join("|") : c === "password_set" ? (u.password_set ? "yes" : "no") : c === "on_tenant" ? (u.on_tenant ? "yes" : "no") : (u[c] ?? "");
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