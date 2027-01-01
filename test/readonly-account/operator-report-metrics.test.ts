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
    ...partial,
  };
}

describe("operator leadership summary", () => {
  it("counts external adoption and activation by type", () => {
    const accounts: OperatorAccountRow[] = [
      row({
        requestType: "customer",
        sandboxAccount: "a",
        loginEventCount: 3,
        eventActiveDays: 2,
        lastSeenAt: "2026-12-30T10:00:00.000Z",
      }),
      row({ requestType: "customer", sandboxAccount: "b" }),
      row({ requestType: "partner", sandboxAccount: "c" }),
      row({
        requestType: "internal",
        sandboxAccount: "d",
        loginEventCount: 1,
        eventActiveDays: 1,
        lastSeenAt: "2026-12-31T08:00:00.000Z",
      }),
      row({ requestType: "unknown", sandboxAccount: "(unknown account)" }),
    ];
    const summary = buildOperatorLeadershipSummary(accounts, "2026-12-31");
    assert.equal(summary.external.accounts, 3);
    assert.equal(summary.external.customer, 2);
    assert.equal(summary.external.partner, 1);
    assert.equal(summary.external.activated, 1);
    assert.equal(summary.external.activation_pct, 33.3);
    assert.equal(summary.internal.activated, 1);
    assert.equal(summary.unknown_type_accounts, 1);
    const customerRate = summary.activation_by_type.find((entry) => entry.type === "customer");
    assert.equal(customerRate?.activated, 1);
    assert.equal(customerRate?.rate_pct, 50);
  });
});