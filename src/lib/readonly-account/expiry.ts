import type { SafPocStore } from "@/lib/saf-poc/storage";

import {
  escapeSlack,
  expiryAnswerMessage,
  sendExpiryPromptDm,
  type DmResult,
  type SlackDmOptions,
} from "@/lib/readonly-account/slack-dm";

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
  // When the current one-time code was issued. Used by the OTP follow-up sweep.
  codeIssuedAt?: string;
  // Set once the follow-up Reset OTP DM has been sent for the current code cycle.
  otpPromptedAt?: string;
  // Set once SailPoint confirms the customer has set a password or logged in.
  activatedAt?: string;
  // Set if this individual account was deprovisioned from a follow-up DM.
  removedAt?: string;
  // A Reset OTP click waiting for the scheduled tick to issue the code. The click only records the
  // request; the tick does the SailPoint work. resetStartedAt claims the request while it runs.
  resetRequestedAt?: string;
  resetStartedAt?: string;
  resetResponseUrl?: string;
};

export type ExpiryRecord = {
  taskGid: string;
  slackUserId: string;
  createdAt: string;
  accounts: ExpiryAccount[];
  // Internal employee credentials do not expire on the 10-business-day schedule.
  neverExpires?: boolean;
  promptedAt?: string;
  removedAt?: string;
  // The requester's answer, saved by the button click and carried out by the scheduled tick.
  answer?: PendingAnswer;
};

// A requester's answer that has not been carried out yet. The Slack click only saves it, because
// removing accounts can take longer than Slack allows for a response.
export type PendingAnswer = {
  action: ExpiryAction;
  requestedAt: string;
  // When set, deprovision applies only to this account index rather than the whole task.
  accountIndex?: number;
  // Who answered. A requester answer replies in the DM; an admin answer updates the admin channel message.
  source?: AnswerSource;
  // The Slack user who clicked, kept for the audit log.
  actorId?: string;
  responseUrl?: string;
  prompt?: { text: string; blocks: unknown[] };
  startedAt?: string;
  attempts: number;
  // Accounts whose DELETE has already been sent; later ticks check existence only.
  removingAccounts?: string[];
  // Accounts already confirmed gone on an earlier tick. Later ticks skip them, so a re-check cannot
  // report them as "not found" and drop them from the result.
  removedAccounts?: string[];
  // Set the first time SailPoint leaves a removal pending; used for the 10-minute timeout.
  removingStartedAt?: string;
};

export type ExpiryAction = "extend" | "deprovision";

// "requester" is the Sales rep who got the DM. "admin" is an allowlisted admin in the admin channel.
export type AnswerSource = "requester" | "admin";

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
    neverExpires?: boolean;
    accounts: Array<{ account: string; signInName: string; identityId: string | null; codeIssuedAt?: string }>;
  },
): Promise<void> {
  const key = expiryKey(input.taskGid);
  const existing = await store.get<ExpiryRecord>(key);
  if (existing && sameAccounts(existing.accounts, input.accounts)) {
    await store.put<ExpiryRecord>(key, {
      ...existing,
      slackUserId: input.slackUserId,
      ...(input.neverExpires ? { neverExpires: true } : {}),
    });
    return;
  }
  const expiresAt = nextExpiry(new Date(input.createdAt)).toISOString();
  await store.put<ExpiryRecord>(key, {
    taskGid: input.taskGid,
    slackUserId: input.slackUserId,
    createdAt: input.createdAt,
    ...(input.neverExpires ? { neverExpires: true } : {}),
    accounts: input.accounts.map((entry) => ({
      account: entry.account,
      signInName: entry.signInName,
      identityId: entry.identityId,
      expiresAt,
      ...(entry.codeIssuedAt ? { codeIssuedAt: entry.codeIssuedAt } : {}),
    })),
  });
}

