import type { SafPocStore } from "@/lib/saf-poc/storage";

import {
  escapeSlack,
  expiryAnswerMessage,
  expiryPromptMessage,
  otpPromptMessage,
  sendExpiryPromptDm,
  type DmResult,
  type SlackDmOptions,
  type SlackMessage,
} from "@/lib/readonly-account/slack-dm";

// External Test Drive accounts expire after 10 business days; internal employee accounts expire
// after 90 calendar days. The requester is asked to extend (up to 2 self-service extensions;
// further extensions require an allowlisted admin) or deprovision. Unanswered prompts repeat daily
// up to 3 reminders, after which the account is automatically deprovisioned on the next sweep.
export const EXPIRY_PREFIX = "READONLY_EXPIRY#";
export const EXPIRY_BUSINESS_DAYS = 10;
export const INTERNAL_EXPIRY_DAYS = 90;
export const MAX_SELF_SERVICE_EXTENSIONS = 2;
export const MAX_UNANSWERED_EXPIRY_PROMPTS = 3;
export const EXPIRY_PROMPT_INTERVAL_MS = 24 * 60 * 60 * 1000;

export type ExpiryAccountType = "external" | "internal";

// Testing only. When READONLY_EXPIRY_TEST_MINUTES is a positive number, accounts expire that many
// minutes after they are created (or extended) instead of 10 business days / 90 calendar days.
// Remove the variable to return to production lifetimes.
export function expiryTestMinutes(env: NodeJS.ProcessEnv = process.env): number | null {
  const minutes = Number(env.READONLY_EXPIRY_TEST_MINUTES?.trim());
  return Number.isFinite(minutes) && minutes > 0 ? minutes : null;
}

export function nextExpiry(
  from: Date,
  env: NodeJS.ProcessEnv = process.env,
  accountType: ExpiryAccountType = "external",
): Date {
  const testMinutes = expiryTestMinutes(env);
  if (testMinutes !== null) {
    return new Date(from.getTime() + testMinutes * 60 * 1000);
  }
  if (accountType === "internal") {
    return new Date(from.getTime() + INTERNAL_EXPIRY_DAYS * 24 * 60 * 60 * 1000);
  }
  return addBusinessDays(from, EXPIRY_BUSINESS_DAYS);
}

function extensionLabel(
  env: NodeJS.ProcessEnv = process.env,
  accountType: ExpiryAccountType = "external",
): string {
  const testMinutes = expiryTestMinutes(env);
  if (testMinutes !== null) {
    return `${testMinutes} minutes (test mode)`;
  }
  return accountType === "internal" ? `${INTERNAL_EXPIRY_DAYS} days` : `${EXPIRY_BUSINESS_DAYS} business days`;
}

export function canRequesterExtend(record: Pick<ExpiryRecord, "extensionCount">): boolean {
  return (record.extensionCount ?? 0) < MAX_SELF_SERVICE_EXTENSIONS;
}

function maxExtensionsMessage(accountType: ExpiryAccountType = "external"): string {
  const totalWindow =
    accountType === "internal"
      ? `${INTERNAL_EXPIRY_DAYS * (MAX_SELF_SERVICE_EXTENSIONS + 1)} days`
      : `${EXPIRY_BUSINESS_DAYS * (MAX_SELF_SERVICE_EXTENSIONS + 1)} business days`;
  return `This account has reached the maximum of ${MAX_SELF_SERVICE_EXTENSIONS} self-service extensions (${totalWindow}). Ask an admin in #help-test-drive-admin to approve another extension or deprovision it.`;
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
  // Machine Account certification built after the credentials DM. Omitted until the feature is on.
  campaignStatus?: "pending" | "creating" | "reassigning" | "active" | "failed" | "closed";
  campaignId?: string;
  certificationId?: string;
  // Who owned the review before it was reassigned. Tells "still moving" from "someone else took it".
  certificationOwnerId?: string;
  // SailPoint task for the handoff onto this identity. Omitted until a reassignment is submitted.
  reassignTaskId?: string;
  campaignError?: string;
  campaignAttempts?: number;
};

