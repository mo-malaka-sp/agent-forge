import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  DEFAULT_SESSION_GAP_MINUTES,
  isLoginLikeAuthEvent,
  parseAuditEventRow,
  sessionCountFromTimestamps,
  summarizeIdentityActivity,
} from "@/lib/readonly-account/identity-activity";

describe("identity activity from ISC events", () => {
  it("counts Request Authentication Passed as a login event", () => {
    assert.equal(
      isLoginLikeAuthEvent({
        created: "2026-12-31T16:03:59.940Z",
        type: "AUTH",
        action: "AUTHENTICATION-103",
        technicalName: "AUTHENTICATION_REQUEST_PASSED",
        name: "Request Authentication Passed",
        status: "PASSED",
        actorName: "calm.tiger9452",
      }),
      true,
    );
  });

  it("filters logout events from login-like AUTH events", () => {
    assert.equal(
      isLoginLikeAuthEvent({
        created: "2026-12-31T12:00:00.000Z",
        type: "AUTH",
        action: "AUTHENTICATION-300",
        technicalName: null,
        name: "Logout User Passed",
        status: "PASSED",
        actorName: "calm.tiger9452",
      }),
      false,
    );
    assert.equal(
      isLoginLikeAuthEvent({
        created: "2026-12-31T12:00:00.000Z",
        type: "AUTH",
        action: "AUTHENTICATION-103",
        technicalName: null,
        name: "[sp-login] AuthnProvider",
        status: "PASSED",
        actorName: "calm.tiger9452",
      }),
      true,
    );
  });

  it("buckets sessions with a 30-minute gap", () => {
    const times = [
      "2026-12-31T10:00:00.000Z",
      "2026-12-31T10:10:00.000Z",
      "2026-12-31T11:00:00.000Z",
    ];
    assert.equal(sessionCountFromTimestamps(times, DEFAULT_SESSION_GAP_MINUTES), 2);
    assert.equal(sessionCountFromTimestamps([], DEFAULT_SESSION_GAP_MINUTES), 0);
  });

  it("summarizes distinct active days and login counts", () => {
    const events = [
      "2026-12-28T18:00:00.000Z",
      "2026-12-30T18:00:00.000Z",
      "2026-12-31T10:00:00.000Z",
      "2026-12-31T11:00:00.000Z",
    ].map((created) =>
      parseAuditEventRow({
        created,
        type: "AUTH",
        action: "AUTHENTICATION-103",
        name: "Login Passed",
        status: "PASSED",
        actor: { name: "calm.tiger9452" },
      }),
    );
    const summary = summarizeIdentityActivity(events.filter(Boolean), {
      taskGid: "1",
      username: "calm.tiger9452",
      identityId: "id-1",
      periodFrom: "2026-12-01",
      periodTo: "2026-12-31",
      now: new Date("2026-12-31T23:00:00.000Z"),
    });
    assert.equal(summary.loginEventCount, 4);
    assert.equal(summary.distinctActiveDays, 3);
    assert.equal(summary.sessionCount, 4);
    assert.equal(summary.lastSeenAt, "2026-12-31T11:00:00.000Z");
  });
});