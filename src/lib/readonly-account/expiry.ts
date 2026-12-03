import { SailPointApiError } from "@/lib/saf-poc/sailpoint";
import type { SafPocStore } from "@/lib/saf-poc/storage";

import { sendExpiryPromptDm, type DmResult, type SlackDmOptions } from "@/lib/readonly-account/slack-dm";

// Test Drive accounts expire 10 business days after they are created. The requester is asked
// to extend (another 10 business days) or deprovision. Nothing is removed without an answer.
export const EXPIRY_PREFIX = "READONLY_EXPIRY#";
export const EXPIRY_BUSINESS_DAYS = 10;
export const EXPIRY_PROMPT_INTERVAL_MS = 24 * 60 * 60 * 1000;

// Testing only. When READONLY_EXPIRY_TEST_MINUTES is a positive number, accounts expire that many
// minutes after they are created (or extended) instead of after 10 business days. Remove the
// variable to go back to 10 business days.
export function expiryTestMinutes(env: NodeJS.ProcessEnv = process.env): number | null {
  const minutes = Number(env.READONLY_EXPIRY_TEST_MINUTES?.trim());
  return Number.isFinite(minutes) && minutes > 0 ? minutes : null;
}

export function nextExpiry(from: Date, env: NodeJS.ProcessEnv = process.env): Date {
  const testMinutes = expiryTestMinutes(env);
  if (testMinutes !== null) {
    return new Date(from.getTime() + testMinutes * 60 * 1000);
  }
  return addBusinessDays(from, EXPIRY_BUSINESS_DAYS);
}

function extensionLabel(env: NodeJS.ProcessEnv = process.env): string {
  const testMinutes = expiryTestMinutes(env);
  return testMinutes !== null ? `${testMinutes} minutes (test mode)` : `${EXPIRY_BUSINESS_DAYS} business days`;
}

export type ExpiryAccount = {
  account: string;
  signInName: string;
  identityId: string | null;
  expiresAt: string;
};

export type ExpiryRecord = {
  taskGid: string;
  slackUserId: string;
  createdAt: string;
  accounts: ExpiryAccount[];
  promptedAt?: string;
  removedAt?: string;
};

export type ExpiryAction = "extend" | "deprovision";

type RequestClient = {
  request(method: string, path: string, body?: unknown): Promise<unknown>;
};

export function expiryKey(taskGid: string): string {
  return `${EXPIRY_PREFIX}${taskGid}`;
}

// Adds whole business days (Monday to Friday). Public holidays are not skipped.
export function addBusinessDays(from: Date, days: number): Date {
  const date = new Date(from.getTime());
  let remaining = days;
  while (remaining > 0) {
    date.setUTCDate(date.getUTCDate() + 1);
    const day = date.getUTCDay();
    if (day !== 0 && day !== 6) {
      remaining -= 1;
    }
  }
  return date;
}

function sameAccounts(
  stored: ExpiryAccount[],
  incoming: Array<{ account: string }>,
): boolean {
  const left = stored.map((entry) => entry.account.toLowerCase()).sort().join(",");
  const right = incoming.map((entry) => entry.account.toLowerCase()).sort().join(",");
  return left === right;
}

// Saves the accounts for a task when its credentials are issued. When the same accounts are
// recorded again (a resend), the record keeps its dates so the 10-business-day clock does not
// restart. A different set of accounts (a declined task that was requested again) replaces it.
export async function recordTestDriveAccounts(
  store: SafPocStore,
  input: {
    taskGid: string;
    slackUserId: string;
    createdAt: string;
    accounts: Array<{ account: string; signInName: string; identityId: string | null }>;
  },
): Promise<void> {
  const key = expiryKey(input.taskGid);
  const existing = await store.get<ExpiryRecord>(key);
  if (existing && sameAccounts(existing.accounts, input.accounts)) {
    await store.put<ExpiryRecord>(key, { ...existing, slackUserId: input.slackUserId });
    return;
  }
  const expiresAt = nextExpiry(new Date(input.createdAt)).toISOString();
  await store.put<ExpiryRecord>(key, {
    taskGid: input.taskGid,
    slackUserId: input.slackUserId,
    createdAt: input.createdAt,
    accounts: input.accounts.map((entry) => ({ ...entry, expiresAt })),
  });
}

function isDue(record: ExpiryRecord, now: Date): boolean {
  if (record.removedAt) {
    return false;
  }
  const due = record.accounts.some((entry) => Date.parse(entry.expiresAt) <= now.getTime());
  if (!due) {
    return false;
  }
  if (!record.promptedAt) {
    return true;
  }
  return now.getTime() - Date.parse(record.promptedAt) >= EXPIRY_PROMPT_INTERVAL_MS;
}

