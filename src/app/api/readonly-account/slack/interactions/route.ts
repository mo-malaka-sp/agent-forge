import { withFeatureTenant } from "@/lib/isc/feature-tenant";
import {
  parseExpiryAction,
  requestTestDriveAnswer,
  type ExpiryDecisionResult,
} from "@/lib/readonly-account/expiry";
import { verifySlackSignature } from "@/lib/readonly-account/slack-signature";
import {
  OUTLOOK_DRAFT_ACTION,
  replyToResponseUrl,
} from "@/lib/readonly-account/slack-dm";
import { getSafPocStore } from "@/lib/saf-poc/storage";

export const runtime = "nodejs";

// Slack button clicks for the 10-business-day expiry prompt. Every request is verified
// against the app's signing secret before it is read.
type SlackAction = { action_id?: string; value?: string };
type SlackMessage = { text?: string; blocks?: Array<{ type?: string }> };
type SlackPayload = {
  type?: string;
  user?: { id?: string };
  actions?: SlackAction[];
  message?: SlackMessage;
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

// The original prompt with its buttons removed and a short note added.
function withoutButtons(message: SlackMessage, note: string) {
  return {
    text: message.text ?? "",
    blocks: [
      ...(message.blocks ?? []).filter((block) => block.type !== "actions"),
      { type: "context", elements: [{ type: "mrkdwn", text: note }] },
    ],
  };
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
  const original = payload.message;
  if (action?.action_id === OUTLOOK_DRAFT_ACTION) {
    // The link already opened in the requester's browser. Replace the DM without the button so it
    // cannot be used twice. The message text and codes are kept exactly as Slack sent them.
    if (original?.text && original.blocks) {
      await replyToResponseUrl(payload.response_url, withoutButtons(original, "Email draft opened."), true);
    }
    return new Response(null, { status: 200 });
  }
  const parsed = parseExpiryAction(action?.value ?? "");
  const userId = payload.user?.id ?? "";
  if (!parsed || !SLACK_USER_ID.test(userId)) {
    return new Response(null, { status: 200 });
  }

  // This only saves the answer. The scheduled tick carries it out and posts the result, because
  // removing accounts takes longer than Slack allows for a response. Keeping this quick is what
  // stops Slack showing a timeout error.
  let queued: ExpiryDecisionResult;
  try {
    queued = await requestTestDriveAnswer(getSafPocStore(), {
      taskGid: parsed.taskGid,
      userId,
      action: parsed.action,
      responseUrl: payload.response_url,
      prompt: original?.text && original.blocks ? { text: original.text, blocks: original.blocks } : undefined,
    });
  } catch (error) {
    console.error(
      JSON.stringify({
        timestamp: new Date().toISOString(),
        kind: "expiry-request",
        taskGid: parsed.taskGid,
        error: error instanceof Error ? error.message : "unknown_error",
      }),
    );
    queued = { ok: false, message: "Something went wrong. Try the button again." };
  }
  if (queued.ok && original?.text && original.blocks) {
    // Hide the buttons while the answer runs, so a second click cannot start another removal.
    await replyToResponseUrl(payload.response_url, withoutButtons(original, queued.message), true);
  } else {
    await replyToResponseUrl(payload.response_url, { text: queued.message }, false);
  }
  return new Response(null, { status: 200 });
}

export const POST = withFeatureTenant("test-drive", POSTUnscoped);
