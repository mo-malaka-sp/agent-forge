import type { SafPocStore } from "@/lib/saf-poc/storage";

import {
  EXPIRY_PREFIX,
  expiryKey,
  updateExpiryRecord,
  type ExpiryAccount,
  type ExpiryRecord,
  type ExpiryTaskContext,
} from "@/lib/readonly-account/expiry";
import {
  otpPromptMessage,
  sendOtpPromptDm,
  type DmResult,
  type OtpPromptInput,
  type SlackDmOptions,
  type SlackMessage,
} from "@/lib/readonly-account/slack-dm";
import { DIGIT_TOKEN_DURATION_MINUTES } from "@/lib/readonly-account/tenant";

// Reset OTP issues a new one-time code only when the current one has expired and the customer has
// not set a password yet. Each press that issues a code counts toward a cap per task, so the button
// cannot be used to flood the tenant with code requests.
export const RESET_OTP_PREFIX = "READONLY_OTP_REFRESH#";
export const RESET_OTP_LIMIT = 5;
export const RESET_OTP_WINDOW_MS = 60 * 60 * 1000;
export const OTP_CHECK_DEFAULT_MINUTES = 72 * 60;
const MAX_OTP_CHECKS_PER_SWEEP = 20;

// Configurable delay before checking whether a customer has logged in and offering Reset OTP.
// Defaults to 72 hours. Set READONLY_OTP_CHECK_MINUTES to a positive number for testing.
export function otpCheckDelayMs(env: NodeJS.ProcessEnv = process.env): number {
  const override = Number(env.READONLY_OTP_CHECK_MINUTES?.trim());
  const minutes = Number.isFinite(override) && override > 0 ? override : OTP_CHECK_DEFAULT_MINUTES;
  return minutes * 60 * 1000;
}

type RefreshWindow = { windowStart: string; count: number };

export type ResetOtpInput = { taskGid: string; index: number; userId: string };

// What the job and SailPoint say about one account. codeIssuedAt is when its current code was made.
// passwordSetAt is set once the customer has set a password (SailPoint lastPasswordChangeDate).
export type ResetOtpState = { codeIssuedAt: string | null; passwordSetAt: string | null };
export type ResetOtpInspect = (input: { taskGid: string; index: number }) => Promise<ResetOtpState>;

// The message that replaces the DM. It holds the new code, so it is never stored or logged.
export type ResetOtpRefresh = (input: { taskGid: string; index: number }) => Promise<{ message: SlackMessage }>;

export type ResetOtpResult = { ok: true; message: SlackMessage } | { ok: false; message: string };

export function resetOtpKey(taskGid: string): string {
  return `${RESET_OTP_PREFIX}${taskGid}`;
}

// The time the current code stops working. In test mode (READONLY_OTP_CHECK_MINUTES shorter than the code),
// uses the shorter test delay so clicking Reset OTP on a test follow-up DM is not blocked.
export function codeValidUntil(codeIssuedAt: string, env: NodeJS.ProcessEnv = process.env): number {
  const durationMs = Math.min(DIGIT_TOKEN_DURATION_MINUTES * 60 * 1000, otpCheckDelayMs(env));
  return Date.parse(codeIssuedAt) + durationMs;
}

function utcTime(epochMs: number): string {
  return `${new Date(epochMs).toISOString().slice(11, 16)} UTC`;
}

