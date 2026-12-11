import type { SafPocStore } from "@/lib/saf-poc/storage";

import {
  EXPIRY_PREFIX,
  expiryKey,
  type ExpiryAccount,
  type ExpiryRecord,
  type ExpiryTaskContext,
} from "@/lib/readonly-account/expiry";
import {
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

// The time the current code stops working, in SailPoint's own duration.
export function codeValidUntil(codeIssuedAt: string): number {
  return Date.parse(codeIssuedAt) + DIGIT_TOKEN_DURATION_MINUTES * 60 * 1000;
}

function utcTime(epochMs: number): string {
  return `${new Date(epochMs).toISOString().slice(11, 16)} UTC`;
}

export async function refreshResetOtp(
  store: SafPocStore,
  input: ResetOtpInput,
  options: { now?: Date; inspect: ResetOtpInspect; refresh: ResetOtpRefresh },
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
  if (!record.accounts[input.index]) {
    return { ok: false, message: "This account was not found on the request." };
  }
  if (record.accounts[input.index]?.removedAt) {
    return { ok: false, message: "This Test Drive account was already removed." };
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
  if (state.codeIssuedAt && now.getTime() < codeValidUntil(state.codeIssuedAt)) {
    return {
      ok: false,
      message: `The current code is still valid until ${utcTime(codeValidUntil(state.codeIssuedAt))}. Reset OTP works after it expires.`,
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
    const nextAccounts = record.accounts.map((entry, idx) => {
      if (idx !== input.index) {
        return entry;
      }
      const { otpPromptedAt: _cleared, ...rest } = entry;
      void _cleared;
      return { ...rest, codeIssuedAt: now.toISOString() };
    });
    await store.put<ExpiryRecord>(expiryKey(input.taskGid), { ...record, accounts: nextAccounts });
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

// Checks active Test Drive accounts past the configured delay. If the customer has not logged in
// or set a password, sends one follow-up DM per unactivated account with the Reset OTP button.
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
    const record = row.value;
    if (record.removedAt || !record.slackUserId) {
      continue;
    }
    let updatedAccounts: ExpiryAccount[] | null = null;
    let contextLoaded = false;
    let context: ExpiryTaskContext | null = null;

    for (let index = 0; index < record.accounts.length; index += 1) {
      if (summary.checked >= maxChecks) {
        break;
      }
      const entry = (updatedAccounts ?? record.accounts)[index]!;
      if (entry.removedAt || entry.activatedAt || entry.otpPromptedAt) {
        continue;
      }
      const issuedAt = entry.codeIssuedAt ?? record.createdAt;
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
            taskGid: record.taskGid,
            account: entry.account,
            error: error instanceof Error ? error.message : "unknown_error",
          }),
        );
        continue;
      }

      if (isActivated) {
        updatedAccounts = updatedAccounts ?? [...record.accounts];
        updatedAccounts[index] = { ...entry, activatedAt: now.toISOString() };
        summary.activated += 1;
        continue;
      }

      if (!contextLoaded) {
        contextLoaded = true;
        context = options.loadTaskContext
          ? await options.loadTaskContext(record.taskGid).catch(() => null)
          : null;
      }
      const email = context?.emailByAccount?.[entry.account.toLowerCase()] || undefined;
      const result = await sendPrompt(
        {
          slackUserId: record.slackUserId,
          taskGid: record.taskGid,
          index,
          account: entry.account,
          email,
          customerName: context?.customerName,
        },
        options.slack,
      );
      if (result.status === "sent") {
        updatedAccounts = updatedAccounts ?? [...record.accounts];
        updatedAccounts[index] = { ...entry, otpPromptedAt: now.toISOString() };
        summary.prompted += 1;
      } else {
        summary.failed += 1;
      }
    }

    if (updatedAccounts) {
      await store.put<ExpiryRecord>(expiryKey(record.taskGid), { ...record, accounts: updatedAccounts });
    }
  }

  return summary;
}
