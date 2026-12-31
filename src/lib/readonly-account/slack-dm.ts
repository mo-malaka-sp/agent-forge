const SLACK_API = "https://slack.com/api";
const REQUEST_TIMEOUT_MS = 8_000;
const MAX_ATTEMPTS = 3;
const MAX_WAIT_MS = 30_000;
const MAX_REASON_LENGTH = 400;
// Slack Enterprise Grid can issue W-prefixed IDs as well as U-prefixed ones.
const SLACK_USER_ID = /^[UW][A-Z0-9]{5,20}$/;

export function isSlackMemberId(value: string): boolean {
  return SLACK_USER_ID.test(value.trim());
}

/** Opens the member profile in the browser (Slack client if installed). */
export function slackMemberProfileUrl(workspaceHost: string, slackUserId: string): string | null {
  if (!isSlackMemberId(slackUserId)) {
    return null;
  }
  const host = workspaceHost.trim().replace(/^https?:\/\//i, "").replace(/\/$/, "");
  if (!host) {
    return null;
  }
  return `https://${host}/team/${slackUserId}`;
}

export function slackWorkspaceHost(env: NodeJS.ProcessEnv = process.env): string {
  const fromEnv = (env.SLACK_WORKSPACE_HOST ?? env.SLACK_TEAM_DOMAIN ?? "").trim();
  return fromEnv || "sailpoint.slack.com";
}
const SLACK_USER_ID_LINE = /^\s*Slack User ID:\s*([UW][A-Z0-9]{5,20})\s*$/im;
// Slack errors that can clear up on their own. Anything else is permanent for this request.
const RETRYABLE_ERRORS = new Set(["ratelimited", "internal_error", "service_unavailable", "fatal_error", "request_timeout"]);
const AUTH_ERRORS = new Set(["invalid_auth", "not_authed", "token_revoked", "token_expired", "account_inactive"]);
const SCOPE_ERRORS = new Set(["missing_scope", "not_allowed_token_type"]);
const USER_ERRORS = new Set(["user_not_found", "users_not_found", "user_not_visible"]);

export const EXPIRY_EXTEND_ACTION = "saf_expiry_extend";
export const EXPIRY_DEPROVISION_ACTION = "saf_expiry_deprovision";
export const OUTLOOK_DRAFT_ACTION = "saf_outlook_draft";
// The requester's DM button that issues a new one-time code for one account and rewrites the DM.
export const RESET_OTP_ACTION = "saf_reset_otp";
export const OTP_DEPROVISION_ACTION = "saf_otp_deprovision";
// Admin channel buttons. Only allowlisted admins can use them (see admin-channel.ts).
export const ADMIN_EXTEND_ACTION = "saf_admin_extend";
export const ADMIN_DEPROVISION_ACTION = "saf_admin_deprovision";

export type DmOutcome =
  | "sent"
  | "missing_slack_credentials"
  | "invalid_slack_user"
  | "user_not_found"
  | "missing_scope"
  | "not_authorized"
  | "slack_unavailable"
  | "slack_rejected"
  | "invalid_thread"
  | "no_thread";

export type DmResult = {
  status: DmOutcome;
  detail: string;
  sentAt?: string;
  // The direct message channel Slack opened for the requester. Set only when a DM was sent.
  channel?: string;
};

export type SlackDmOptions = {
  token?: string;
  fetchImpl?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
};

// One Test Drive account. The email is the customer's address for this account; it is read from the
// Asana task and is never stored in DynamoDB.
export type DmAccount = {
  account: string;
  code: string;
  email?: string;
};

// The requester gets one DM per account, so each one is a separate action.
export type TestDriveDm = {
  slackUserId: string;
  account: DmAccount;
  customerName?: string;
  tenantLink: string;
  // When true, the requester is an internal SailPoint employee requesting personal credentials:
  // no customer email copy-paste block and no Outlook Online draft button.
  internal?: boolean;
};

export type SlackMessage = { text: string; blocks?: unknown[] };

type SlackReply = {
  ok: boolean;
  error?: string;
  transient?: boolean;
  retryAfterMs?: number;
  channel?: { id?: string };
  ts?: string;
  // Set by users.info only. Holds the display name, never the token or the profile contents.
  userName?: string;
};

// The submission message link, as Slack's permalink format gives it. The DM link is built from the
// same workspace host, so only the channel IDs and the thread timestamp are needed.
const SLACK_CHANNEL_ID = /^[CG][A-Z0-9]{2,20}$/;
const SLACK_THREAD_TS = /^\d{10}\.\d{6}$/;
const SLACK_DM_LINK = /^https:\/\/[a-z0-9-]+(?:\.[a-z0-9-]+)*\.slack\.com\/archives\/D[A-Z0-9]{2,20}$/;

// The intake form writes "Slack User ID: <id>" into the task description. Only the
// plain line is read, so Asana's HTML wrapping cannot split the value.
export function slackUserIdFromNotes(notes: string): string {
  return notes.match(SLACK_USER_ID_LINE)?.[1] ?? "";
}

// Where the customer resets the password with the one-time code.
export const OTP_RESET_URL = "https://company26548-poc.identitynow-demo.com/r/default/flow-selection";

// The sign-in steps for one account, shared by the DM and the draft email so the wording matches.
// The tenant link is last, so the customer finds it after the password is changed.
export function signInSteps(tenantLink: string): string[] {
  return [
    `1. Browse to our OTP Reset Password experience: ${OTP_RESET_URL}`,
    "2. Select Reset password, then enter the username listed above.",
    "3. Enter the one-time code. You will be prompted to set your own password.",
    `4. Once your password is changed, sign in to the Test Drive using your new credentials: ${tenantLink}`,
  ];
}

// Outlook on the web opens a new draft with the recipient, subject and body already filled in.
export const OUTLOOK_WEB_COMPOSE_URL = "https://outlook.office.com/mail/deeplink/compose";
// Slack limits a button URL to 3000 characters. A longer draft is left out, so the DM still goes out.
const MAX_BUTTON_URL_LENGTH = 3000;
// A plain address only. Anything else is left out of the draft's To line.
const PLAIN_EMAIL = /^[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+$/;

export const CUSTOMER_EMAIL_SUBJECT = "SailPoint Agentic Fabric Test Drive";

// Shared email body for both the Outlook Online draft and the copy-paste block in the DM.
export function customerEmailBody(input: TestDriveDm): string {
  return [
    "Welcome to SailPoint’s Agentic Fabric Test Drive!",
    "",
    "Your evaluation account is provisioned and ready. Your sign-in details are below:",
    "",
    "Account details:",
    `- Login URL: ${input.tenantLink}`,
    `- Username: ${input.account.account}`,
    `- One-time code: ${input.account.code} (This code will expire within 72 hours)`,
    "",
    "To sign in:",
    ...signInSteps(input.tenantLink),
    "",
    "Important:",
    "- These credentials are assigned to you individually. Please do not share them with anyone else.",
    "- This evaluation account is active for 10 business days and will be deprovisioned once the evaluation period ends.",
    "",
    "We're glad to have you on board and look forward to your feedback!",
    "",
    "Enjoy the drive,",
  ].join("\n");
}

// The draft to this account's customer: their email is the recipient, and the body holds the login URL,
// username and one-time code for this account. The requester reviews the draft and sends it.
// Returns null when the link would be too long for a Slack button.
export function customerDraftUrl(input: TestDriveDm): string | null {
  const body = customerEmailBody(input);
  const email = input.account.email?.trim() ?? "";
  const to = PLAIN_EMAIL.test(email) ? `to=${encodeURIComponent(email)}&` : "";
  const url = `${OUTLOOK_WEB_COMPOSE_URL}?${to}subject=${encodeURIComponent(CUSTOMER_EMAIL_SUBJECT)}&body=${encodeURIComponent(body)}`;
  return url.length > MAX_BUTTON_URL_LENGTH ? null : url;
}

// The requester's DM for one account. The text is mrkdwn. With the draft option, a button under it
// opens the customer draft in Outlook Online. The button stays on the DM after a click so the requester
// can open the draft again if needed. The username and code are code spans, so Slack does not turn an
// email-shaped username into a mailto link. The customer name is escaped, so text from the form cannot
// create a mention or a link.
export function testDriveDmMessage(input: TestDriveDm, options: { draft?: boolean } = {}): SlackMessage {
  if (input.internal) {
    const text = [
      "*Your SailPoint Agentic Fabric Test Drive is ready*",
      "",
      "Here are your personal Test Drive credentials. They are assigned to you individually (do not share) and expire after 90 days (you will be prompted to extend or remove them).",
      "",
      `Username: \`${input.account.account}\``,
      `One-time code: \`${input.account.code}\` (valid for 72 hours)`,
      "",
      "To sign in:",
      ...signInSteps(input.tenantLink),
    ].join("\n");
    return { text };
  }
  const name = (input.customerName ?? "").trim();
  const header = name ? `*Test Drive is ready for ${escapeSlack(name)}*` : "*Your SAF Test Drive is ready*";
  const email = input.account.email?.trim() ?? "";
  const sendLine = email
    ? `Send the following credentials and instructions to ${escapeSlack(email)}`
    : "Send the following credentials and instructions to the customer";
  const copyLines = [
    ...(email ? [`To: ${email}`] : []),
    `Subject: ${CUSTOMER_EMAIL_SUBJECT}`,
    "",
    customerEmailBody(input),
  ];
  const text = [
    header,
    ...(email ? [`Customer email: ${escapeSlack(email)}`] : []),
    "",
    `Username: \`${input.account.account}\``,
    `One-time code: \`${input.account.code}\` (valid for 72 hours)`,
    "",
    sendLine,
    "```",
    ...copyLines,
    "```",
  ].join("\n");
  const draft = options.draft === false ? null : customerDraftUrl(input);
  const buttons: unknown[] = [];
  if (draft) {
    buttons.push({
      type: "button",
      action_id: OUTLOOK_DRAFT_ACTION,
      style: "primary",
      text: { type: "plain_text", text: "Draft email in Outlook Online" },
      url: draft,
    });
  }
  if (buttons.length === 0) {
    return { text };
  }
  return {
    text,
    blocks: [
      { type: "section", text: { type: "mrkdwn", text } },
      { type: "actions", elements: buttons },
      { type: "divider" },
    ],
  };
}

// The Reset OTP button value: the Asana task id and the account's position in the request.
export function resetOtpValue(taskGid: string, index: number): string {
  return `reset_otp:${taskGid}:${index}`;
}

export function parseResetOtpValue(value: string): { taskGid: string; index: number } | null {
  const match = /^reset_otp:([0-9]{5,20}):([0-2])$/.exec(value.trim());
  if (!match) {
    return null;
  }
  return { taskGid: match[1]!, index: Number(match[2]) };
}

export function otpDeprovisionValue(taskGid: string, index: number): string {
  return `deprovision_account:${taskGid}:${index}`;
}

export function parseOtpDeprovisionValue(value: string): { taskGid: string; index: number } | null {
  const match = /^deprovision_account:([0-9]{5,20}):([0-2])$/.exec(value.trim());
  if (!match) {
    return null;
  }
  return { taskGid: match[1]!, index: Number(match[2]) };
}

// Slack treats & < > as control characters, so a reason cannot create a mention or link.
export function escapeSlack(value: string): string {
  return value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

// The decline notice for the submission thread. Every decline is posted there, not sent as a DM.
export function declineThreadText(input: { slackUserId: string; reason: string }): string {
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
  return {
    text: input.message,
    blocks: [
      {
        type: "section",
        text: {
          type: "mrkdwn",
          text: `Hi <@${input.slackUserId}>,\n${input.message}`,
        },
      },
    ],
  };
}

// One account in an expiry prompt. The email is the customer's address for that account, read from
// the Asana task. It is shown only in this private DM, never in the channel.
export type ExpiryPromptAccount = { account: string; email?: string };

export type ExpiryPromptInput = {
  slackUserId: string;
  taskGid: string;
  accounts: Array<string | ExpiryPromptAccount>;
  customerName?: string;
  accountType?: "external" | "internal";
  canExtend?: boolean;
  reminderNumber?: number;
  maxReminders?: number;
};

function promptAccounts(accounts: Array<string | ExpiryPromptAccount>): ExpiryPromptAccount[] {
  return accounts.map((entry) => (typeof entry === "string" ? { account: entry } : entry));
}

export function expiryPromptMessage(input: ExpiryPromptInput): SlackMessage {
  const accounts = promptAccounts(input.accounts);
  const plural = accounts.length > 1;
  const name = (input.customerName ?? "").trim();
  const names = accounts.map((entry) => entry.account).join(", ");
  const isInternal = input.accountType === "internal";
  const termLabel = isInternal ? "90 days" : "10 business days";
  const extendLabel = isInternal ? "Extend 90 days" : "Extend 10 days";
  const canExtend = input.canExtend !== false;
  const text = `SAF Test Drive account expiry${name ? ` for ${name}` : ""}: ${names} reached ${termLabel}. ${canExtend ? "Choose Extend or Deprovision." : "Self-service extension limit reached. Choose Deprovision or contact an admin."}`;
  const forName = name ? ` for *${escapeSlack(name)}*` : "";
  // Each account is on its own line, with the customer's email beside it when one is known.
  const lines = accounts.map((entry) =>
    entry.email ? `- \`${entry.account}\` (${escapeSlack(entry.email)})` : `- \`${entry.account}\``,
  );
  const notes: string[] = [];
  if (!canExtend) {
    notes.push(
      "Maximum of 2 self-service extensions reached. Contact an admin in #help-test-drive-admin to request another extension, or deprovision below.",
    );
  }
  if (input.reminderNumber && input.maxReminders) {
    if (input.reminderNumber >= input.maxReminders) {
      notes.push(
        `Final reminder (${input.reminderNumber} of ${input.maxReminders}): if unanswered, ${plural ? "these accounts" : "this account"} will be automatically deprovisioned on the next daily check.`,
      );
    } else if (input.reminderNumber > 1) {
      notes.push(
        `Reminder ${input.reminderNumber} of ${input.maxReminders}. Unanswered accounts are automatically deprovisioned after ${input.maxReminders} reminders.`,
      );
    }
  }
  const buttons: unknown[] = [];
  if (canExtend) {
    buttons.push({
      type: "button",
      action_id: EXPIRY_EXTEND_ACTION,
      style: "primary",
      text: { type: "plain_text", text: extendLabel },
      value: `extend:${input.taskGid}`,
    });
  }
  buttons.push({
    type: "button",
    action_id: EXPIRY_DEPROVISION_ACTION,
    style: "danger",
    text: { type: "plain_text", text: "Deprovision" },
    value: `deprovision:${input.taskGid}`,
  });
  return {
    text,
    blocks: [
      {
        type: "section",
        text: {
          type: "mrkdwn",
          text: [
            `Hi <@${input.slackUserId}>,`,
            `Your SAF Test Drive ${plural ? "accounts" : "account"}${forName} reached ${termLabel}. Do you want to keep ${plural ? "them" : "it"}?`,
            ...lines,
          ].join("\n"),
        },
      },
      ...notes.map((note) => ({ type: "context", elements: [{ type: "mrkdwn", text: note }] })),
      {
        type: "actions",
        elements: buttons,
      },
    ],
  };
}

// Follow-up DM sent when a Test Drive account has not been activated after the check delay.
// Includes the customer name and email (read from Asana at render time) and the Reset OTP button.
export type OtpPromptInput = {
  slackUserId: string;
  taskGid: string;
  index: number;
  account: string;
  email?: string;
  customerName?: string;
  // Shown above the buttons, for example why the last code could not be issued.
  note?: string;
};

export function otpPromptMessage(input: OtpPromptInput): SlackMessage {
  const name = (input.customerName ?? "").trim();
  const forName = name ? ` for *${escapeSlack(name)}*` : "";
  const accountLine = input.email
    ? `- \`${input.account}\` (${escapeSlack(input.email)})`
    : `- \`${input.account}\``;
  const text = `SAF Test Drive follow-up${name ? ` for ${name}` : ""}: ${input.account} has not logged in yet. Use Reset OTP to issue a new one-time code.`;
  const note = (input.note ?? "").trim();
  return {
    text,
    blocks: [
      {
        type: "section",
        text: {
          type: "mrkdwn",
          text: [
            `Hi <@${input.slackUserId}>,`,
            `The SAF Test Drive account${forName} has not logged in yet and its one-time code may have expired. Need a new code?`,
            accountLine,
          ].join("\n"),
        },
      },
      ...(note
        ? [{ type: "context", elements: [{ type: "mrkdwn", text: escapeSlack(note) }] }]
        : []),
      {
        type: "actions",
        elements: [
          {
            type: "button",
            action_id: RESET_OTP_ACTION,
            style: "primary",
            text: { type: "plain_text", text: "Reset OTP" },
            value: resetOtpValue(input.taskGid, input.index),
          },
          {
            type: "button",
            action_id: OTP_DEPROVISION_ACTION,
            style: "danger",
            text: { type: "plain_text", text: "Deprovision" },
            value: otpDeprovisionValue(input.taskGid, input.index),
          },
        ],
      },
    ],
  };
}

// Sends one message to a requester's DM. Used when the scheduled tick has a result to show.
export async function sendRequesterMessage(
  slackUserId: string,
  message: SlackMessage,
  options: SlackDmOptions = {},
): Promise<DmResult> {
  return deliverDm(slackUserId, () => [message], options);
}

export async function sendOtpPromptDm(
  input: OtpPromptInput,
  options: SlackDmOptions = {},
): Promise<DmResult> {
  return deliverDm(input.slackUserId, () => [otpPromptMessage(input)], options);
}

// One account in the admin channel message. The email is shown here by design: the admin channel is
// the team's own view of each request. Customer emails still never go to a submission thread.
export type AdminAccount = { account: string; email?: string };

export type AdminRequestType = "internal" | "customer" | "partner";

export type AdminAccountInput = {
  taskGid: string;
  customerName?: string;
  requestType?: AdminRequestType | null;
  // The requester's Slack display name, shown for internal requests. Plain code text, never a mention.
  requesterName?: string;
  accounts: AdminAccount[];
  // The last result, shown under the accounts (for example "Extended until ...").
  status?: string;
  // Buttons are shown only while the accounts still exist in SailPoint.
  active: boolean;
};

function adminRequestTypeLabel(type: AdminRequestType | null | undefined): string | null {
  if (type === "internal") {
    return "Internal SailPoint employee";
  }
  if (type === "customer") {
    return "Customer";
  }
  if (type === "partner") {
    return "Partner";
  }
  return null;
}

// The single admin channel message for one Asana task. Extend and Deprovision carry the task id.
// Deprovision asks for confirmation first, because it removes the accounts.
export function adminAccountMessage(input: AdminAccountInput): SlackMessage {
  const name = (input.customerName ?? "").trim();
  const header = `*SAF Test Drive${name ? ` for ${escapeSlack(name)}` : ""}*`;
  const typeLabel = adminRequestTypeLabel(input.requestType);
  // The name is in a code span, not a mention, so the requester is not alerted.
  const internalUser =
    input.requestType === "internal" && input.requesterName
      ? `\`@${escapeSlack(input.requesterName).replace(/`/g, "'")}\``
      : "";
  const lines = input.accounts.map((entry) => {
    const owner = internalUser ? ` | User: ${internalUser}` : entry.email ? ` | Email: ${escapeSlack(entry.email)}` : "";
    return `Username: \`${entry.account}\`${owner}`;
  });
  const taskLink = `<https://app.asana.com/0/0/${input.taskGid}/f|${input.taskGid}>`;
  const text = [
    header,
    ...(typeLabel ? [`Type: ${typeLabel}`] : []),
    ...lines,
    `Asana task: ${taskLink}`,
  ].join("\n");
  const blocks: unknown[] = [{ type: "section", text: { type: "mrkdwn", text } }];
  if (input.status) {
    blocks.push({ type: "context", elements: [{ type: "mrkdwn", text: escapeSlack(input.status) }] });
  }
  if (input.active) {
    blocks.push({
      type: "actions",
      elements: [
        {
          type: "button",
          action_id: ADMIN_EXTEND_ACTION,
          style: "primary",
          text: { type: "plain_text", text: input.requestType === "internal" ? "Extend 90 days" : "Extend 10 days" },
          value: `extend:${input.taskGid}`,
        },
        {
          type: "button",
          action_id: ADMIN_DEPROVISION_ACTION,
          style: "danger",
          text: { type: "plain_text", text: "Deprovision" },
          value: `deprovision:${input.taskGid}`,
          confirm: {
            title: { type: "plain_text", text: "Deprovision these accounts?" },
            text: {
              type: "plain_text",
              text: "The accounts and identities are removed from SailPoint. This cannot be undone.",
            },
            confirm: { type: "plain_text", text: "Deprovision" },
            deny: { type: "plain_text", text: "Cancel" },
            style: "danger",
          },
        },
      ],
    });
  }
  const names = input.accounts.map((entry) => entry.account).join(", ");
  return { text: `SAF Test Drive admin${name ? ` for ${name}` : ""}: ${names}`, blocks };
}

export type ChannelResult = { status: DmOutcome; detail: string; ts?: string };

// Posts one message to a channel the bot is in. Returns the message timestamp so it can be updated.
export async function postChannelMessage(
  input: { channel: string; text: string; blocks?: unknown[] },
  options: SlackDmOptions = {},
): Promise<ChannelResult> {
  const token = (options.token ?? process.env.SLACK_BOT_TOKEN ?? "").trim();
  if (!token) {
    return { status: "missing_slack_credentials", detail: "Slack bot token is not set. The channel message was not posted." };
  }
  if (!SLACK_CHANNEL_ID.test(input.channel)) {
    return { status: "invalid_thread", detail: "The Slack channel is not valid. The channel message was not posted." };
  }
  const posted = await callWithRetry(
    token,
    "chat.postMessage",
    {
      channel: input.channel,
      text: input.text,
      ...(input.blocks ? { blocks: input.blocks } : {}),
      unfurl_links: false,
      unfurl_media: false,
    },
    options,
  );
  if (!posted.ok) {
    return { ...failure(posted, "chat.postMessage") };
  }
  return { status: "sent", detail: "Slack channel message posted.", ts: posted.ts };
}

// Replaces the text and blocks of a message the bot posted earlier.
export async function updateChannelMessage(
  input: { channel: string; ts: string; text: string; blocks?: unknown[] },
  options: SlackDmOptions = {},
): Promise<ChannelResult> {
  const token = (options.token ?? process.env.SLACK_BOT_TOKEN ?? "").trim();
  if (!token) {
    return { status: "missing_slack_credentials", detail: "Slack bot token is not set. The channel message was not updated." };
  }
  if (!SLACK_CHANNEL_ID.test(input.channel) || !SLACK_THREAD_TS.test(input.ts)) {
    return { status: "invalid_thread", detail: "The Slack channel message is not valid. It was not updated." };
  }
  const updated = await callWithRetry(
    token,
    "chat.update",
    {
      channel: input.channel,
      ts: input.ts,
      text: input.text,
      ...(input.blocks ? { blocks: input.blocks } : {}),
    },
    options,
  );
  if (!updated.ok) {
    return { ...failure(updated, "chat.update") };
  }
  return { status: "sent", detail: "Slack channel message updated.", ts: input.ts };
}

// Sends the DM for one account. If Slack rejects the draft button, the DM is sent again as plain
// text, so the codes always go out.
export async function sendTestDriveDm(input: TestDriveDm, options: SlackDmOptions = {}): Promise<DmResult> {
  return deliverDm(
    input.slackUserId,
    () => [testDriveDmMessage(input), testDriveDmMessage(input, { draft: false })],
    options,
  );
}

// Posts the decline notice in the submission thread, mentioning the requester.
export async function sendDeclineThreadReply(
  input: { channel: string; threadTs: string; slackUserId: string; reason: string },
  options: SlackDmOptions = {},
): Promise<DmResult> {
  const slackUserId = input.slackUserId.trim();
  if (!SLACK_USER_ID.test(slackUserId)) {
    return { status: "invalid_slack_user", detail: "The task has no valid Slack User ID. The decline was not posted." };
  }
  const text = declineThreadText({ slackUserId, reason: input.reason });
  return postThreadMessage({ channel: input.channel, threadTs: input.threadTs, text }, options);
}

export async function sendExpiryPromptDm(
  input: ExpiryPromptInput,
  options: SlackDmOptions = {},
): Promise<DmResult> {
  return deliverDm(input.slackUserId, () => [expiryPromptMessage(input)], options);
}

// Posts the first message. When Slack rejects its blocks (for example a button link it does not
// accept), the next, simpler message is tried.
async function deliverDm(
  rawSlackUserId: string,
  buildMessages: () => SlackMessage[],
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
  const messages = buildMessages();
  let posted: SlackReply = { ok: false, error: "no_message" };
  for (const [index, message] of messages.entries()) {
    posted = await callWithRetry(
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
    const blocksRejected = !posted.ok && (posted.error ?? "").startsWith("invalid_blocks");
    if (posted.ok || !blocksRejected || index === messages.length - 1) {
      break;
    }
  }
  if (!posted.ok) {
    return failure(posted, "chat.postMessage");
  }
  const sentAt = new Date((options.now ?? Date.now)()).toISOString();
  return { status: "sent", detail: `Slack DM sent at ${sentAt}.`, sentAt, channel };
}

export type ThreadReplyInput = {
  // The channel and timestamp of the submission message the requester's thread hangs off.
  channel: string;
  threadTs: string;
  slackUserId: string;
  // Link to the requester's direct message channel, for example https://host/archives/D123.
  dmLink: string;
};

export type ThreadMessage = { channel: string; threadTs: string; text: string };

// Posts one message in a submission thread. Callers build the text, so no caller can post a value
// the thread should not show.
export async function postThreadMessage(message: ThreadMessage, options: SlackDmOptions = {}): Promise<DmResult> {
  const token = (options.token ?? process.env.SLACK_BOT_TOKEN ?? "").trim();
  if (!token) {
    return { status: "missing_slack_credentials", detail: "Slack bot token is not set. The thread message was not sent." };
  }
  if (!SLACK_CHANNEL_ID.test(message.channel) || !SLACK_THREAD_TS.test(message.threadTs)) {
    return { status: "invalid_thread", detail: "The Slack thread is not valid. The thread message was not sent." };
  }
  const posted = await callWithRetry(
    token,
    "chat.postMessage",
    {
      channel: message.channel,
      thread_ts: message.threadTs,
      text: message.text,
      unfurl_links: false,
      unfurl_media: false,
    },
    options,
  );
  if (!posted.ok) {
    return failure(posted, "chat.postMessage");
  }
  return { status: "sent", detail: "Slack thread message posted." };
}

// Posts the credentials reply in the submission thread. It names the requester and links to their DM.
// The thread is visible to the whole channel, so it never carries an email, a username or a code.
export async function sendTestDriveThreadReply(
  input: ThreadReplyInput,
  options: SlackDmOptions = {},
): Promise<DmResult> {
  const slackUserId = input.slackUserId.trim();
  if (!SLACK_USER_ID.test(slackUserId) || !SLACK_DM_LINK.test(input.dmLink)) {
    return { status: "invalid_thread", detail: "The Slack user or DM link is not valid. The thread reply was not sent." };
  }
  const text = `<@${slackUserId}> Your SAF Test Drive access details were sent by direct message. <${input.dmLink}|Open your DM>`;
  return postThreadMessage({ channel: input.channel, threadTs: input.threadTs, text }, options);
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
  let payload: {
    ok?: boolean;
    error?: string;
    channel?: { id?: string };
    ts?: string;
    user?: { real_name?: string; name?: string; profile?: { display_name?: string; real_name?: string } };
  } = {};
  try {
    payload = (await response.json()) as typeof payload;
  } catch {
    return { ok: false, transient: true };
  }
  if (payload.ok === true) {
    const user = payload.user;
    const userName = (user?.profile?.display_name || user?.profile?.real_name || user?.real_name || user?.name || "")
      .replace(/\s+/g, " ")
      .trim();
    return { ok: true, channel: payload.channel, ts: payload.ts, userName: userName || undefined };
  }
  // Only the error code is kept. The token and the message text never leave this module.
  return { ok: false, error: payload.error ?? "unknown_error" };
}

// The Slack display name for a member ID, read with users.info (needs the users:read scope).
// Returns null when the lookup fails, so the admin message is still posted without a name.
export async function slackDisplayName(slackUserId: string, options: SlackDmOptions = {}): Promise<string | null> {
  const token = (options.token ?? process.env.SLACK_BOT_TOKEN ?? "").trim();
  if (!token || !SLACK_USER_ID.test(slackUserId)) {
    return null;
  }
  const reply = await callWithRetry(token, "users.info", { user: slackUserId }, options);
  if (reply.ok && reply.userName) {
    return reply.userName;
  }
  // Logs only the Slack error code. No user ID, name or token is written.
  console.warn(
    JSON.stringify({
      timestamp: new Date().toISOString(),
      kind: "slack-display-name",
      error: reply.ok ? "no_display_name" : (reply.error ?? (reply.transient ? "transient" : "unknown_error")),
    }),
  );
  return null;
}

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// Posts to a Slack response_url, which replaces the message it came from (replace) or adds an
// ephemeral one. Failures are logged rather than thrown, so one failed post does not stop the rest.
export async function replyToResponseUrl(
  responseUrl: string | undefined,
  message: { text: string; blocks?: unknown[] },
  replace: boolean,
): Promise<void> {
  if (!responseUrl || !responseUrl.startsWith("https://hooks.slack.com/")) {
    return;
  }
  try {
    await fetch(responseUrl, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        response_type: "ephemeral",
        replace_original: replace,
        text: message.text,
        ...(message.blocks ? { blocks: message.blocks } : {}),
      }),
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
