import { isAdminSlackUser } from "@/lib/readonly-account/admin-channel";
import { withFeatureTenant } from "@/lib/isc/feature-tenant";
import {
  parseExpiryAction,
  requestTestDriveAnswer,
  type ExpiryDecisionResult,
} from "@/lib/readonly-account/expiry";
import { requestResetOtp } from "@/lib/readonly-account/reset-otp";
import { verifySlackSignature } from "@/lib/readonly-account/slack-signature";
import {
  ADMIN_DEPROVISION_ACTION,
  ADMIN_EXTEND_ACTION,
  EXPIRY_DEPROVISION_ACTION,
  EXPIRY_EXTEND_ACTION,
  OTP_DEPROVISION_ACTION,
  OUTLOOK_DRAFT_ACTION,
  RESET_OTP_ACTION,
  parseOtpDeprovisionValue,
  parseResetOtpValue,
  replyToResponseUrl,
  slackDisplayName,
} from "@/lib/readonly-account/slack-dm";
import { getSafPocStore } from "@/lib/saf-poc/storage";

export const runtime = "nodejs";

// Slack button clicks for the Test Drive DM and the admin channel. Every request is verified
// against the app's signing secret before it is read. Each button is routed by its action_id first,
// so an admin click never reaches the requester check and a requester click never reaches the admin check.
type SlackAction = { action_id?: string; value?: string };
type SlackMessage = { text?: string; blocks?: Array<{ type?: string }> };
type SlackPayload = {
  type?: string;
  user?: { id?: string; name?: string; username?: string };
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

// An admin's Extend or Deprovision click from the admin channel. Only the allowlist may press these.
// The result is shown on the admin channel message when the scheduled tick finishes the answer.
async function answerFromAdminChannel(
  actionId: string,
  value: string,
  userId: string,
  fallbackName: string | undefined,
  responseUrl: string | undefined,
) {
  const parsed = parseExpiryAction(value);
  const expected = actionId === ADMIN_EXTEND_ACTION ? "extend" : "deprovision";
  if (!parsed || parsed.action !== expected || !SLACK_USER_ID.test(userId)) {
    return;
  }
  if (!isAdminSlackUser(userId)) {
    await replyToResponseUrl(responseUrl, { text: "Only SAF Test Drive admins can use these buttons." }, false);
    return;
  }
  const actorName = (await slackDisplayName(userId)) || fallbackName?.trim() || undefined;
  let queued: ExpiryDecisionResult;
  try {
    queued = await requestTestDriveAnswer(getSafPocStore(), {
      taskGid: parsed.taskGid,
      userId,
      action: parsed.action,
      source: "admin",
      ...(actorName ? { actorName } : {}),
    });
  } catch (error) {
    console.error(
      JSON.stringify({
        timestamp: new Date().toISOString(),
        kind: "admin-action",
        taskGid: parsed.taskGid,
        error: error instanceof Error ? error.message : "unknown_error",
      }),
    );
    queued = { ok: false, message: "Something went wrong. Try the button again." };
  }
  // Audit trail: who asked for which action on which task, and whether it was accepted.
  console.log(
    JSON.stringify({
      timestamp: new Date().toISOString(),
      kind: "admin-action",
      taskGid: parsed.taskGid,
      action: parsed.action,
      actorId: userId,
      accepted: queued.ok,
    }),
  );
  await replyToResponseUrl(responseUrl, { text: queued.message }, false);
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
  const actionId = action?.action_id ?? "";
  const value = action?.value ?? "";
  const userId = payload.user?.id ?? "";
  const responseUrl = payload.response_url;

  if (actionId === OUTLOOK_DRAFT_ACTION) {
    // The link already opened in the requester's browser. Leave the DM and button as-is so the
    // requester can open the draft again if needed.
    return new Response(null, { status: 200 });
  }
  if (actionId === RESET_OTP_ACTION) {
    const parsedReset = parseResetOtpValue(value);
    if (!parsedReset || !SLACK_USER_ID.test(userId)) {
      return new Response(null, { status: 200 });
    }
    // The click only records the request. The scheduled tick issues the code and replies.
    const requested = await requestResetOtp(getSafPocStore(), { taskGid: parsedReset.taskGid, index: parsedReset.index, userId }, {
      responseUrl,
    });
    if (!requested.ok) {
      await replyToResponseUrl(responseUrl, { text: requested.message }, false);
      return new Response(null, { status: 200 });
    }
    // Buttons go now, so the one-time click cannot be repeated while the code is issued.
    const original = payload.message;
    if (original?.text && original.blocks) {
      await replyToResponseUrl(
        responseUrl,
        withoutButtons(original, "Issuing a new one-time code. This can take up to a minute."),
        true,
      );
    }
    return new Response(null, { status: 200 });
  }
  if (actionId === ADMIN_EXTEND_ACTION || actionId === ADMIN_DEPROVISION_ACTION) {
    const fallbackName = payload.user?.name || payload.user?.username;
    await answerFromAdminChannel(actionId, value, userId, fallbackName, responseUrl);
    return new Response(null, { status: 200 });
  }
  if (actionId === OTP_DEPROVISION_ACTION) {
    const parsedOtp = parseOtpDeprovisionValue(value);
    const original = payload.message;
    if (!parsedOtp || !SLACK_USER_ID.test(userId)) {
      return new Response(null, { status: 200 });
    }
    let queued: ExpiryDecisionResult;
    try {
      queued = await requestTestDriveAnswer(getSafPocStore(), {
        taskGid: parsedOtp.taskGid,
        userId,
        action: "deprovision",
        accountIndex: parsedOtp.index,
        responseUrl,
      });
    } catch (error) {
      console.error(
        JSON.stringify({
          timestamp: new Date().toISOString(),
          kind: "otp-deprovision-request",
          taskGid: parsedOtp.taskGid,
          error: error instanceof Error ? error.message : "unknown_error",
        }),
      );
      queued = { ok: false, message: "Something went wrong. Try the button again." };
    }
    if (queued.ok && original?.text && original.blocks) {
      await replyToResponseUrl(responseUrl, withoutButtons(original, queued.message), true);
    } else {
      await replyToResponseUrl(responseUrl, { text: queued.message }, false);
    }
    return new Response(null, { status: 200 });
  }
  if (actionId !== EXPIRY_EXTEND_ACTION && actionId !== EXPIRY_DEPROVISION_ACTION) {
    return new Response(null, { status: 200 });
  }

  const parsed = parseExpiryAction(value);
  const original = payload.message;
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
      responseUrl,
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
    await replyToResponseUrl(responseUrl, withoutButtons(original, queued.message), true);
  } else {
    await replyToResponseUrl(responseUrl, { text: queued.message }, false);
  }
  return new Response(null, { status: 200 });
}

export const POST = withFeatureTenant("test-drive", POSTUnscoped);
