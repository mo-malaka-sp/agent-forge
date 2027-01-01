import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { buildOperatorReportPayload } from "@/lib/readonly-account/operator-report-payload";
import type { OperatorAdoptionReport } from "@/lib/readonly-account/operator-adoption-report";

describe("operator report payload", () => {
  it("maps rows and login share by type", () => {
    const report: OperatorAdoptionReport = {
      reportDate: "2026-12-31",
      periodFrom: "2026-12-01",
      periodTo: "2026-12-31",
      totals: {
        accounts: 2,
        implemented: 2,
        activated: 1,
        noSnapshot: 0,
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
        },
        {
          taskGid: "2",
          cohortDate: "2026-12-11",
          company: "—",
          requestType: "internal",
          asanaStatus: "Implemented",
          sandboxAccount: "calm.tiger9452",
          identityId: "id-2",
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
        },
      ],
    };
    const payload = buildOperatorReportPayload(report);
    assert.equal(payload.users.length, 2);
    assert.equal(payload.summary.total_login_events, 5);
    assert.equal(payload.users[0]!.testdrive_account, "happy.falcon");
    assert.equal(payload.users[0]!.asana_status, "Implemented");
    assert.equal(payload.users[0]!.user_type, "Customer");
    assert.equal(payload.users[1]!.user_type, "SailPoint");
    assert.equal(payload.users[1]!.idle, true);
    const customer = payload.summary.by_user_type.find((row) => row.type === "Customer");
    assert.equal(customer?.login_events, 5);
    assert.equal(customer?.share_pct, 100);
  });
});