function isDue(record: ExpiryRecord, now: Date): boolean {
  if (record.removedAt || record.neverExpires) {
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
// What the Asana task says about the request. Read at prompt time, never stored in DynamoDB.
export type ExpiryTaskContext = {
  customerName?: string;
  requestType?: "internal" | "customer" | "partner" | null;
  // Keyed by the lowercase sandbox account name.
  emailByAccount?: Record<string, string>;
};

// A failed lookup is logged and the prompt still goes out with the account names only, so an
// Asana outage never blocks the expiry prompt.
async function loadContext(
  load: ((taskGid: string) => Promise<ExpiryTaskContext | null>) | undefined,
  taskGid: string,
): Promise<ExpiryTaskContext | null> {
  if (!load) {
    return null;
  }
  try {
    return await load(taskGid);
  } catch (error) {
    console.warn(
      JSON.stringify({
        kind: "expiry-context",
        taskGid,
        error: error instanceof Error ? error.message : "unknown_error",
      }),
    );
    return null;
  }
}

// Applies one change to the latest saved record. The sweeps and the answers run at the same time, so a
// record read at the start of a run can be stale by the time it is written. Reading it again here keeps
// fields another writer saved (for example promptedAt or an answer) from being dropped.
export async function updateExpiryRecord(
  store: SafPocStore,
  taskGid: string,
  change: (latest: ExpiryRecord) => ExpiryRecord,
): Promise<boolean> {
  const key = expiryKey(taskGid);
  const latest = await store.get<ExpiryRecord>(key);
  if (!latest) {
    return false;
  }
  await store.put<ExpiryRecord>(key, change(latest));
  return true;
}

export async function sweepTestDriveExpiries(
  store: SafPocStore,
  options: {
    now?: Date;
    slack?: SlackDmOptions;
    sendPrompt?: typeof sendExpiryPromptDm;
    loadTaskContext?: (taskGid: string) => Promise<ExpiryTaskContext | null>;
  } = {},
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
    const context = await loadContext(options.loadTaskContext, record.taskGid);
    let result: DmResult;
    try {
      result = await send(
        {
          slackUserId: record.slackUserId,
          taskGid: record.taskGid,
          customerName: context?.customerName,
          accounts: record.accounts.map((entry) => ({
            account: entry.account,
            email: context?.emailByAccount?.[entry.account.toLowerCase()],
          })),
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
      await updateExpiryRecord(store, record.taskGid, (latest) => ({ ...latest, promptedAt: now.toISOString() }));
    } else {
      failed += 1;
    }
  }
  return { checked: documents.length, prompted, failed };
}

export function parseExpiryAction(value: string): { action: ExpiryAction; taskGid: string } | null {
  const match = /^(extend|deprovision):([0-9]{5,20})$/.exec(value.trim());
  if (!match) {
    return null;
  }
  return { action: match[1] as ExpiryAction, taskGid: match[2] };
}

export type ExpiryDecisionResult = { ok: boolean; message: string; pending?: boolean };

// What the removal found. "not-found" means SailPoint had neither the account nor the identity.
// "pending" means SailPoint accepted the delete and a later tick should re-check existence.
export type DeprovisionOutcome = "removed" | "not-found" | "pending";

function quotedList(names: string[]): string {
  return names.map((name) => `\`${name}\``).join(", ");
}

// The requester's removal message. The customer name and emails come from the Asana task at answer time,
// never from DynamoDB. An account with no known email is named by its username instead.
function removedMessage(removed: string[], context: ExpiryTaskContext | null | undefined): string {
  const people = removed.map((account) => context?.emailByAccount?.[account.toLowerCase()] ?? account);
  const name = context?.customerName?.trim();
  const forName = name ? ` for ${escapeSlack(name)}` : "";
  return `SAF Test Drive accounts${forName} have been de-provisioned for the following users ${people
    .map(escapeSlack)
    .join(", ")}`;
}

// Applies the requester's answer. Only the Slack user the record was sent to may answer.
export async function decideTestDriveExpiry(
  store: SafPocStore,
  input: { taskGid: string; userId: string; action: ExpiryAction; accountIndex?: number },
  options: {
    now?: Date;
    // Removes the account and identity from the tenant, or checks existence when checkOnly is true.
    deprovision: (entry: ExpiryAccount, opts?: { checkOnly?: boolean }) => Promise<DeprovisionOutcome | void>;
    // What the task says about the request. Only used for the removal message.
    context?: ExpiryTaskContext | null;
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
  const singleIndex = input.accountIndex;
  const targets =
    singleIndex !== undefined
      ? record.accounts[singleIndex]
        ? [record.accounts[singleIndex]!]
        : []
      : record.accounts.filter((entry) => !entry.removedAt);
  if (singleIndex !== undefined) {
    if (targets.length === 0) {
      return { ok: false, message: "This account was not found on the request." };
    }
    if (targets[0]!.removedAt) {
      return { ok: true, message: "This Test Drive account was already removed." };
    }
  }
  // With neither an identity id nor a sign-in name there is nothing to find. Say so, rather than
  // mark it removed.
  const unlinked = targets.find((entry) => !entry.identityId && !entry.signInName && !entry.account);
  if (unlinked) {
    return { ok: false, message: "Could not find these accounts in SailPoint. Ask an SE to remove them." };
  }
  // Accounts confirmed gone on an earlier tick count as removed and are not looked up again.
  const removed: string[] = [...(record.answer?.removedAccounts ?? [])];
  const alreadyRemoved = new Set(removed);
  const missing: string[] = [];
  const pending: string[] = [];
  const alreadyRemoving = new Set(record.answer?.removingAccounts ?? []);
  for (const entry of targets) {
    if (alreadyRemoved.has(entry.account)) {
      continue;
    }
    try {
      const checkOnly = alreadyRemoving.has(entry.account);
      const outcome = await options.deprovision(entry, { checkOnly });
      if (outcome === "pending") {
        pending.push(entry.account);
        alreadyRemoving.add(entry.account);
      } else {
        (outcome === "not-found" ? missing : removed).push(entry.account);
      }
    } catch (error) {
      const reason = error instanceof Error ? error.message : "SailPoint did not remove the account.";
      const done = removed.length > 0 ? `${removedMessage(removed, options.context)}. ` : "";
      return { ok: false, message: `${done}Could not remove ${entry.account}. ${reason} Try again.` };
    }
  }
  if (pending.length > 0) {
    if (record.answer) {
      await store.put<ExpiryRecord>(key, {
        ...record,
        answer: { ...record.answer, removingAccounts: [...alreadyRemoving], removedAccounts: removed },
      });
    }
    return { ok: false, pending: true, message: `Still removing ${quotedList(pending)} from SailPoint.` };
  }
  if (removed.length === 0) {
    // Nothing matched in SailPoint. Say so, rather than tell the requester an account was removed.
    return {
      ok: false,
      message: `Could not find ${quotedList(missing)} in SailPoint, so nothing was removed. It may already be gone, or the request may name the wrong account. Ask an SE to check.`,
    };
  }
  const removedAt = now.toISOString();
  if (singleIndex !== undefined) {
    const nextAccounts = record.accounts.map((entry, idx) =>
      idx === singleIndex ? { ...entry, removedAt } : entry,
    );
    const allRemoved = nextAccounts.every((entry) => Boolean(entry.removedAt));
    await store.put<ExpiryRecord>(key, {
      ...record,
      accounts: nextAccounts,
      ...(allRemoved ? { removedAt } : {}),
    });
  } else {
    await store.put<ExpiryRecord>(key, { ...record, removedAt });
  }
  const note = missing.length > 0 ? `. Could not find ${quotedList(missing)} in SailPoint.` : "";
  return {
    ok: true,
    message: `${removedMessage(removed, options.context)}${note}`,
  };
}

// A claimed answer that has not finished after this long is treated as abandoned and tried again.
const ANSWER_CLAIM_MS = 5 * 60 * 1000;
const ANSWER_MAX_ATTEMPTS = 3;
const DEPROVISION_TIMEOUT_MS = 10 * 60 * 1000;
const MAX_DEPROVISIONS_PER_TICK = 3;

export type AnswerReply = (
  responseUrl: string | undefined,
  message: { text: string; blocks?: unknown[] },
  replace: boolean,
) => Promise<void>;

// Saves the requester's answer for the scheduled tick to carry out. Only the requester can answer.
// The caller checks the source first: the requester path compares the clicker with the record's
// requester, and the admin path only runs after the clicker is on the admin allowlist.
export async function requestTestDriveAnswer(
  store: SafPocStore,
  input: {
    taskGid: string;
    // The Slack user who clicked. For a requester answer this must be the record's requester.
    userId: string;
    action: ExpiryAction;
    accountIndex?: number;
    source?: AnswerSource;
    responseUrl?: string;
    prompt?: PendingAnswer["prompt"];
  },
  now: Date = new Date(),
): Promise<ExpiryDecisionResult> {
  const key = expiryKey(input.taskGid);
  const record = await store.get<ExpiryRecord>(key);
  if (!record) {
    return { ok: false, message: "This Test Drive request was not found." };
  }
  const source: AnswerSource = input.source ?? "requester";
  if (source === "requester" && record.slackUserId !== input.userId) {
    return { ok: false, message: "Only the requester can answer this request." };
  }
  if (record.removedAt) {
    return { ok: false, message: "These Test Drive accounts were already removed." };
  }
  if (input.accountIndex !== undefined) {
    const target = record.accounts[input.accountIndex];
    if (!target) {
      return { ok: false, message: "This account was not found on the request." };
    }
    if (target.removedAt) {
      return { ok: false, message: "This Test Drive account was already removed." };
    }
  }
  if (record.answer) {
    return { ok: false, message: "Already working on this request." };
  }
  const answer: PendingAnswer = {
    action: input.action,
    requestedAt: now.toISOString(),
    attempts: 0,
    // DynamoDB rejects undefined, so optional fields are left out rather than set to undefined.
    ...(input.accountIndex !== undefined ? { accountIndex: input.accountIndex } : {}),
    ...(source === "admin" ? { source, actorId: input.userId } : {}),
    ...(input.responseUrl ? { responseUrl: input.responseUrl } : {}),
    ...(input.prompt ? { prompt: input.prompt } : {}),
  };
  await store.put<ExpiryRecord>(key, { ...record, answer });
  return {
    ok: true,
    message: input.action === "deprovision" ? "Deprovision request received." : "Working on it…",
  };
}

// Carries out saved answers. Runs from the scheduled tick, which can run on any instance, so each
// answer is claimed first and a claim that is still fresh is left for the run that holds it.
export async function finishTestDriveAnswers(
  store: SafPocStore,
  options: {
    now?: Date;
    deprovision: (entry: ExpiryAccount, opts?: { checkOnly?: boolean }) => Promise<DeprovisionOutcome | void>;
    loadTaskContext?: (taskGid: string) => Promise<ExpiryTaskContext | null>;
    reply: AnswerReply;
    // Shows an admin answer's result on the admin channel message. Admin answers never use the
    // response_url, because replacing that message would remove the admin details.
    adminReply?: (taskGid: string, result: ExpiryDecisionResult) => Promise<void>;
    maxPerTick?: number;
  },
): Promise<{ checked: number; finished: number; failed: number; pending: number }> {
  const now = options.now ?? new Date();
  const maxPerTick = options.maxPerTick ?? MAX_DEPROVISIONS_PER_TICK;
  const documents = await store.list<ExpiryRecord>(EXPIRY_PREFIX);
  let checked = 0;
  let finished = 0;
  let failed = 0;
  let pending = 0;
  for (const document of documents) {
    if (checked >= maxPerTick) {
      break;
    }
    const record = document.value;
    const answer = record?.answer;
    if (!record || !answer) {
      continue;
    }
    if (answer.startedAt && now.getTime() - Date.parse(answer.startedAt) < ANSWER_CLAIM_MS) {
      continue;
    }
    checked += 1;
    const key = expiryKey(record.taskGid);
    const claimed: PendingAnswer = {
      ...answer,
      startedAt: now.toISOString(),
      attempts: answer.attempts + 1,
    };
    await store.put<ExpiryRecord>(key, { ...record, answer: claimed });

    const context =
      claimed.action === "deprovision" ? await loadContext(options.loadTaskContext, record.taskGid) : null;
    let result: ExpiryDecisionResult;
    const timedOut =
      claimed.action === "deprovision" &&
      Boolean(claimed.removingStartedAt) &&
      now.getTime() - Date.parse(claimed.removingStartedAt!) >= DEPROVISION_TIMEOUT_MS;
    if (timedOut) {
      result = {
        ok: false,
        message: "SailPoint took too long to finish removing the account. Try the button again.",
      };
    } else if (claimed.attempts > ANSWER_MAX_ATTEMPTS) {
      result = { ok: false, message: "Could not finish. Try the button again." };
    } else {
      try {
        result = await decideTestDriveExpiry(
          store,
          {
            taskGid: record.taskGid,
            userId: record.slackUserId,
            action: claimed.action,
            ...(claimed.accountIndex !== undefined ? { accountIndex: claimed.accountIndex } : {}),
          },
          { now, deprovision: options.deprovision, context },
        );
      } catch (error) {
        console.error(
          JSON.stringify({
            timestamp: now.toISOString(),
            kind: "expiry-answer",
            taskGid: record.taskGid,
            error: error instanceof Error ? error.message : "unknown_error",
          }),
        );
        result = { ok: false, message: "Something went wrong. Try the button again." };
      }
    }

    if (result.pending) {
      // Leave the answer in place for a later tick, with its claim cleared and attempts unchanged.
      const latest = (await store.get<ExpiryRecord>(key)) ?? record;
      const latestAnswer = latest.answer ?? claimed;
      const { startedAt: _started, ...unclaimed } = latestAnswer;
      void _started;
      await store.put<ExpiryRecord>(key, {
        ...latest,
        answer: {
          ...unclaimed,
          attempts: answer.attempts,
          removingStartedAt: unclaimed.removingStartedAt ?? now.toISOString(),
        },
      });
      pending += 1;
      continue;
    }

    // Clear the answer whatever happened, so the record is not picked up again.
    const latest = (await store.get<ExpiryRecord>(key)) ?? record;
    const { answer: _answer, ...rest } = latest;
    void _answer;
    await store.put<ExpiryRecord>(key, rest);

    console.log(
      JSON.stringify({
        timestamp: now.toISOString(),
        kind: "expiry-answer-done",
        taskGid: record.taskGid,
        action: claimed.action,
        source: claimed.source ?? "requester",
        actorId: claimed.actorId ?? record.slackUserId,
        ok: result.ok,
      }),
    );

    if (claimed.source === "admin") {
      try {
        await options.adminReply?.(record.taskGid, result);
      } catch (error) {
        console.error(
          JSON.stringify({
            timestamp: now.toISOString(),
            kind: "expiry-admin-reply",
            taskGid: record.taskGid,
            error: error instanceof Error ? error.message : "unknown_error",
          }),
        );
      }
      if (result.ok) {
        finished += 1;
      } else {
        failed += 1;
      }
      continue;
    }

    if (result.ok) {
      await options.reply(
        claimed.responseUrl,
        expiryAnswerMessage({
          slackUserId: record.slackUserId,
          accounts: record.accounts.map((entry) => entry.account),
          message: result.message,
        }),
        true,
      );
      finished += 1;
    } else {
      // A failed answer puts the prompt back, with its buttons, so the requester can retry.
      if (claimed.prompt) {
        await options.reply(claimed.responseUrl, claimed.prompt, true);
      }
      await options.reply(claimed.responseUrl, { text: result.message }, false);
      failed += 1;
    }
  }
  return { checked, finished, failed, pending };
}
