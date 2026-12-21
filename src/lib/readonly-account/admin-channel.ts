import type { SafPocStore } from "@/lib/saf-poc/storage";

import { campaignStatusText } from "@/lib/readonly-account/certification";
import { expiryKey, type ExpiryRecord, type ExpiryTaskContext } from "@/lib/readonly-account/expiry";
import {
  adminAccountMessage,
  postChannelMessage,
  slackDisplayName,
  updateChannelMessage,
  type AdminAccount,
  type AdminRequestType,
  type ChannelResult,
  type SlackDmOptions,
} from "@/lib/readonly-account/slack-dm";

// One admin channel message per Asana task. The channel and the admin allowlist come from the
// environment. The message reference is kept in the shared table so later answers update it in place.
export const ADMIN_MESSAGE_PREFIX = "READONLY_ADMIN_MSG#";

const SLACK_USER_ID = /^[UW][A-Z0-9]{5,20}$/;
const SLACK_CHANNEL_ID = /^[CG][A-Z0-9]{2,20}$/;

export type AdminMessageRef = { channel: string; ts?: string; requesterName?: string };

export function adminMessageKey(taskGid: string): string {
  return `${ADMIN_MESSAGE_PREFIX}${taskGid}`;
}

export function adminChannelId(env: NodeJS.ProcessEnv = process.env): string {
  const id = (env.READONLY_ADMIN_SLACK_CHANNEL_ID ?? "").trim();
  return SLACK_CHANNEL_ID.test(id) ? id : "";
}

export function adminSlackUserIds(env: NodeJS.ProcessEnv = process.env): string[] {
  return (env.READONLY_ADMIN_SLACK_USER_IDS ?? "")
    .split(",")
    .map((value) => value.trim())
    .filter((value) => SLACK_USER_ID.test(value));
}

// Only allowlisted Slack users may press the admin buttons. Everyone else is refused.
export function isAdminSlackUser(userId: string, env: NodeJS.ProcessEnv = process.env): boolean {
  return SLACK_USER_ID.test(userId) && adminSlackUserIds(env).includes(userId);
}

export type AdminPostOutcome = "posted" | "already_posted" | "not_configured" | "failed";

// Posts the task's admin message once. The create claim stops two deliveries from posting twice.
// A failed post releases the claim, so the next delivery can try again. For internal requests the
// requester's display name is looked up once and kept on the message reference for later updates.
export async function postAdminAccountMessageOnce(
  store: SafPocStore,
  input: {
    taskGid: string;
    customerName?: string;
    requestType?: AdminRequestType | null;
    slackUserId?: string;
    // Read from the Asana notes when the workflow wrote it. Otherwise looked up in Slack.
    requesterName?: string;
    accounts: AdminAccount[];
  },
  options: { env?: NodeJS.ProcessEnv; slack?: SlackDmOptions } = {},
): Promise<AdminPostOutcome> {
  const channel = adminChannelId(options.env);
  if (!channel) {
    return "not_configured";
  }
  const key = adminMessageKey(input.taskGid);
  const claimed = await store.create<AdminMessageRef>(key, { channel });
  if (!claimed) {
    return "already_posted";
  }
  const requesterName =
    input.requestType === "internal"
      ? (input.requesterName ||
          (input.slackUserId ? ((await slackDisplayName(input.slackUserId, options.slack)) ?? undefined) : undefined))
      : undefined;
  const message = adminAccountMessage({ ...input, requesterName, active: true });
  const posted: ChannelResult = await postChannelMessage({ channel, ...message }, options.slack);
  if (posted.status !== "sent" || !posted.ts) {
    await store.delete(key);
    return "failed";
  }
  await store.put<AdminMessageRef>(key, {
    channel,
    ts: posted.ts,
    ...(requesterName ? { requesterName } : {}),
  });
  return "posted";
}

// Re-renders the task's admin message from the expiry record and the Asana context, and shows the
// result of the last answer. Buttons stay only while the accounts still exist.
export async function updateAdminAccountMessage(
  store: SafPocStore,
  taskGid: string,
  input: { context: ExpiryTaskContext | null; status?: string },
  options: { slack?: SlackDmOptions } = {},
): Promise<ChannelResult | null> {
  const ref = await store.get<AdminMessageRef>(adminMessageKey(taskGid));
  if (!ref?.ts) {
    return null;
  }
  const record = await store.get<ExpiryRecord>(expiryKey(taskGid));
  if (!record) {
    return null;
  }
  const emails = input.context?.emailByAccount ?? {};
  const message = adminAccountMessage({
    taskGid,
    customerName: input.context?.customerName,
    requestType: input.context?.requestType,
    requesterName: ref.requesterName,
    accounts: record.accounts.map((entry) => ({
      account: entry.account,
      email: emails[entry.account.toLowerCase()] || undefined,
    })),
    status: [input.status, campaignStatusText(record)].filter(Boolean).join("\n") || undefined,
    active: !record.removedAt,
  });
  return updateChannelMessage({ channel: ref.channel, ts: ref.ts, ...message }, options.slack);
}