export type ExpiryRecord = {
  taskGid: string;
  slackUserId: string;
  createdAt: string;
  accounts: ExpiryAccount[];
  // External accounts expire after 10 business days; internal accounts expire after 90 calendar days.
  accountType?: ExpiryAccountType;
  // Deprecated legacy field from before 90-day internal expiry; retained only for reading old records.
  neverExpires?: boolean;
  // Number of completed extensions on this request. Self-service caps at MAX_SELF_SERVICE_EXTENSIONS.
  extensionCount?: number;
  promptedAt?: string;
  // Number of unanswered daily reminders sent in the current expiry cycle (auto-deprovisions after 3).
  promptCount?: number;
  removedAt?: string;
  // The requester's, admin's, or system's answer, saved and carried out by the scheduled tick.
  answer?: PendingAnswer;
};

// An answer that has not been carried out yet. The Slack click (or grace-period sweep) only saves
// it, because removing accounts can take longer than Slack allows for a response. Customer emails
// are never stored here; any retry prompt is rebuilt dynamically from the Asana task.
export type PendingAnswer = {
  action: ExpiryAction;
  requestedAt: string;
  // When set, deprovision applies only to this account index rather than the whole task.
  accountIndex?: number;
  // Who answered. "requester" replies in DM; "admin" updates the admin channel; "system" notifies both.
  source?: AnswerSource;
  // The Slack user (or "system:auto-deprovision") who triggered the action, kept for the audit log.
  actorId?: string;
  // Display name of the admin who triggered the action, shown as a non-mentioning code span.
  actorName?: string;
  responseUrl?: string;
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

// "requester" is the rep who got the DM. "admin" is an allowlisted admin. "system" is auto-deprovision.
export type AnswerSource = "requester" | "admin" | "system";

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

// Any new or resent Test Drive account gets a certification intent when the feature is on.
// A resend keeps a campaign that has already started.
function withCampaignIntent(entry: ExpiryAccount): ExpiryAccount {
  if (
    process.env.READONLY_CERT_ENABLED !== "true" ||
    !entry.identityId ||
    entry.removedAt ||
    entry.campaignStatus
  ) {
    return entry;
  }
  return { ...entry, campaignStatus: "pending" };
}

function closeBuildingCampaign(entry: ExpiryAccount): ExpiryAccount {
  if (!entry.campaignStatus || entry.campaignStatus === "active" || entry.campaignStatus === "closed") {
    return entry;
  }
  return { ...entry, campaignStatus: "closed" };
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
    accountType?: ExpiryAccountType;
    neverExpires?: boolean;
    accounts: Array<{ account: string; signInName: string; identityId: string | null; codeIssuedAt?: string }>;
  },
): Promise<void> {
  const key = expiryKey(input.taskGid);
  const accountType: ExpiryAccountType = input.accountType ?? (input.neverExpires ? "internal" : "external");
  const existing = await store.get<ExpiryRecord>(key);
  if (existing && sameAccounts(existing.accounts, input.accounts)) {
    const { neverExpires: _legacy, ...existingRest } = existing;
    void _legacy;
    await store.put<ExpiryRecord>(key, {
      ...existingRest,
      slackUserId: input.slackUserId,
      ...(accountType === "internal" ? { accountType } : {}),
      accounts: existing.accounts.map((entry) => withCampaignIntent(entry)),
    });
    return;
  }
  const expiresAt = nextExpiry(new Date(input.createdAt), process.env, accountType).toISOString();
  await store.put<ExpiryRecord>(key, {
    taskGid: input.taskGid,
    slackUserId: input.slackUserId,
    createdAt: input.createdAt,
    ...(accountType === "internal" ? { accountType } : {}),
    accounts: input.accounts.map((entry) =>
      withCampaignIntent({
        account: entry.account,
        signInName: entry.signInName,
        identityId: entry.identityId,
        expiresAt,
        ...(entry.codeIssuedAt ? { codeIssuedAt: entry.codeIssuedAt } : {}),
      }),
    ),
  });
}

