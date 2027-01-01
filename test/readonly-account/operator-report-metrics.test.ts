import assert from "node:assert/strict";
import { describe, it } from "node:test";

import type { OperatorAccountRow } from "@/lib/readonly-account/operator-adoption-report";
import { buildOperatorLeadershipSummary } from "@/lib/readonly-account/operator-report-metrics";

function row(partial: Partial<OperatorAccountRow> & Pick<OperatorAccountRow, "requestType" | "sandboxAccount">): OperatorAccountRow {
  return {
    taskGid: "1",
    cohortDate: "2026-12-01",
    company: "—",
    asanaStatus: "Implemented",
    identityId: null,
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
    accountCreatedAt: "2026-12-01",
    onTenant: true,
    requester: "—",
    requesterSlackUserId: null,
    flags: [],
    accountStatus: "Not activated",
    ...partial,
  };
}

describe("operator leadership summary", () => {
  it("aligns external activation and chart with table rows", () => {
    const accounts: OperatorAccountRow[] = [
      row({
        requestType: "customer",
        sandboxAccount: "a",
        loginDates: ["2026-12-30"],
        eventActiveDays: 1,
        loginEventCount: 1,
        accountStatus: "Active",
      }),
      row({ requestType: "customer", sandboxAccount: "b" }),
      row({ requestType: "partner", sandboxAccount: "c" }),
      row({
        requestType: "internal",
        sandboxAccount: "d",
        loginEventCount: 1,
        eventActiveDays: 1,
        accountStatus: "Active",
      }),
      row({ requestType: "unknown", sandboxAccount: "z" }),
    ];
    const summary = buildOperatorLeadershipSummary(accounts, "2026-12-31", "2026-12-14", "2026-12-31");
    assert.equal(summary.external.accounts, 3);
    assert.equal(summary.external.activated, 1);
    assert.equal(summary.external.activation_main, "1 of 3");
    assert.equal(summary.unknown_type_accounts, 1);
    assert.equal(summary.chart_by_type.find((entry) => entry.type === "partner")?.accounts, 1);
    const customer = summary.chart_by_type.find((entry) => entry.type === "customer");
    assert.equal(customer?.activated, 1);
    assert.equal(customer?.rate_pct, 50);
  });
});