import { withFeatureTenant } from "@/lib/isc/feature-tenant";
import { sailPointClientForDesk } from "@/lib/readonly-account/asana-desk";
import {
  decideTestDriveExpiry,
  deprovisionTestDriveIdentity,
  parseExpiryAction,
} from "@/lib/readonly-account/expiry";
import { verifySlackSignature } from "@/lib/readonly-account/slack-signature";
import { getSafPocStore } from "@/lib/saf-poc/storage";

export const runtime = "nodejs";

// Slack button clicks for the 10-business-day expiry prompt. Every request is verified
// against the app's signing secret before it is read.
type SlackAction = { action_id?: string; value?: string };
type SlackPayload = {
  type?: string;
  user?: { id?: string };
  actions?: SlackAction[];
  response_url?: string;
};

const SLACK_USER_ID = /^[UW][A-Z0-9]{5,20}$/;

function parsePayload(body: string): SlackPayload | null {
  const raw = new URLSearchParams(body).get("payload");
  if (!raw) {
    return null;
  }
  try {
    return JSON.parse(raw) as SlackPayload;
  } catch {
    return null;
  }
}

async function replyToSlack(responseUrl: string | undefined, text: string) {
  if (!responseUrl || !responseUrl.startsWith("https://hooks.slack.com/")) {
    return;
  }
  try {
    await fetch(responseUrl, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ response_type: "ephemeral", replace_original: false, text }),
      signal: AbortSignal.timeout(8000),
    });
  } catch (error) {
    console.error(
      JSON.stringify({
        timestamp: new Date().toISOString(),
        kind: "expiry-reply",
        error: error instanceof Error ? error.message : "unknown_error",
      }),
    );
  }
}

async function POSTUnscoped(request: Request): Promise<Response> {
  const body = await request.text();
  const verified = verifySlackSignature({
    signingSecret: process.env.SLACK_SIGNING_SECRET?.trim() ?? "",
    timestamp: request.headers.get("x-slack-request-timestamp"),
    body,
    signature: request.headers.get("x-slack-signature"),
  });
  if (!verified) {
    return new Response("Unauthorized.", { status: 401 });
  }
  const payload = parsePayload(body);
  if (payload?.type !== "block_actions") {
    return new Response(null, { status: 200 });
  }
  const action = payload.actions?.[0];
  const parsed = parseExpiryAction(action?.value ?? "");
  const userId = payload.user?.id ?? "";
  if (!parsed || !SLACK_USER_ID.test(userId)) {
    return new Response(null, { status: 200 });
  }
  try {
    const result = await decideTestDriveExpiry(
      getSafPocStore(),
      { taskGid: parsed.taskGid, userId, action: parsed.action },
      {
        deprovision: (identityId) => deprovisionTestDriveIdentity(sailPointClientForDesk(), identityId),
      },
    );
    await replyToSlack(payload.response_url, result.message);
  } catch (error) {
    console.error(
      JSON.stringify({
        timestamp: new Date().toISOString(),
        kind: "expiry-decision",
        taskGid: parsed.taskGid,
        error: error instanceof Error ? error.message : "unknown_error",
      }),
    );
    await replyToSlack(payload.response_url, "Something went wrong. Try the button again.");
  }
  return new Response(null, { status: 200 });
}

export const POST = withFeatureTenant("test-drive", POSTUnscoped);