function isDue(record: ExpiryRecord, now: Date): boolean {
  if (record.removedAt || record.answer) {
    return false;
  }
  const due = record.accounts.some((entry) => !entry.removedAt && Date.parse(entry.expiresAt) <= now.getTime());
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
): Promise<{ checked: number; prompted: number; autoDeprovisioned: number; failed: number }> {
  const now = options.now ?? new Date();
  const send = options.sendPrompt ?? sendExpiryPromptDm;
  const documents = await store.list<ExpiryRecord>(EXPIRY_PREFIX);
  let prompted = 0;
  let autoDeprovisioned = 0;
  let failed = 0;
  for (const document of documents) {
    const record = document.value;
    if (!record || !isDue(record, now)) {
      continue;
    }
    const priorPrompts = record.promptCount ?? 0;
    if (priorPrompts >= MAX_UNANSWERED_EXPIRY_PROMPTS) {
      let queued = false;
      await updateExpiryRecord(store, record.taskGid, (latest) => {
        if (latest.removedAt || latest.answer) {
          return latest;
        }
        queued = true;
        return {
          ...latest,
          answer: {
            action: "deprovision",
            requestedAt: now.toISOString(),
            source: "system",
            actorId: "system:auto-deprovision",
            attempts: 0,
          },
        };
      });
      if (queued) {
        autoDeprovisioned += 1;
        console.log(
          JSON.stringify({
            timestamp: now.toISOString(),
            taskGid: record.taskGid,
            kind: "expiry-auto-deprovision-queued",
            promptCount: priorPrompts,
          }),
        );
      }
      continue;
    }
    const nextPromptCount = priorPrompts + 1;
    const context = await loadContext(options.loadTaskContext, record.taskGid);
    const activeAccounts = record.accounts.filter((entry) => !entry.removedAt);
    let result: DmResult;
    try {
      result = await send(
        {
          slackUserId: record.slackUserId,
          taskGid: record.taskGid,
          customerName: context?.customerName,
          accountType: record.accountType,
          canExtend: canRequesterExtend(record),
          reminderNumber: nextPromptCount,
          maxReminders: MAX_UNANSWERED_EXPIRY_PROMPTS,
          accounts: activeAccounts.map((entry) => ({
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
        reminderNumber: nextPromptCount,
        deliveryStatus: result.status,
      }),
    );
    if (result.status === "sent") {
      prompted += 1;
      await updateExpiryRecord(store, record.taskGid, (latest) => ({
        ...latest,
        promptedAt: now.toISOString(),
        promptCount: nextPromptCount,
      }));
    } else {
      failed += 1;
    }
  }
  return { checked: documents.length, prompted, autoDeprovisioned, failed };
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

export type DeprovisionCallOptions = {
  checkOnly?: boolean;
  taskGid?: string;
  extensionCount?: number;
  endReason?: "requester" | "admin" | "system" | "unknown";
};

function quotedList(names: string[]): string {
  return names.map((name) => `\`${name}\``).join(", ");
}

function formatActorTag(actorName?: string): string {
  const clean = (actorName ?? "").replace(/`/g, "").trim();
  return clean ? `\`@${escapeSlack(clean)}\`` : "";
}

// The requester's removal message. The customer name and emails come from the Asana task at answer time,
// never from DynamoDB. An account with no known email is named by its username instead.
function removedMessage(
  removed: string[],
  context: ExpiryTaskContext | null | undefined,
  source: AnswerSource = "requester",
  actorName?: string,
): string {
  const people = removed.map((account) => context?.emailByAccount?.[account.toLowerCase()] ?? account);
  const name = context?.customerName?.trim();
  const forName = name ? ` for ${escapeSlack(name)}` : "";
  if (source === "system") {
    return `Expired SAF Test Drive accounts${forName} were automatically de-provisioned after ${MAX_UNANSWERED_EXPIRY_PROMPTS} unanswered reminders for the following users ${people
      .map(escapeSlack)
      .join(", ")}`;
  }
  const byActor = source === "admin" && formatActorTag(actorName) ? ` by ${formatActorTag(actorName)}` : "";
  return `SAF Test Drive accounts${forName} have been de-provisioned${byActor} for the following users ${people
    .map(escapeSlack)
    .join(", ")}`;
}

// Rebuilds the retry prompt dynamically from Asana context so customer emails are never stored in DynamoDB.
function rebuildRetryPrompt(
  record: ExpiryRecord,
  claimed: PendingAnswer,
  context: ExpiryTaskContext | null,
): SlackMessage {
  const emails = context?.emailByAccount ?? {};
  if (claimed.accountIndex !== undefined) {
    const entry = record.accounts[claimed.accountIndex];
    return otpPromptMessage({
      slackUserId: record.slackUserId,
      taskGid: record.taskGid,
      index: claimed.accountIndex,
      account: entry?.account ?? "",
      email: entry ? emails[entry.account.toLowerCase()] : undefined,
      customerName: context?.customerName,
    });
  }
  const activeAccounts = record.accounts.filter((entry) => !entry.removedAt);
  return expiryPromptMessage({
    slackUserId: record.slackUserId,
    taskGid: record.taskGid,
    customerName: context?.customerName,
    accountType: record.accountType,
    canExtend: canRequesterExtend(record),
    reminderNumber: record.promptCount,
    maxReminders: record.promptCount ? MAX_UNANSWERED_EXPIRY_PROMPTS : undefined,
    accounts: activeAccounts.map((entry) => ({
      account: entry.account,
      email: emails[entry.account.toLowerCase()],
    })),
  });
}

// Applies an answer. Requester answers verify ownership and enforce the self-service extension cap;
// admin answers allow extending past the cap; system answers execute grace-period auto-deprovision.
export async function decideTestDriveExpiry(
  store: SafPocStore,
  input: {
    taskGid: string;
    userId: string;
    action: ExpiryAction;
    accountIndex?: number;
    source?: AnswerSource;
    actorName?: string;
  },
  options: {
    now?: Date;
    // Removes the account and identity from the tenant, or checks existence when checkOnly is true.
    deprovision: (entry: ExpiryAccount, opts?: DeprovisionCallOptions) => Promise<DeprovisionOutcome | void>;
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
  const source: AnswerSource = input.source ?? "requester";
  if (source === "requester" && record.slackUserId !== input.userId) {
    return { ok: false, message: "Only the requester can answer this request." };
  }
  if (record.removedAt) {
    return { ok: true, message: "These Test Drive accounts were already removed." };
  }
  const accountType: ExpiryAccountType = record.accountType ?? "external";
  if (input.action === "extend") {
    if (source === "requester" && !canRequesterExtend(record)) {
      return { ok: false, message: maxExtensionsMessage(accountType) };
    }
    const expiresAt = nextExpiry(now, process.env, accountType).toISOString();
    // Leave promptedAt and promptCount out rather than set them to undefined: DynamoDB rejects undefined.
    const { promptedAt: _prompted, promptCount: _promptCount, ...rest } = record;
    void _prompted;
    void _promptCount;
    const extensionCount = (record.extensionCount ?? 0) + 1;
    await store.put<ExpiryRecord>(key, {
      ...rest,
      extensionCount,
      accounts: record.accounts.map((entry) => ({ ...entry, expiresAt })),
    });
    const byActor = source === "admin" && formatActorTag(input.actorName) ? ` by ${formatActorTag(input.actorName)}` : "";
    return {
      ok: true,
      message: `Extended${byActor} for ${extensionLabel(process.env, accountType)}, until ${expiresAt.slice(0, 10)}. We will ask again when it expires.`,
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
  const pending: string[] = [];
  const alreadyRemoving = new Set(record.answer?.removingAccounts ?? []);
  let alreadyGone = 0;
  for (const entry of targets) {
    if (alreadyRemoved.has(entry.account)) {
      continue;
    }
    try {
      const checkOnly = alreadyRemoving.has(entry.account);
      const outcome = await options.deprovision(entry, {
        checkOnly,
        taskGid: input.taskGid,
        extensionCount: record.extensionCount ?? 0,
        endReason:
          input.source === "admin"
            ? "admin"
            : input.source === "system"
              ? "system"
              : input.source === "requester"
                ? "requester"
                : "unknown",
      });
      if (outcome === "pending") {
        pending.push(entry.account);
        alreadyRemoving.add(entry.account);
      } else if (outcome === "not-found") {
        // SailPoint already shows no account or identity. Close the AgentForge record so Slack
        // stops looking live even though this pass did not send a delete.
        removed.push(entry.account);
        alreadyGone += 1;
      } else {
        removed.push(entry.account);
      }
    } catch (error) {
      const reason = error instanceof Error ? error.message : "SailPoint did not remove the account.";
      const done = removed.length > 0 ? `${removedMessage(removed, options.context, source, input.actorName)}. ` : "";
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
  const removedAt = now.toISOString();
  if (singleIndex !== undefined) {
    const nextAccounts = record.accounts.map((entry, idx) =>
      idx === singleIndex ? closeBuildingCampaign({ ...entry, removedAt }) : entry,
    );
    const allRemoved = nextAccounts.every((entry) => Boolean(entry.removedAt));
    await store.put<ExpiryRecord>(key, {
      ...record,
      accounts: nextAccounts,
      ...(allRemoved ? { removedAt } : {}),
    });
  } else {
    await store.put<ExpiryRecord>(key, {
      ...record,
      removedAt,
      accounts: record.accounts.map((entry) => closeBuildingCampaign(entry)),
    });
  }
  const note =
    alreadyGone > 0 && alreadyGone === removed.length
      ? " They were already gone from SailPoint."
      : alreadyGone > 0
        ? ` (${alreadyGone} were already gone from SailPoint.)`
        : "";
  return {
    ok: true,
    message: `${removedMessage(removed, options.context, source, input.actorName)}${note}`,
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
    actorName?: string;
    responseUrl?: string;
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
  if (source === "requester" && input.action === "extend" && !canRequesterExtend(record)) {
    return { ok: false, message: maxExtensionsMessage(record.accountType ?? "external") };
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
    ...(source !== "requester" ? { source, actorId: input.userId } : {}),
    ...(source !== "requester" && input.actorName?.trim() ? { actorName: input.actorName.trim() } : {}),
    ...(input.responseUrl ? { responseUrl: input.responseUrl } : {}),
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
    deprovision: (entry: ExpiryAccount, opts?: DeprovisionCallOptions) => Promise<DeprovisionOutcome | void>;
    loadTaskContext?: (taskGid: string) => Promise<ExpiryTaskContext | null>;
    reply: AnswerReply;
    // Direct-messages the requester when the system automatically deprovisions an unanswered account.
    notifyRequester?: (slackUserId: string, message: SlackMessage) => Promise<unknown>;
    // Shows an admin or system answer's result on the admin channel message.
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

    let context: ExpiryTaskContext | null | undefined;
    const ensureContext = async () => {
      if (context === undefined) {
        context = await loadContext(options.loadTaskContext, record.taskGid);
      }
      return context;
    };
    if (claimed.action === "deprovision") {
      await ensureContext();
    }
    let result: ExpiryDecisionResult;
    const timedOut =
      claimed.action === "deprovision" &&
      Boolean(claimed.removingStartedAt) &&
      now.getTime() - Date.parse(claimed.removingStartedAt!) >= DEPROVISION_TIMEOUT_MS;
    if (timedOut) {
      // Deletion may have finished while every tick kept returning pending. Confirm once before failing.
      try {
        const settled = await decideTestDriveExpiry(
          store,
          {
            taskGid: record.taskGid,
            userId: record.slackUserId,
            action: claimed.action,
            source: claimed.source ?? "requester",
            ...(claimed.actorName ? { actorName: claimed.actorName } : {}),
            ...(claimed.accountIndex !== undefined ? { accountIndex: claimed.accountIndex } : {}),
          },
          {
            now,
            context,
            // Full pass: if everything is already gone this returns not-found and closes; if only the
            // identity row lingers, removeTestDriveAccount treats a missing TestDrive account as done.
            deprovision: (entry, opts) => options.deprovision(entry, opts),
          },
        );
        result =
          settled.ok && !settled.pending
            ? settled
            : {
                ok: false,
                message: "SailPoint took too long to finish removing the account. Try the button again.",
              };
      } catch {
        result = {
          ok: false,
          message: "SailPoint took too long to finish removing the account. Try the button again.",
        };
      }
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
            source: claimed.source ?? "requester",
            ...(claimed.actorName ? { actorName: claimed.actorName } : {}),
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

    if (claimed.source === "admin" || claimed.source === "system") {
      if (claimed.source === "system" && result.ok) {
        try {
          await options.notifyRequester?.(
            record.slackUserId,
            expiryAnswerMessage({
              slackUserId: record.slackUserId,
              accounts: record.accounts.map((entry) => entry.account),
              message: result.message,
            }),
          );
        } catch (error) {
          console.error(
            JSON.stringify({
              timestamp: now.toISOString(),
              kind: "expiry-system-notify",
              taskGid: record.taskGid,
              error: error instanceof Error ? error.message : "unknown_error",
            }),
          );
        }
      }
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
      // Rebuild the retry prompt dynamically from Asana context so customer emails never touch DynamoDB.
      const retryContext = await ensureContext();
      const restored = rebuildRetryPrompt(rest, claimed, retryContext);
      await options.reply(claimed.responseUrl, restored, true);
      await options.reply(claimed.responseUrl, { text: result.message }, false);
      failed += 1;
    }
  }
  return { checked, finished, failed, pending };
}
