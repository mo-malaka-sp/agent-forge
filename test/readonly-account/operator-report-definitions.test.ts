import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  activatedInPeriod,
  accountStatus,
  expiredUnusedExternal,
  expiringUnusedExternal,
  returningInPeriod,
  utcDateAddDays,
} from "@/lib/readonly-account/operator-report-definitions";

const period = {
  periodFrom: "2026-12-14",
  periodTo: "2026-12-31",
  reportDate: "2026-12-31",
};

describe("operator report definitions", () => {
  it("uses UTC day boundaries for snapshot login days in period", () => {
    const input = {
      requestType: "customer",
      ...period,
      loginDates: ["2026-12-13", "2026-12-14", "2026-12-31", "2027-01-01"],
      eventActiveDays: 0,
      loginEventCount: 0,
      passwordSet: false,
      expiresAt: "2027-01-05T00:00:00.000Z",
    };
    assert.equal(activatedInPeriod(input), true);
    assert.equal(returningInPeriod(input), true);
  });

  it("counts customer with ISC login as external activation", () => {
    const input = {
      requestType: "customer",
      ...period,
      loginDates: [],
      eventActiveDays: 1,
      loginEventCount: 2,
      passwordSet: false,
      expiresAt: null,
    };
    assert.equal(activatedInPeriod(input), true);
    assert.equal(accountStatus(input), "Active");
  });

  it("labels expired unused external accounts", () => {
    const rows = [
      {
        requestType: "customer",
        ...period,
        loginDates: [],
        eventActiveDays: 0,
        loginEventCount: 0,
        passwordSet: false,
        expiresAt: "2026-12-20T00:00:00.000Z",
      },
    ];
    const expired = expiredUnusedExternal(rows, period.reportDate);
    assert.equal(expired.kind, "count");
    assert.equal(expired.kind === "count" ? expired.value : -1, 1);
    assert.equal(accountStatus(rows[0]!), "Expired unused");
  });

  it("reports expiry gap instead of zero when all external lack expiry", () => {
    const rows = [
      {
        requestType: "customer",
        ...period,
        loginDates: [],
        eventActiveDays: 0,
        loginEventCount: 0,
        passwordSet: false,
        expiresAt: null,
      },
    ];
    assert.equal(expiringUnusedExternal(rows, period.reportDate).kind, "na");
  });

  it("adds UTC calendar days", () => {
    assert.equal(utcDateAddDays("2026-12-31", -6), "2026-12-25");
    assert.equal(utcDateAddDays("2026-12-31", 7), "2027-01-07");
  });
});