// Runs once a day from the scheduler. Sends the prompt for each due task, then again every
// day until the requester answers. A failed DM is retried on the next run.
export async function sweepTestDriveExpiries(
  store: SafPocStore,
  options: { now?: Date; slack?: SlackDmOptions; sendPrompt?: typeof sendExpiryPromptDm } = {},
): Promise<{ checked: number; prompted: number; failed: number }> {
  const now = options.now ?? new Date();
  const send = options.sendPrompt ?? sendExpiryPromptDm;
  const documents = await store.list<ExpiryRecord>(EXPIRY_PREFIX);
  let prompted = 0;
  let failed = 0;
  for (const document of documents) {
    const record = document.value;
    if (!record || !isDue(record, now)) {
      continue;
    }
    let result: DmResult;
    try {
      result = await send(
        {
          slackUserId: record.slackUserId,
          taskGid: record.taskGid,
          accounts: record.accounts.map((entry) => entry.account),
        },
        options.slack,
      );
    } catch {
      failed += 1;
      continue;
    }
    console.log(
      JSON.stringify({
        timestamp: now.toISOString(),
        taskGid: record.taskGid,
        kind: "expiry-prompt",
        deliveryStatus: result.status,
      }),
    );
    if (result.status === "sent") {
      prompted += 1;
      await store.put<ExpiryRecord>(expiryKey(record.taskGid), { ...record, promptedAt: now.toISOString() });
    } else {
      failed += 1;
    }
  }
  return { checked: documents.length, prompted, failed };
}

// Removes an identity from the tenant. A 404 means it is already gone, which counts as done.
export async function deprovisionTestDriveIdentity(client: RequestClient, identityId: string): Promise<void> {
  try {
    await client.request("DELETE", `/v3/identities/${encodeURIComponent(identityId)}`);
  } catch (error) {
    if (error instanceof SailPointApiError && error.status === 404) {
      return;
    }
    throw error;
  }
}

export function parseExpiryAction(value: string): { action: ExpiryAction; taskGid: string } | null {
  const match = /^(extend|deprovision):([0-9]{5,20})$/.exec(value.trim());
  if (!match) {
    return null;
  }
  return { action: match[1] as ExpiryAction, taskGid: match[2] };
}

export type ExpiryDecisionResult = { ok: boolean; message: string };

// Applies the requester's answer. Only the Slack user the record was sent to may answer.
export async function decideTestDriveExpiry(
  store: SafPocStore,
  input: { taskGid: string; userId: string; action: ExpiryAction },
  options: {
    now?: Date;
    deprovision: (identityId: string) => Promise<void>;
  },
): Promise<ExpiryDecisionResult> {
  const now = options.now ?? new Date();
  const key = expiryKey(input.taskGid);
  const record = await store.get<ExpiryRecord>(key);
  if (!record) {
    return { ok: false, message: "This Test Drive request was not found." };
  }
  if (record.slackUserId !== input.userId) {
    return { ok: false, message: "Only the requester can answer this request." };
  }
  if (record.removedAt) {
    return { ok: true, message: "These Test Drive accounts were already removed." };
  }
  if (input.action === "extend") {
    const expiresAt = nextExpiry(now).toISOString();
    // Leave promptedAt out rather than set it to undefined: DynamoDB rejects undefined values.
    const { promptedAt: _prompted, ...rest } = record;
    void _prompted;
    await store.put<ExpiryRecord>(key, {
      ...rest,
      accounts: record.accounts.map((entry) => ({ ...entry, expiresAt })),
    });
    return {
      ok: true,
      message: `Extended for ${extensionLabel()}, until ${expiresAt.slice(0, 10)}. We will ask again when it expires.`,
    };
  }
  // An account without its identity cannot be removed here. Say so, rather than mark it removed.
  const unlinked = record.accounts.find((entry) => !entry.identityId);
  if (unlinked) {
    return {
      ok: false,
      message: `Could not find the SailPoint identity for ${unlinked.account}. Ask an SE to remove it.`,
    };
  }
  for (const entry of record.accounts) {
    try {
      await options.deprovision(entry.identityId as string);
    } catch (error) {
      const reason = error instanceof Error ? error.message : "SailPoint did not remove the account.";
      return { ok: false, message: `Could not remove ${entry.account}. ${reason} Try again.` };
    }
  }
  await store.put<ExpiryRecord>(key, { ...record, removedAt: now.toISOString() });
  const names = record.accounts.map((entry) => `\`${entry.account}\``).join(", ");
  return { ok: true, message: `Removed ${names}. The account${record.accounts.length > 1 ? "s" : ""} will not sign in again.` };
}
