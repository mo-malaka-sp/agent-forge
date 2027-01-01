import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";

import {
  buildAdoptionReport,
  declineBucketForReason,
  taskIncludedInAdoptionReport,
  type AdoptionReportTask,
} from "@/lib/readonly-account/adoption-report";
import { MNDA_NOT_SIGNED_REASON, TOO_MANY_EMAILS_REASON } from "@/lib/readonly-account/asana";
import type { LoginRecord } from "@/lib/readonly-account/login-snapshot";
import { reportOutputLooksLikeLeak } from "@/lib/readonly-account/report-leak";
import { renderAdoptionReportCsv, renderAdoptionReportHtml } from "@/lib/readonly-account/report-render";
import {
  identityIdForSandboxSignIn,
  identitySearchFiltersForSignIn,
  lastSeenAtFromAuthUser,
  mergeLoginRecord,
  pickIdentityRowForSignIn,
  selectSnapshotCandidates,
  LOGIN_SNAPSHOT_BATCH_SIZE,
  TESTDRIVE_TESTMAIL_SUFFIX,
  utcDateFromAuthField,
  utcDateFromTimestamp,
} from "@/lib/readonly-account/login-snapshot";
import { buildOperatorAdoptionReport } from "@/lib/readonly-account/operator-adoption-report";
import type { ExpiryRecord } from "@/lib/readonly-account/expiry";
import { createFileStore } from "@/lib/saf-poc/storage";

function customerNotes(company: string, email: string): string {
  return [
    "Request For: Customer",
    `Prospect/Customer: ${company}`,
    "MNDA Signed?: Yes",
    `Main Contact Email(s): ${email}`,
  ].join("\n");
}

describe("adoption report funnel", () => {
  const desk = { doneStatus: "Implemented", declinedStatus: "Declined" };

  it("counts activated and returned companies from login records", () => {
    const tasks: AdoptionReportTask[] = [
      {
        taskGid: "1000000000001",
        cohortDate: "2026-12-01",
        status: "Implemented",
        notes: customerNotes("Acme Inc", "lead@example.com"),
      },
      {
        taskGid: "1000000000002",
        cohortDate: "2026-12-05",
        status: "Implemented",
        notes: customerNotes("Beta Co", "other@example.com"),
      },
    ];
    const logins: LoginRecord[] = [
      {
        taskGid: "1000000000001",
        username: "happy.falcon",
        identityId: "id-1",
        tenant: "company26548-poc",
        passwordSetAt: "2026-12-02T00:00:00.000Z",
        loginDates: ["2026-12-02", "2026-12-04"],
        lastSeenAt: "2026-12-04T18:00:00.000Z",
        lastCheckedAt: "2026-12-04T10:00:00.000Z",
        extensionCount: 0,
        endedAt: null,
        endReason: null,
      },
    ];
    const report = buildAdoptionReport(tasks, logins, {
      from: "2026-12-01",
      to: "2026-12-31",
      reportDate: "2026-12-10",
      ...desk,
    });
    assert.equal(report.totals.companiesRequested, 2);
    assert.equal(report.totals.companiesActivated, 1);
    assert.equal(report.totals.companiesReturned, 1);
    assert.equal(report.totals.companiesActivationUnknown, 1);
  });

  it("merges company aliases", () => {
    const tasks: AdoptionReportTask[] = [
      {
        taskGid: "1000000000001",
        cohortDate: "2026-12-01",
        status: "Implemented",
        notes: customerNotes("Acme", "a@example.com"),
      },
      {
        taskGid: "1000000000002",
        cohortDate: "2026-12-02",
        status: "Implemented",
        notes: customerNotes("Acme Inc", "b@example.com"),
      },
    ];
    const report = buildAdoptionReport(tasks, [], {
      from: "2026-12-01",
      to: "2026-12-31",
      reportDate: "2026-12-10",
      aliases: [{ canonical: "Acme", matches: ["Acme Inc"] }],
      ...desk,
    });
    assert.equal(report.totals.companiesRequested, 1);
  });

  it("excludes internal and sailpoint customer emails", () => {
    const internal: AdoptionReportTask = {
      taskGid: "1000000000003",
      cohortDate: "2026-12-01",
      status: "Implemented",
      notes: "Request For: Internal SailPoint employee\nProspect/Customer: SailPoint",
    };
    const staff: AdoptionReportTask = {
      taskGid: "1000000000004",
      cohortDate: "2026-12-01",
      status: "Implemented",
      notes: customerNotes("Customer", "rep@sailpoint.com"),
    };
    assert.equal(taskIncludedInAdoptionReport(internal), false);
    assert.equal(taskIncludedInAdoptionReport(staff), false);
  });

  it("groups decline reasons", () => {
    assert.equal(declineBucketForReason(MNDA_NOT_SIGNED_REASON), "mnda");
    assert.equal(declineBucketForReason(TOO_MANY_EMAILS_REASON), "too_many_emails");
    assert.equal(declineBucketForReason("SailPoint did not create the account"), "technical");
  });
});

