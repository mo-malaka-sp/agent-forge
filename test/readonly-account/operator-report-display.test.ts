import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  filterSaneLoginDates,
  formatLastSeenDisplay,
  sanitizeLoginDay,
  sanitizeLastSeenIso,
} from "@/lib/readonly-account/operator-report-display";

describe("operator report display", () => {
  it("drops epoch placeholder dates", () => {
    assert.deepEqual(filterSaneLoginDates(["1970-01-01", "2026-12-30"]), ["2026-12-30"]);
    assert.equal(sanitizeLoginDay("1970-01-01"), null);
    assert.equal(sanitizeLoginDay("2026-12-30"), "2026-12-30");
    assert.equal(sanitizeLastSeenIso("1970-01-01T00:00:00.000Z"), null);
    assert.equal(formatLastSeenDisplay("1970-01-01T00:00:00.000Z"), "—");
    assert.equal(
      formatLastSeenDisplay("2026-12-30T22:26:37.000Z"),
      "2026-12-30 22:26:37 UTC",
    );
  });
});