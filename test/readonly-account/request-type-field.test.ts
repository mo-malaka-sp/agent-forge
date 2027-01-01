import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { requestTypeFromTask } from "@/lib/readonly-account/asana";

describe("request type from task", () => {
  it("falls back to the Request For custom field when notes are empty", () => {
    const type = requestTypeFromTask("", [{ name: "Request For", enum_value: { name: "Customer" } }], "Request For");
    assert.equal(type, "customer");
  });
});