describe("login snapshot helpers", () => {
  it("parses ISO and epoch timestamps to UTC dates", () => {
    assert.equal(utcDateFromTimestamp("2026-12-03T15:04:05.000Z"), "2026-12-03");
    assert.equal(utcDateFromTimestamp("2026-12-03"), "2026-12-03");
    assert.equal(
      utcDateFromAuthField(Date.parse("2026-12-03T15:04:05.000Z")),
      "2026-12-03",
    );
    assert.equal(utcDateFromAuthField(0), null);
    assert.equal(utcDateFromAuthField(1), null);
  });

  it("records login days from currentLoginTimestamp when lastLogin is unset", () => {
    const record = mergeLoginRecord(null, {
      taskGid: "1",
      username: "jazzy.falcon3497",
      identityId: "id",
      tenant: "t",
      extensionCount: 0,
      authUser: { currentLoginTimestamp: Date.parse("2026-12-30T18:00:00.000Z") },
      now: new Date("2026-12-31T12:00:00.000Z"),
    });
    assert.deepEqual(record.loginDates, ["2026-12-30"]);
  });

  it("re-queues same-day snapshot when no login day was recorded yet", () => {
    const records: ExpiryRecord[] = [
      {
        taskGid: "1",
        slackUserId: "U1",
        createdAt: "2026-12-01T00:00:00.000Z",
        accounts: [
          {
            account: "gentle.lemur4989",
            signInName: "gentle.lemur4989",
            identityId: "id-a",
            expiresAt: "2027-01-01T00:00:00.000Z",
          },
        ],
      },
    ];
    const logins: LoginRecord[] = [
      {
        taskGid: "1",
        username: "gentle.lemur4989",
        identityId: "id-a",
        tenant: "t",
        passwordSetAt: "2026-12-30",
        loginDates: [],
        lastSeenAt: null,
        lastCheckedAt: "2026-12-31T08:00:00.000Z",
        extensionCount: 0,
        endedAt: null,
        endReason: null,
      },
    ];
    const batch = selectSnapshotCandidates(records, logins, new Date("2026-12-31T15:00:00.000Z"));
    assert.equal(batch.length, 1);
    assert.equal(batch[0]!.account.signInName, "gentle.lemur4989");
  });

  it("resolves sandbox sign-in to testmail alias identity", () => {
    const rows = [
      {
        id: "wrong",
        alias: "calm.moose3963@testmail.identitysoon.com",
        name: "calm.moose3963@testmail.identitysoon.com",
      },
      {
        id: "a3be662091ba45749906084fcfe8ce2b",
        alias: `calm.tiger9452${TESTDRIVE_TESTMAIL_SUFFIX}`,
        name: `calm.tiger9452${TESTDRIVE_TESTMAIL_SUFFIX}`,
      },
    ];
    const picked = pickIdentityRowForSignIn(rows, "calm.tiger9452");
    assert.equal(picked?.id, "a3be662091ba45749906084fcfe8ce2b");
    const filters = identitySearchFiltersForSignIn("calm.tiger9452");
    assert.ok(filters.some((filter) => filter.includes(TESTDRIVE_TESTMAIL_SUFFIX)));
  });

  it("looks up identity id with fallback filters", async () => {
    const calls: string[] = [];
    const client = {
      listRecords: async (path: string) => {
        calls.push(path);
        if (path.includes(encodeURIComponent(`alias eq "calm.tiger9452"`))) {
          return [];
        }
        if (path.includes(encodeURIComponent(`alias eq "calm.tiger9452${TESTDRIVE_TESTMAIL_SUFFIX}"`))) {
          return [{ id: "id-tiger", alias: `calm.tiger9452${TESTDRIVE_TESTMAIL_SUFFIX}` }];
        }
        return [];
      },
      request: async () => ({}),
    };
    const id = await identityIdForSandboxSignIn(client as never, "calm.tiger9452");
    assert.equal(id, "id-tiger");
    assert.ok(calls.length >= 2);
  });

  it("stores lastSeenAt from auth-user login timestamps", () => {
    const record = mergeLoginRecord(null, {
      taskGid: "1",
      username: "calm.tiger9452",
      identityId: "id",
      tenant: "t",
      extensionCount: 0,
      authUser: {
        lastLoginTimestamp: Date.parse("2026-12-31T10:00:00.000Z"),
        currentLoginTimestamp: Date.parse("2026-12-31T22:15:00.000Z"),
      },
      now: new Date("2026-12-31T23:00:00.000Z"),
    });
    assert.equal(record.lastSeenAt, "2026-12-31T22:15:00.000Z");
    assert.equal(
      lastSeenAtFromAuthUser({
        lastLoginTimestamp: Date.parse("2026-12-31T10:00:00.000Z"),
        currentLoginTimestamp: Date.parse("2026-12-31T22:15:00.000Z"),
      }),
      "2026-12-31T22:15:00.000Z",
    );
    assert.deepEqual(record.loginDates, ["2026-12-31"]);
  });

  it("dedupes login dates on merge", () => {
    const first = mergeLoginRecord(null, {
      taskGid: "1",
      username: "user",
      identityId: "id",
      tenant: "t",
      extensionCount: 0,
      authUser: { lastLoginTimestamp: "2026-12-01T08:00:00.000Z" },
      now: new Date("2026-12-01T09:00:00.000Z"),
    });
    const second = mergeLoginRecord(first, {
      taskGid: "1",
      username: "user",
      identityId: "id",
      tenant: "t",
      extensionCount: 0,
      authUser: { lastLoginTimestamp: "2026-12-01T18:00:00.000Z" },
      now: new Date("2026-12-01T20:00:00.000Z"),
    });
    assert.deepEqual(second.loginDates, ["2026-12-01"]);
  });

  it("orders snapshot batch as 10 per tick", () => {
    const records: ExpiryRecord[] = [
      {
        taskGid: "1",
        slackUserId: "U1",
        createdAt: "2026-12-01T00:00:00.000Z",
        accounts: [{ account: "a", signInName: "a", identityId: "id-a", expiresAt: "2027-01-01T00:00:00.000Z" }],
      },
    ];
    const logins: LoginRecord[] = [];
    const now = new Date("2026-12-15T12:00:00.000Z");
    for (let index = 0; index < 25; index += 1) {
      records.push({
        taskGid: String(index + 2),
        slackUserId: "U1",
        createdAt: "2026-12-01T00:00:00.000Z",
        accounts: [
          {
            account: `u${index}`,
            signInName: `u${index}`,
            identityId: `id-${index}`,
            expiresAt: "2027-01-01T00:00:00.000Z",
          },
        ],
      });
    }
    const batch = selectSnapshotCandidates(records, logins, now, LOGIN_SNAPSHOT_BATCH_SIZE);
    assert.equal(batch.length, 10);
  });

  it("conditional put prevents lost login dates", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "login-snapshot-"));
    const store = createFileStore(path.join(dir, "state.json"));
    const key = "READONLY_LOGIN#1#user";
    const record = {
      taskGid: "1",
      username: "user",
      identityId: "id",
      tenant: "t",
      passwordSetAt: null,
      loginDates: ["2026-12-01"],
      lastSeenAt: null,
      lastCheckedAt: "2026-12-01T10:00:00.000Z",
      extensionCount: 0,
      endedAt: null,
      endReason: null,
    };
    await store.put(key, record);
    const conflict = await store.putIfLastCheckedAt(
      key,
      { ...record, loginDates: ["2026-12-01", "2026-12-02"], lastCheckedAt: "2026-12-02T10:00:00.000Z" },
      "2026-12-01T09:00:00.000Z",
    );
    assert.equal(conflict, "conflict");
    const ok = await store.putIfLastCheckedAt(
      key,
      { ...record, loginDates: ["2026-12-01", "2026-12-02"], lastCheckedAt: "2026-12-02T10:00:00.000Z" },
      "2026-12-01T10:00:00.000Z",
    );
    assert.equal(ok, "written");
    const saved = await store.get<LoginRecord>(key);
    assert.deepEqual(saved?.loginDates, ["2026-12-01", "2026-12-02"]);
  });
});

