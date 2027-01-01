import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { buildOperatorReportPayload } from "@/lib/readonly-account/operator-report-payload";
import type { OperatorAdoptionReport } from "@/lib/readonly-account/operator-adoption-report";
import { reportOutputLooksLikeLeak } from "@/lib/readonly-account/report-leak";

describe("operator report payload", () => {
  it("maps external leadership summary without contact emails", () => {
    const report: OperatorAdoptionReport = {
      reportDate: "2026-12-31",
      periodFrom: "2026-12-14",
      periodTo: "2026-12-31",
      totals: {
        accounts: 2,
        implemented: 2,
        activated: 1,
        noSnapshot: 1,
        onTenantOnly: 0,
      },
      reconciliation: {
        tenantAccountsInPeriod: 0,
        tenantAccountCount: 0,
        tenantLinkedToTaskCount: 0,
        loginSnapshotRecords: 0,
        withoutExpiryRecord: 0,
        implementedWithoutSnapshot: 0,
        excludedSandboxRows: 0,
        unknownTypeAccounts: 0,
        missingExpiryAccounts: 1,
        missingCompanyAccounts: 0,
        excludedByCohortAccountRows: 5,
      },
      asanaLinks: null,
      slackWorkspaceHost: "example.slack.com",
      accounts: [
        {
          taskGid: "1",
          cohortDate: "2026-12-10",
          company: "Acme",
          requestType: "customer",
          asanaStatus: "Implemented",
          sandboxAccount: "happy.falcon",
          identityId: "id-1",
          loginDates: ["2026-12-30"],
          loginDateCount: 1,
          lastLoginDate: "2026-12-30",
          lastSeenAt: "2026-12-30T12:00:00.000Z",
          eventActiveDays: 2,
          loginEventCount: 5,
          sessionCount: 3,
          passwordSet: true,
          lastSnapshotAt: null,
          extensionCount: 0,
          expiresAt: null,
          endedAt: null,
          accountCreatedAt: "2026-12-10",
          onTenant: true,
          requester: "Mo",
          requesterSlackUserId: null,
          flags: ["activated"],
          accountStatus: "Active",
        },
        {
          taskGid: "2",
          cohortDate: "2026-12-11",
          company: "—",
          requestType: "internal",
          asanaStatus: "Implemented",
          sandboxAccount: "calm.tiger9452",
          identityId: "id-2",
          loginDates: [],
          loginDateCount: 0,
          lastLoginDate: null,
          lastSeenAt: null,
          eventActiveDays: 0,
          loginEventCount: 0,
          sessionCount: 0,
          passwordSet: false,
          lastSnapshotAt: null,
          extensionCount: 0,
          expiresAt: null,
          endedAt: null,
          accountCreatedAt: "2026-12-11",
          onTenant: false,
          requester: "—",
          requesterSlackUserId: null,
          flags: ["no-snapshot"],
          accountStatus: "Not activated",
        },
      ],
    };
    const payload = buildOperatorReportPayload(report);
    assert.equal(payload.users.length, 2);
    assert.equal(payload.users[0]!.activated, true);
    assert.equal(payload.users[0]!.testdrive_account, "happy.falcon");
    assert.equal(payload.summary.external.activated, 1);
    assert.match(payload.reconciliation_note, /excluded/);
    const embedded = JSON.stringify(payload);
    assert.equal(reportOutputLooksLikeLeak(embedded, { operator: true }), null);
  });
});