export async function refreshResetOtp(
  store: SafPocStore,
  input: ResetOtpInput,
  options: { now?: Date; env?: NodeJS.ProcessEnv; inspect: ResetOtpInspect; refresh: ResetOtpRefresh },
): Promise<ResetOtpResult> {
  const now = options.now ?? new Date();
  const record = await store.get<ExpiryRecord>(expiryKey(input.taskGid));
  if (!record) {
    return { ok: false, message: "This Test Drive request was not found." };
  }
  if (record.slackUserId !== input.userId) {
    return { ok: false, message: "Only the requester can reset this code." };
  }
  if (record.removedAt) {
    return { ok: false, message: "These Test Drive accounts were already removed." };
  }
  const targetAccount = record.accounts[input.index];
  if (!targetAccount) {
    return { ok: false, message: "This account was not found on the request." };
  }
  if (targetAccount.removedAt) {
    return { ok: false, message: "This Test Drive account was already removed." };
  }
  if (!targetAccount.otpPromptedAt) {
    return { ok: false, message: "Reset OTP was already used for this follow-up." };
  }

  let state: ResetOtpState;
  try {
    state = await options.inspect({ taskGid: input.taskGid, index: input.index });
  } catch (error) {
    console.error(
      JSON.stringify({
        timestamp: now.toISOString(),
        kind: "reset-otp-check",
        taskGid: input.taskGid,
        error: error instanceof Error ? error.message : "unknown_error",
      }),
    );
    return { ok: false, message: "Could not check this account with SailPoint. Try again in a few minutes." };
  }
  if (state.passwordSetAt) {
    return { ok: false, message: "This customer has already set a password, so a new code is not needed." };
  }
  if (state.codeIssuedAt && now.getTime() < codeValidUntil(state.codeIssuedAt, options.env)) {
    return {
      ok: false,
      message: `The current code is still valid until ${utcTime(codeValidUntil(state.codeIssuedAt, options.env))}. Reset OTP works after it expires.`,
    };
  }

  const key = resetOtpKey(input.taskGid);
  const current = await store.get<RefreshWindow>(key);
  const inWindow =
    current !== null && now.getTime() - Date.parse(current.windowStart) < RESET_OTP_WINDOW_MS;
  const count = inWindow ? current.count : 0;
  if (count >= RESET_OTP_LIMIT) {
    return { ok: false, message: "This code was reset too many times this hour. Try again later." };
  }
  await store.put<RefreshWindow>(key, {
    windowStart: inWindow ? current.windowStart : now.toISOString(),
    count: count + 1,
  });

  try {
    const { message } = await options.refresh({ taskGid: input.taskGid, index: input.index });
    // Re-arm the follow-up check for the new code cycle: record the new issue time and clear otpPromptedAt.
    await updateAccount(store, input.taskGid, input.index, (entry) => {
      const { otpPromptedAt: _cleared, ...rest } = entry;
      void _cleared;
      return { ...rest, codeIssuedAt: now.toISOString() };
    });
    return { ok: true, message };
  } catch (error) {
    console.error(
      JSON.stringify({
        timestamp: now.toISOString(),
        kind: "reset-otp",
        taskGid: input.taskGid,
        error: error instanceof Error ? error.message : "unknown_error",
      }),
    );
    return { ok: false, message: "SailPoint did not issue a new code. Try again in a few minutes." };
  }
}

export type OtpSweepSummary = {
  checked: number;
  activated: number;
  prompted: number;
  failed: number;
};

// Writes one account's change onto the latest saved record. See updateExpiryRecord.
async function updateAccount(
  store: SafPocStore,
  taskGid: string,
  index: number,
  change: (entry: ExpiryAccount) => ExpiryAccount,
): Promise<void> {
  await updateExpiryRecord(store, taskGid, (latest) => ({
    ...latest,
    accounts: latest.accounts.map((entry, idx) => (idx === index ? change(entry) : entry)),
  }));
}

