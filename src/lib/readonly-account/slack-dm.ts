const SLACK_API = "https://slack.com/api";
const REQUEST_TIMEOUT_MS = 8_000;
const MAX_ATTEMPTS = 3;
const MAX_WAIT_MS = 30_000;
const MAX_REASON_LENGTH = 400;
// Slack Enterprise Grid can issue W-prefixed IDs as well as U-prefixed ones.
const SLACK_USER_ID = /^[UW][A-Z0-9]{5,20}$/;
const SLACK_USER_ID_LINE = /^\s*Slack User ID:\s*([UW][A-Z0-9]{5,20})\s*$/im;
// Slack errors that can clear up on their own. Anything else is permanent for this request.
const RETRYABLE_ERRORS = new Set(["ratelimited", "internal_error", "service_unavailable", "fatal_error", "request_timeout"]);
const AUTH_ERRORS = new Set(["invalid_auth", "not_authed", "token_revoked", "token_expired", "account_inactive"]);
const SCOPE_ERRORS = new Set(["missing_scope", "not_allowed_token_type"]);
const USER_ERRORS = new Set(["user_not_found", "users_not_found", "user_not_visible"]);

export const EXPIRY_EXTEND_ACTION = "saf_expiry_extend";
export const EXPIRY_DEPROVISION_ACTION = "saf_expiry_deprovision";
export const OUTLOOK_DRAFT_ACTION = "saf_outlook_draft";

export type DmOutcome =
  | "sent"
  | "missing_slack_credentials"
  | "invalid_slack_user"
  | "user_not_found"
  | "missing_scope"
  | "not_authorized"
  | "slack_unavailable"
  | "slack_rejected";

export type DmResult = {
  status: DmOutcome;
  detail: string;
  sentAt?: string;
};

export type SlackDmOptions = {
  token?: string;
  fetchImpl?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
};

export type DmAccount = {
  account: string;
  code: string;
};

export type TestDriveDm = {
  slackUserId: string;
  accounts: DmAccount[];
  tenantLink: string;
};

type SlackMessage = { text: string; blocks?: unknown[] };

type SlackReply = {
  ok: boolean;
  error?: string;
  transient?: boolean;
  retryAfterMs?: number;
  channel?: { id?: string };
};

// The intake form writes "Slack User ID: <id>" into the task description. Only the
// plain line is read, so Asana's HTML wrapping cannot split the value.
export function slackUserIdFromNotes(notes: string): string {
  return notes.match(SLACK_USER_ID_LINE)?.[1] ?? "";
}

export function testDriveDmText(input: { accounts: DmAccount[]; tenantLink: string }): string {
  // Backticks keep the email and code from being auto-linked or mis-read.
  if (input.accounts.length === 1) {
    const [only] = input.accounts;
    return [
      "Your SAF Test Drive is ready.",
      "",
      `Tenant: ${input.tenantLink}`,
      `Account: \`${only.account}\``,
      `One-time code: \`${only.code}\` (valid for 60 minutes)`,
      "",
      "To sign in:",
      `1. Open ${input.tenantLink}.`,
      "2. Choose Forgot password, then enter your account email.",
      `3. Enter the code \`${only.code}\` and set your own password.`,
      "",
      "Do not share this code. If it has expired, ask your SE to resend it.",
    ].join("\n");
  }
  return [
    `Your SAF Test Drive is ready. You have ${input.accounts.length} accounts.`,
    "",
    `Tenant: ${input.tenantLink}`,
    ...input.accounts.map(
      (entry, index) =>
        `Account ${index + 1}: \`${entry.account}\`, one-time code \`${entry.code}\` (valid for 60 minutes)`,
    ),
    "",
    "To sign in, for each account:",
    `1. Open ${input.tenantLink}.`,
    "2. Choose Forgot password, then enter that account's email.",
    "3. Enter its code and set your own password.",
    "",
    "Do not share these codes. If one has expired, ask your SE to resend it.",
  ].join("\n");
}