describe("operator adoption report", () => {
  it("includes internal tasks in the operator report", () => {
    const tasks = [
      {
        taskGid: "1000000000001",
        cohortDate: "2026-12-10",
        status: "Implemented",
        notes: "Request For: Internal SailPoint employee\nProspect/Customer: Customer012\n",
      },
      {
        taskGid: "1000000000002",
        cohortDate: "2026-12-11",
        status: "Implemented",
        notes: customerNotes("Pfizer", "a@example.com"),
      },
    ];
    const expiry: import("@/lib/readonly-account/expiry").ExpiryRecord[] = [
      {
        taskGid: "1000000000001",
        slackUserId: "U1",
        createdAt: "2026-12-10T00:00:00.000Z",
        accounts: [
          { account: "merry.llama7422", signInName: "merry.llama7422", identityId: "id-1", expiresAt: "2027-01-01T00:00:00.000Z" },
        ],
      },
    ];
    const report = buildOperatorAdoptionReport(tasks, expiry, [], new Map([["1000000000001", [{ accountId: "merry.llama7422" }]]]), [], {
      from: "2026-12-01",
      to: "2026-12-31",
      reportDate: "2026-12-31",
      doneStatus: "Implemented",
    });
    assert.equal(report.accounts.length, 2);
    const internal = report.accounts.find((row) => row.sandboxAccount === "merry.llama7422");
    assert.equal(internal?.requestType, "internal");
    assert.ok(internal?.flags.includes("no-snapshot"));
  });

  it("hides excluded sandbox accounts from the operator report", () => {
    const tasks = [
      {
        taskGid: "1000000000005",
        cohortDate: "2026-12-14",
        status: "Implemented",
        notes: "SANDBOX_ACCOUNT: old.sandbox1111\n",
      },
    ];
    const hidden = buildOperatorAdoptionReport(tasks, [], [], new Map(), [], {
      from: "2026-12-01",
      to: "2026-12-31",
      reportDate: "2026-12-31",
      doneStatus: "Implemented",
      excludedSandboxes: new Set(["old.sandbox1111"]),
    });
    assert.equal(hidden.accounts.length, 0);
    assert.equal(hidden.reconciliation.excludedSandboxRows, 1);
  });

  it("prefers a cross-task login record with more login days", () => {
    const tasks = [
      {
        taskGid: "1111111111111",
        cohortDate: "2026-12-30",
        status: "Implemented",
        notes: "SANDBOX_ACCOUNT: daring.badger2964\n",
      },
    ];
    const logins = [
      {
        taskGid: "1111111111111",
        username: "daring.badger2964",
        identityId: "id-empty",
        tenant: "t",
        passwordSetAt: "2026-12-31",
        loginDates: [],
        lastSeenAt: null,
        lastCheckedAt: "2026-12-31T12:00:00.000Z",
        extensionCount: 0,
        endedAt: null,
        endReason: null,
      },
      {
        taskGid: "2222222222222",
        username: "daring.badger2964",
        identityId: "id-1",
        tenant: "t",
        passwordSetAt: "2026-12-30",
        loginDates: ["2026-12-30", "2026-12-31"],
        lastSeenAt: "2026-12-31T20:00:00.000Z",
        lastCheckedAt: "2026-12-31T08:00:00.000Z",
        extensionCount: 0,
        endedAt: null,
        endReason: null,
      },
    ];
    const report = buildOperatorAdoptionReport(tasks, [], logins, new Map(), [], {
      from: "2026-12-01",
      to: "2026-12-31",
      reportDate: "2026-12-31",
      doneStatus: "Implemented",
    });
    assert.equal(report.accounts[0]!.loginDateCount, 2);
  });

  it("matches login snapshot by sandbox username across tasks", () => {
    const tasks = [
      {
        taskGid: "1111111111111",
        cohortDate: "2026-12-30",
        status: "Implemented",
        notes: "SANDBOX_ACCOUNT: daring.badger2964\n",
      },
    ];
    const logins = [
      {
        taskGid: "2222222222222",
        username: "daring.badger2964",
        identityId: "id-1",
        tenant: "t",
        passwordSetAt: "2026-12-30",
        loginDates: ["2026-12-30"],
        lastSeenAt: "2026-12-30T20:00:00.000Z",
        lastCheckedAt: "2026-12-31T00:00:00.000Z",
        extensionCount: 0,
        endedAt: null,
        endReason: null,
      },
    ];
    const activities = [
      {
        taskGid: "1111111111111",
        username: "daring.badger2964",
        identityId: "id-1",
        periodFrom: "2026-12-01",
        periodTo: "2026-12-31",
        loginEventCount: 2,
        authEventCount: 2,
        sessionCount: 1,
        distinctActiveDays: 1,
        lastSeenAt: "2026-12-30T20:00:00.000Z",
        firstSeenAt: "2026-12-30T12:00:00.000Z",
        areaCounts: {},
        collectedAt: "2026-12-31T00:00:00.000Z",
      },
    ];
    const report = buildOperatorAdoptionReport(tasks, [], logins, new Map(), activities, {
      from: "2026-12-01",
      to: "2026-12-31",
      reportDate: "2026-12-31",
      doneStatus: "Implemented",
    });
    assert.equal(report.accounts[0]!.loginDateCount, 1);
    assert.equal(report.accounts[0]!.lastSeenAt, "2026-12-30T20:00:00.000Z");
    assert.ok(report.accounts[0]!.flags.includes("activated"));
    assert.equal(report.totals.activated, 1);
  });

  it("reads sandbox accounts from Asana notes and marks on-tenant when the row name is unknown", () => {
    const tasks = [
      {
        taskGid: "1000000000003",
        cohortDate: "2026-12-12",
        status: "Implemented",
        notes: "Requester: Mo Malaka\nRequest For: Internal SailPoint employee\nSANDBOX_ACCOUNT: jolly.tiger1234\n",
      },
    ];
    const tenant = new Map([["1000000000003", [{ accountId: "jolly.tiger1234" }]]]);
    const fromNotes = buildOperatorAdoptionReport(tasks, [], [], tenant, [], {
      from: "2026-12-01",
      to: "2026-12-31",
      reportDate: "2026-12-31",
      doneStatus: "Implemented",
    });
    assert.equal(fromNotes.accounts.length, 1);
    assert.equal(fromNotes.accounts[0]!.sandboxAccount, "jolly.tiger1234");
    assert.equal(fromNotes.accounts[0]!.onTenant, true);
    assert.equal(fromNotes.accounts[0]!.requester, "Mo Malaka");
    const withField = buildOperatorAdoptionReport(
      [
        {
          ...tasks[0]!,
          notes: "",
          submitterName: "Tim Baker",
          sandboxFromField: "jolly.tiger1234",
        },
      ],
      [],
      [],
      new Map(),
      [],
      {
        from: "2026-12-01",
        to: "2026-12-31",
        reportDate: "2026-12-31",
        doneStatus: "Implemented",
      },
    );
    assert.equal(withField.accounts[0]!.requester, "Tim Baker");

    const fromTenant = buildOperatorAdoptionReport(
      [{ ...tasks[0]!, notes: "Request For: Internal SailPoint employee\n" }],
      [],
      [],
      tenant,
      [],
      {
        from: "2026-12-01",
        to: "2026-12-31",
        reportDate: "2026-12-31",
        doneStatus: "Implemented",
      },
    );
    assert.equal(fromTenant.accounts[0]!.sandboxAccount, "jolly.tiger1234");
    assert.equal(fromTenant.accounts[0]!.onTenant, true);
  });

  it("marks on-tenant by sandbox id when the task id is not on the account location", () => {
    const tasks = [
      {
        taskGid: "9990000000001",
        cohortDate: "2026-12-13",
        status: "Implemented",
        notes: "Request For: customer\nSANDBOX_ACCOUNT: alpha.beta9999\n",
      },
    ];
    const tenantByTask = new Map<string, Array<{ accountId: string }>>();
    const tenantByAccountId = new Map([
      ["alpha.beta9999", { taskGid: "", createdAt: "2026-12-13" }],
    ]);
    const activities = [
      {
        taskGid: "9990000000001",
        username: "alpha.beta9999",
        identityId: "id-a",
        periodFrom: "2026-12-01",
        periodTo: "2026-12-31",
        loginEventCount: 6,
        authEventCount: 8,
        sessionCount: 2,
        distinctActiveDays: 3,
        lastSeenAt: "2026-12-28T12:00:00.000Z",
        firstSeenAt: "2026-12-22T12:00:00.000Z",
        areaCounts: { Auth: 8 },
        collectedAt: "2026-12-31T00:00:00.000Z",
      },
    ];
    const report = buildOperatorAdoptionReport(tasks, [], [], tenantByTask, activities, {
      from: "2026-12-01",
      to: "2026-12-31",
      reportDate: "2026-12-31",
      doneStatus: "Implemented",
      tenantByAccountId,
    });
    assert.equal(report.accounts[0]!.eventActiveDays, 3);
    assert.equal(report.accounts[0]!.sessionCount, 2);
    assert.equal(report.accounts[0]!.onTenant, true);
    assert.equal(report.accounts[0]!.accountCreatedAt, "2026-12-13");
  });
});

describe("report output leak check", () => {
  it("flags emails in rendered output", () => {
    const report = buildAdoptionReport(
      [
        {
          taskGid: "1000000000001",
          cohortDate: "2026-12-01",
          status: "Implemented",
          notes: customerNotes("Safe Co", "hidden@example.com"),
        },
      ],
      [],
      {
        from: "2026-12-01",
        to: "2026-12-31",
        reportDate: "2026-12-10",
        doneStatus: "Implemented",
        declinedStatus: "Declined",
      },
    );
    const html = renderAdoptionReportHtml(report);
    const csv = renderAdoptionReportCsv(report);
    assert.equal(reportOutputLooksLikeLeak(html), null);
    assert.equal(reportOutputLooksLikeLeak(csv), null);
    assert.equal(reportOutputLooksLikeLeak("contact hidden@example.com"), "email address");
    assert.equal(reportOutputLooksLikeLeak("Initial password: 735598"), "one-time code");
    assert.equal(
      reportOutputLooksLikeLeak("One row per sandbox account. Customer contact emails and login codes from Asana are not shown. 2026-12-31"),
      null,
    );
  });
});