// Checks active Test Drive accounts past the configured delay. If the customer has not logged in
// or set a password, sends one follow-up DM per unactivated account with the Reset OTP button.
// Each account is written as soon as it is decided, onto the latest record, so a concurrent sweep or
// answer that saved in the meantime is not overwritten.
export async function sweepUnactivatedOtpAccounts(
  store: SafPocStore,
  options: {
    now?: Date;
    env?: NodeJS.ProcessEnv;
    maxChecks?: number;
    checkActivated: (account: ExpiryAccount) => Promise<boolean>;
    loadTaskContext?: (taskGid: string) => Promise<ExpiryTaskContext | null>;
    sendPrompt?: (input: OtpPromptInput, slack?: SlackDmOptions) => Promise<DmResult>;
    slack?: SlackDmOptions;
  },
): Promise<OtpSweepSummary> {
  const now = options.now ?? new Date();
  const delayMs = otpCheckDelayMs(options.env);
  const maxChecks = options.maxChecks ?? MAX_OTP_CHECKS_PER_SWEEP;
  const sendPrompt = options.sendPrompt ?? sendOtpPromptDm;
  const rows = await store.list<ExpiryRecord>(EXPIRY_PREFIX);
  const summary: OtpSweepSummary = { checked: 0, activated: 0, prompted: 0, failed: 0 };

  for (const row of rows) {
    if (summary.checked >= maxChecks) {
      break;
    }
    const taskGid = row.value.taskGid;
    if (row.value.removedAt || !row.value.slackUserId) {
      continue;
    }
    // undefined until the first account needs a DM, so the task context is read at most once.
    let context: ExpiryTaskContext | null | undefined;

    for (let index = 0; index < row.value.accounts.length; index += 1) {
      if (summary.checked >= maxChecks) {
        break;
      }
      const latest = await store.get<ExpiryRecord>(expiryKey(taskGid));
      const entry = latest?.accounts[index];
      if (!latest || !entry || latest.removedAt) {
        break;
      }
      if (entry.removedAt || entry.activatedAt || entry.otpPromptedAt) {
        continue;
      }
      const issuedAt = entry.codeIssuedAt ?? latest.createdAt;
      if (now.getTime() < Date.parse(issuedAt) + delayMs) {
        continue;
      }

      summary.checked += 1;
      let isActivated: boolean;
      try {
        isActivated = await options.checkActivated(entry);
      } catch (error) {
        summary.failed += 1;
        console.error(
          JSON.stringify({
            timestamp: now.toISOString(),
            kind: "otp-sweep-check",
            taskGid,
            account: entry.account,
            error: error instanceof Error ? error.message : "unknown_error",
          }),
        );
        continue;
      }

      if (isActivated) {
        await updateAccount(store, taskGid, index, (current) => ({ ...current, activatedAt: now.toISOString() }));
        summary.activated += 1;
        continue;
      }

      if (context === undefined) {
        context = options.loadTaskContext
          ? await options.loadTaskContext(taskGid).catch(() => null)
          : null;
      }
      const email = context?.emailByAccount?.[entry.account.toLowerCase()] || undefined;
      const result = await sendPrompt(
        {
          slackUserId: latest.slackUserId,
          taskGid,
          index,
          account: entry.account,
          email,
          customerName: context?.customerName,
        },
        options.slack,
      );
      if (result.status === "sent") {
        await updateAccount(store, taskGid, index, (current) => ({ ...current, otpPromptedAt: now.toISOString() }));
        summary.prompted += 1;
      } else {
        summary.failed += 1;
      }
    }
  }

  return summary;
}

// A click on Reset OTP only records the request, so the Slack acknowledgment stays fast. The scheduled
// tick (processResetRequests) does the SailPoint work and replies. Running that work inside the click
// was not reliable: the background task could be cut off after the response, leaving the DM stuck.
export const RESET_OTP_CLAIM_MS = 3 * 60 * 1000;
export const RESET_OTP_TIMEOUT_MS = 20 * 1000;
const RESET_OTP_MAX_PER_RUN = 3;

export type ResetRequestResult = { ok: true } | { ok: false; message: string };

export async function requestResetOtp(
  store: SafPocStore,
  input: ResetOtpInput,
  options: { now?: Date; responseUrl?: string } = {},
): Promise<ResetRequestResult> {
  const now = options.now ?? new Date();
  const record = await store.get<ExpiryRecord>(expiryKey(input.taskGid));
  if (!record) {
    return { ok: false, message: "This Test Drive request was not found." };
  }
  if (record.slackUserId !== input.userId) {
    return { ok: false, message: "Only the requester can reset this code." };
  }
  if (record.removedAt) {
    return { ok: false, message: "These Test Drive accounts were already removed." };
  }
  const entry = record.accounts[input.index];
  if (!entry) {
    return { ok: false, message: "This account was not found on the request." };
  }
  if (entry.removedAt) {
    return { ok: false, message: "This Test Drive account was already removed." };
  }
  if (!entry.otpPromptedAt) {
    return { ok: false, message: "Reset OTP was already used for this follow-up." };
  }
  if (entry.resetRequestedAt) {
    return { ok: false, message: "A new code is already being issued for this account." };
  }
  await updateAccount(store, input.taskGid, input.index, (current) => ({
    ...current,
    resetRequestedAt: now.toISOString(),
    ...(options.responseUrl ? { resetResponseUrl: options.responseUrl } : {}),
  }));
  return { ok: true };
}

export type ResetDelivery = (input: {
  slackUserId: string;
  requestedAt: string;
  responseUrl?: string;
  message: SlackMessage;
}) => Promise<void>;

export type ResetProcessOptions = {
  now?: Date;
  timeoutMs?: number;
  maxPerRun?: number;
  inspect: ResetOtpInspect;
  refresh: ResetOtpRefresh;
  loadTaskContext?: (taskGid: string) => Promise<ExpiryTaskContext | null>;
  deliver: ResetDelivery;
};