// Slack treats & < > as control characters, so a reason cannot create a mention or link.
function escapeSlack(value: string): string {
  return value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

export function declineDmText(input: { slackUserId: string; reason: string }): string {
  const reason = escapeSlack(input.reason.replace(/\s+/g, " ").trim().slice(0, MAX_REASON_LENGTH));
  return [
    "SAF Test Drive Request Update",
    "",
    `Hi <@${input.slackUserId}>,`,
    "",
    "Your SAF Test Drive request could not be completed at this time.",
    "",
    "- Status: DECLINED",
    `- Reason: ${reason || "No specific reason provided."}`,
    "",
    "Next Steps: Please follow up with the team in #saf-testdrive-requests if you need assistance or believe this was declined in error.",
  ].join("\n");
}

// Asks the requester whether to keep the Test Drive accounts after 10 business days.
// The buttons carry the Asana task id. Only the requester's click is accepted (see expiry.ts).
// Replaces the prompt once the requester answers. The buttons are gone, so a second click is
// not possible. The next prompt, if the accounts are extended, is a new message.
export function expiryAnswerMessage(input: {
  slackUserId: string;
  accounts: string[];
  message: string;
}): SlackMessage {
  const list = input.accounts.map((account) => `\`${account}\``).join(", ");
  return {
    text: input.message,
    blocks: [
      {
        type: "section",
        text: {
          type: "mrkdwn",
          text: `Hi <@${input.slackUserId}>,\nYour SAF Test Drive account${input.accounts.length > 1 ? "s" : ""} ${list}.`,
        },
      },
      {
        type: "context",
        elements: [{ type: "mrkdwn", text: input.message }],
      },
    ],
  };
}

export function expiryPromptMessage(input: {
  slackUserId: string;
  taskGid: string;
  accounts: string[];
}): SlackMessage {
  const list = input.accounts.map((account) => `\`${account}\``).join(", ");
  const text = `SAF Test Drive account expiry: ${input.accounts.join(", ")} reached 10 business days. Choose Extend or Deprovision.`;
  return {
    text,
    blocks: [
      {
        type: "section",
        text: {
          type: "mrkdwn",
          text: `Hi <@${input.slackUserId}>,\nYour SAF Test Drive account${input.accounts.length > 1 ? "s" : ""} ${list} reached 10 business days. Do you want to keep ${input.accounts.length > 1 ? "them" : "it"}?`,
        },
      },
      {
        type: "actions",
        elements: [
          {
            type: "button",
            action_id: EXPIRY_EXTEND_ACTION,
            style: "primary",
            text: { type: "plain_text", text: "Extend 10 days" },
            value: `extend:${input.taskGid}`,
          },
          {
            type: "button",
            action_id: EXPIRY_DEPROVISION_ACTION,
            style: "danger",
            text: { type: "plain_text", text: "Deprovision" },
            value: `deprovision:${input.taskGid}`,
          },
        ],
      },
    ],
  };
}

// Outlook on the web opens a new message with the subject and body filled in. The email has no
// recipient, and no account email or one-time code. The requester fills in the bracketed parts.
export const OUTLOOK_COMPOSE_URL = "https://outlook.office.com/mail/deeplink/compose";
// Slack limits a button URL to 3000 characters.
const MAX_BUTTON_URL_LENGTH = 3000;

export function customerEmailTemplate(tenantLink: string): { subject: string; body: string } {
  return {
    subject: "Your SAF Test Drive is ready",
    body: [
      "Hi [customer name],",
      "",
      "Your SAF Test Drive account is ready.",
      "",
      `Tenant: ${tenantLink}`,
      "Account email: [paste the account email from the Slack message]",
      "",
      "To sign in:",
      "1. Open the tenant link.",
      "2. Choose Forgot password, then enter your account email.",
      "3. Enter the one-time code we sent you separately and set your own password.",
      "",
      "The code expires after 60 minutes. If it has expired, ask your SE to send a new one.",
      "",
      "Thanks,",
      "[your name]",
    ].join("\n"),
  };
}

export function outlookDraftUrl(tenantLink: string): string {
  const { subject, body } = customerEmailTemplate(tenantLink);
  const url = `${OUTLOOK_COMPOSE_URL}?subject=${encodeURIComponent(subject)}&body=${encodeURIComponent(body)}`;
  if (url.length > MAX_BUTTON_URL_LENGTH) {
    throw new Error("The Outlook draft link is too long for a Slack button.");
  }
  return url;
}

// The requester's DM. The button opens an Outlook draft in the browser. Clicking it sends
// nothing to AgentForge beyond Slack's own interaction event.
export function testDriveDmMessage(input: { accounts: DmAccount[]; tenantLink: string }): SlackMessage {
  const text = testDriveDmText(input);
  return {
    text,
    blocks: [
      { type: "section", text: { type: "mrkdwn", text } },
      {
        type: "actions",
        elements: [
          {
            type: "button",
            action_id: OUTLOOK_DRAFT_ACTION,
            text: { type: "plain_text", text: "Draft email to customer" },
            url: outlookDraftUrl(input.tenantLink),
          },
        ],
      },
    ],
  };
}

export async function sendTestDriveDm(input: TestDriveDm, options: SlackDmOptions = {}): Promise<DmResult> {
  return deliverDm(
    input.slackUserId,
    () => testDriveDmMessage({ accounts: input.accounts, tenantLink: input.tenantLink }),
    options,
  );
}

export async function sendDeclineDm(
  input: { slackUserId: string; reason: string },
  options: SlackDmOptions = {},
): Promise<DmResult> {
  return deliverDm(input.slackUserId, () => ({ text: declineDmText(input) }), options);
}

export async function sendExpiryPromptDm(
  input: { slackUserId: string; taskGid: string; accounts: string[] },
  options: SlackDmOptions = {},
): Promise<DmResult> {
  return deliverDm(input.slackUserId, () => expiryPromptMessage(input), options);
}

async function deliverDm(
  rawSlackUserId: string,
  buildMessage: () => SlackMessage,
  options: SlackDmOptions,
): Promise<DmResult> {
  const token = (options.token ?? process.env.SLACK_BOT_TOKEN ?? "").trim();
  if (!token) {
    return { status: "missing_slack_credentials", detail: "Slack bot token is not set. The DM was not sent." };
  }
  const slackUserId = rawSlackUserId.trim();
  if (!SLACK_USER_ID.test(slackUserId)) {
    return {
      status: "invalid_slack_user",
      detail: "The task has no valid Slack User ID. The DM was not sent.",
    };
  }
  const opened = await callWithRetry(token, "conversations.open", { users: slackUserId }, options);
  if (!opened.ok) {
    return failure(opened, "conversations.open");
  }
  const channel = opened.channel?.id ?? "";
  if (!channel) {
    return { status: "slack_rejected", detail: "Slack did not open a direct message with the requester." };
  }
  const message = buildMessage();
  const posted = await callWithRetry(
    token,
    "chat.postMessage",
    {
      channel,
      text: message.text,
      ...(message.blocks ? { blocks: message.blocks } : {}),
      unfurl_links: false,
      unfurl_media: false,
    },
    options,
  );
  if (!posted.ok) {
    return failure(posted, "chat.postMessage");
  }
  const sentAt = new Date((options.now ?? Date.now)()).toISOString();
  return { status: "sent", detail: `Slack DM sent at ${sentAt}.`, sentAt };
}

function failure(reply: SlackReply, method: string): DmResult {
  if (reply.transient) {
    return {
      status: "slack_unavailable",
      detail: `Slack did not answer ${method} after ${MAX_ATTEMPTS} tries. The DM was not sent.`,
    };
  }
  const error = reply.error ?? "unknown_error";
  if (AUTH_ERRORS.has(error)) {
    return { status: "not_authorized", detail: `Slack rejected the bot token (${error}). Check SLACK_BOT_TOKEN.` };
  }
  if (SCOPE_ERRORS.has(error)) {
    return {
      status: "missing_scope",
      detail: `The Slack bot is missing a scope for ${method} (${error}). Add im:write and reinstall the app.`,
    };
  }
  if (USER_ERRORS.has(error)) {
    return { status: "user_not_found", detail: `Slack does not know this user ID in the bot's workspace (${error}).` };
  }
  return { status: "slack_rejected", detail: `Slack rejected ${method} (${error}). The DM was not sent.` };
}

async function callWithRetry(
  token: string,
  method: string,
  body: Record<string, unknown>,
  options: SlackDmOptions,
): Promise<SlackReply> {
  const sleep = options.sleep ?? defaultSleep;
  let last: SlackReply = { ok: false, transient: true };
  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt += 1) {
    last = await callSlack(token, method, body, options.fetchImpl ?? fetch);
    if (last.ok) {
      return last;
    }
    const retryable = last.transient === true || RETRYABLE_ERRORS.has(last.error ?? "");
    if (!retryable || attempt === MAX_ATTEMPTS) {
      return last;
    }
    const backoff = Math.min(MAX_WAIT_MS, last.retryAfterMs ?? 1_000 * 2 ** (attempt - 1));
    await sleep(backoff);
  }
  return last;
}

async function callSlack(
  token: string,
  method: string,
  body: Record<string, unknown>,
  fetchImpl: typeof fetch,
): Promise<SlackReply> {
  let response: Response;
  try {
    response = await fetchImpl(`${SLACK_API}/${method}`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json; charset=utf-8",
      },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
  } catch {
    return { ok: false, transient: true };
  }
  if (response.status === 429) {
    const seconds = Number(response.headers.get("retry-after") ?? "1");
    return { ok: false, transient: true, retryAfterMs: Math.max(1, seconds) * 1_000 };
  }
  if (response.status >= 500) {
    return { ok: false, transient: true };
  }
  let payload: { ok?: boolean; error?: string; channel?: { id?: string } } = {};
  try {
    payload = (await response.json()) as typeof payload;
  } catch {
    return { ok: false, transient: true };
  }
  if (payload.ok === true) {
    return { ok: true, channel: payload.channel };
  }
  // Only the error code is kept. The token and the message text never leave this module.
  return { ok: false, error: payload.error ?? "unknown_error" };
}

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
