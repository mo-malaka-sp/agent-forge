import { createHmac, timingSafeEqual } from "node:crypto";

// Slack signs each request with the app's signing secret. Requests older than five minutes
// are refused to block replays.
const MAX_SKEW_SECONDS = 5 * 60;

export function verifySlackSignature(input: {
  signingSecret: string;
  timestamp: string | null;
  body: string;
  signature: string | null;
  nowSeconds?: number;
}): boolean {
  if (!input.signingSecret || !input.timestamp || !input.signature) {
    return false;
  }
  const sent = Number(input.timestamp);
  if (!Number.isFinite(sent)) {
    return false;
  }
  const now = input.nowSeconds ?? Math.floor(Date.now() / 1000);
  if (Math.abs(now - sent) > MAX_SKEW_SECONDS) {
    return false;
  }
  const expected = `v0=${createHmac("sha256", input.signingSecret)
    .update(`v0:${input.timestamp}:${input.body}`)
    .digest("hex")}`;
  const left = Buffer.from(expected);
  const right = Buffer.from(input.signature);
  return left.length === right.length && timingSafeEqual(left, right);
}
