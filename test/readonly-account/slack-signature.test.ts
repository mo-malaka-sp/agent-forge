import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { describe, it } from "node:test";

import { verifySlackSignature } from "@/lib/readonly-account/slack-signature";

const SECRET = "test-signing-secret";
const NOW = 1_795_000_000;
const BODY = "payload=%7B%22type%22%3A%22block_actions%22%7D";

function sign(timestamp: string, body: string, secret = SECRET) {
  return `v0=${createHmac("sha256", secret).update(`v0:${timestamp}:${body}`).digest("hex")}`;
}

describe("Slack request signature", () => {
  it("accepts a request signed with the app's signing secret", () => {
    const timestamp = String(NOW);
    assert.equal(
      verifySlackSignature({
        signingSecret: SECRET,
        timestamp,
        body: BODY,
        signature: sign(timestamp, BODY),
        nowSeconds: NOW,
      }),
      true,
    );
  });

  it("refuses a signature made with another secret", () => {
    const timestamp = String(NOW);
    assert.equal(
      verifySlackSignature({
        signingSecret: SECRET,
        timestamp,
        body: BODY,
        signature: sign(timestamp, BODY, "someone-else"),
        nowSeconds: NOW,
      }),
      false,
    );
  });

  it("refuses a body that was changed after signing", () => {
    const timestamp = String(NOW);
    assert.equal(
      verifySlackSignature({
        signingSecret: SECRET,
        timestamp,
        body: `${BODY}&extra=1`,
        signature: sign(timestamp, BODY),
        nowSeconds: NOW,
      }),
      false,
    );
  });

  it("refuses a request older than five minutes", () => {
    const timestamp = String(NOW - 301);
    assert.equal(
      verifySlackSignature({
        signingSecret: SECRET,
        timestamp,
        body: BODY,
        signature: sign(timestamp, BODY),
        nowSeconds: NOW,
      }),
      false,
    );
  });

  it("refuses when the secret, timestamp or signature header is missing", () => {
    const timestamp = String(NOW);
    assert.equal(
      verifySlackSignature({ signingSecret: "", timestamp, body: BODY, signature: sign(timestamp, BODY), nowSeconds: NOW }),
      false,
    );
    assert.equal(
      verifySlackSignature({ signingSecret: SECRET, timestamp: null, body: BODY, signature: sign(timestamp, BODY), nowSeconds: NOW }),
      false,
    );
    assert.equal(
      verifySlackSignature({ signingSecret: SECRET, timestamp, body: BODY, signature: null, nowSeconds: NOW }),
      false,
    );
  });
});