export type ResetProcessSummary = { checked: number; issued: number; failed: number };

async function withTimeout<T>(work: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const limit = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error("timed_out")), ms);
  });
  try {
    return await Promise.race([work, limit]);
  } finally {
    clearTimeout(timer);
  }
}

// Marks one pending request as running. Returns the record when this run owns the request.
async function claimResetRequest(
  store: SafPocStore,
  taskGid: string,
  index: number,
  now: Date,
): Promise<ExpiryRecord | null> {
  const key = expiryKey(taskGid);
  const current = await store.get<ExpiryRecord>(key);
  const entry = current?.accounts[index];
  if (!current || !entry?.resetRequestedAt) {
    return null;
  }
  if (entry.resetStartedAt && now.getTime() - Date.parse(entry.resetStartedAt) < RESET_OTP_CLAIM_MS) {
    return null;
  }
  await store.put<ExpiryRecord>(key, {
    ...current,
    accounts: current.accounts.map((item, idx) =>
      idx === index ? { ...item, resetStartedAt: now.toISOString() } : item,
    ),
  });
  return current;
}

// Runs pending Reset OTP requests. On success the requester gets the new code, replacing the follow-up.
// On failure the follow-up comes back with the Reset OTP button and the reason, so the requester can try
// again. The one-click rule applies only to a code that was actually issued.
export async function processResetRequests(
  store: SafPocStore,
  options: ResetProcessOptions,
): Promise<ResetProcessSummary> {
  const now = options.now ?? new Date();
  const timeoutMs = options.timeoutMs ?? RESET_OTP_TIMEOUT_MS;
  const maxPerRun = options.maxPerRun ?? RESET_OTP_MAX_PER_RUN;
  const rows = await store.list<ExpiryRecord>(EXPIRY_PREFIX);
  const summary: ResetProcessSummary = { checked: 0, issued: 0, failed: 0 };

  for (const row of rows) {
    const taskGid = row.value.taskGid;
    for (let index = 0; index < row.value.accounts.length; index += 1) {
      if (summary.checked >= maxPerRun) {
        return summary;
      }
      if (!row.value.accounts[index]?.resetRequestedAt) {
        continue;
      }
      const current = await claimResetRequest(store, taskGid, index, now);
      if (!current) {
        continue;
      }
      const pending = current.accounts[index]!;
      const requestedAt = pending.resetRequestedAt!;
      const slackUserId = current.slackUserId;
      summary.checked += 1;

      let outcome: ResetOtpResult;
      try {
        outcome = await withTimeout(
          refreshResetOtp(store, { taskGid, index, userId: slackUserId }, {
            now,
            inspect: options.inspect,
            refresh: options.refresh,
          }),
          timeoutMs,
        );
      } catch (error) {
        console.error(
          JSON.stringify({
            timestamp: now.toISOString(),
            kind: "reset-otp-tick",
            taskGid,
            error: error instanceof Error ? error.message : "unknown_error",
          }),
        );
        outcome = { ok: false, message: "SailPoint did not answer in time. Try again in a few minutes." };
      }

      // Clear the request fields. A successful issue has already cleared otpPromptedAt (see refreshResetOtp).
      await updateAccount(store, taskGid, index, (entry) => {
        const { resetRequestedAt: _requested, resetStartedAt: _started, resetResponseUrl: _url, ...rest } = entry;
        void _requested;
        void _started;
        void _url;
        return rest;
      });

      const responseUrl = pending.resetResponseUrl;
      if (outcome.ok) {
        summary.issued += 1;
        await options.deliver({ slackUserId, requestedAt, responseUrl, message: outcome.message });
        continue;
      }

      summary.failed += 1;
      const latest = (await store.get<ExpiryRecord>(expiryKey(taskGid)))?.accounts[index];
      const context = options.loadTaskContext ? await options.loadTaskContext(taskGid).catch(() => null) : null;
      const email = context?.emailByAccount?.[pending.account.toLowerCase()] || undefined;
      const restored = otpPromptMessage({
        slackUserId,
        taskGid,
        index,
        account: pending.account,
        email,
        customerName: context?.customerName,
        note: outcome.message,
      });
      // Removed accounts get the reason only, with no button to press again.
      const message: SlackMessage = latest?.removedAt
        ? { text: outcome.message }
        : restored;
      await options.deliver({ slackUserId, requestedAt, responseUrl, message });
    }
  }

  return summary;
}

