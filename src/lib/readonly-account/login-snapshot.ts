import type { SafPocStore } from "@/lib/saf-poc/storage";
import { loadSafPocConfig } from "@/lib/saf-poc/config";
import { SailPointApiError } from "@/lib/saf-poc/sailpoint";

import { EXPIRY_PREFIX, type ExpiryAccount, type ExpiryRecord } from "@/lib/readonly-account/expiry";
import { sailPointClientForDesk } from "@/lib/readonly-account/asana-desk";

type IscClient = ReturnType<typeof sailPointClientForDesk>;

export const LOGIN_SNAPSHOT_PREFIX = "READONLY_LOGIN#";
export const LOGIN_SNAPSHOT_BATCH_SIZE = 10;
export const SNAPSHOT_BEFORE_DEPROVISION_MS = 12_000;

export type LoginEndReason = "requester" | "admin" | "system" | "unknown";

export type LoginRecord = {
  taskGid: string;
  username: string;
  identityId: string;
  tenant: string;
  passwordSetAt: string | null;
  loginDates: string[];
  /** Latest auth-user login timestamp seen by the snapshot job (ISO). */
  lastSeenAt: string | null;
  lastCheckedAt: string;
  extensionCount: number;
  endedAt: string | null;
  endReason: LoginEndReason | null;
};

export const TESTDRIVE_TESTMAIL_SUFFIX = "@testmail.identitysoon.com";

export function loginSnapshotEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.READONLY_LOGIN_SNAPSHOT_ENABLED === "true";
}

export function loginRecordKey(taskGid: string, username: string): string {
  const user = username.trim().toLowerCase();
  return `${LOGIN_SNAPSHOT_PREFIX}${taskGid}#${user}`;
}

export function utcDateFromTimestamp(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed) {
    return null;
  }
  if (/^\d{4}-\d{2}-\d{2}/.test(trimmed)) {
    return trimmed.slice(0, 10);
  }
  const epoch = Date.parse(trimmed);
  if (Number.isFinite(epoch) && epoch >= 86_400_000) {
    const day = new Date(epoch).toISOString().slice(0, 10);
    return day.startsWith("1970-") ? null : day;
  }
  return null;
}

// SailPoint has returned epoch milliseconds and ISO strings in the wild; accept both.
export function utcDateFromAuthField(value: unknown): string | null {
  if (typeof value === "number" && Number.isFinite(value)) {
    if (value <= 0) {
      return null;
    }
    const ms = value < 1e12 ? value * 1000 : value;
    if (ms < 86_400_000) {
      return null;
    }
    const day = new Date(ms).toISOString().slice(0, 10);
    return day.startsWith("1970-") ? null : day;
  }
  if (typeof value === "string" && value.trim()) {
    return utcDateFromTimestamp(value);
  }
  return null;
}

type AuthUserFields = {
  lastPasswordChangeDate?: unknown;
  lastLoginTimestamp?: unknown;
  currentLoginTimestamp?: unknown;
};

export function loginDatesFromAuthUser(authUser: AuthUserFields, existing: string[]): string[] {
  const dates = new Set(existing);
  for (const field of [authUser.lastLoginTimestamp, authUser.currentLoginTimestamp]) {
    const day = utcDateFromAuthField(field);
    if (day) {
      dates.add(day);
    }
  }
  return [...dates].sort();
}

function authTimestampMs(value: unknown): number | null {
  if (typeof value === "number" && Number.isFinite(value) && value > 0) {
    return value;
  }
  if (typeof value === "string" && value.trim()) {
    const parsed = Date.parse(value.trim());
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
}

export function lastSeenAtFromAuthUser(authUser: AuthUserFields): string | null {
  const times: number[] = [];
  for (const field of [authUser.lastLoginTimestamp, authUser.currentLoginTimestamp]) {
    const ms = authTimestampMs(field);
    if (ms !== null) {
      times.push(ms);
    }
  }
  if (times.length === 0) {
    return null;
  }
  return new Date(Math.max(...times)).toISOString();
}

function quoted(value: string): string {
  return `"${value.replaceAll('"', '\\"')}"`;
}

export type IdentityListRow = { id?: string; alias?: string; name?: string };

/** Filters tried in order when resolving a Test Drive sandbox sign-in id to an identity. */
export function identitySearchFiltersForSignIn(signIn: string): string[] {
  const user = signIn.trim();
  if (!user || user === "(unknown account)") {
    return [];
  }
  return [
    `alias eq ${quoted(user)}`,
    `alias eq ${quoted(`${user}${TESTDRIVE_TESTMAIL_SUFFIX}`)}`,
    `name eq ${quoted(user)}`,
    `name sw ${quoted(user)}`,
    `alias sw ${quoted(`${user}@`)}`,
  ];
}

/** Picks the identity row that matches the sandbox sign-in id (not another user on a broad search). */
export function pickIdentityRowForSignIn(
  rows: IdentityListRow[],
  signIn: string,
): IdentityListRow | null {
  const want = signIn.trim().toLowerCase();
  if (!want) {
    return null;
  }
  for (const row of rows) {
    const alias = (row.alias ?? "").trim().toLowerCase();
    const name = (row.name ?? "").trim().toLowerCase();
    if (alias === want || name === want) {
      return row;
    }
    if (alias.startsWith(`${want}@`) || name.startsWith(`${want}@`)) {
      return row;
    }
  }
  return null;
}

export async function identityIdForSandboxSignIn(
  client: IscClient,
  signIn: string,
): Promise<string | null> {
  const user = signIn.trim();
  if (!user) {
    return null;
  }
  for (const filter of identitySearchFiltersForSignIn(user)) {
    const path = `/identities/v1?filters=${encodeURIComponent(filter)}`;
    const rows = (await client.listRecords(path)) as IdentityListRow[];
    const match = pickIdentityRowForSignIn(rows ?? [], user);
    const id = match?.id?.trim() ?? "";
    if (id) {
      return id;
    }
  }
  return null;
}

export async function readAuthUser(
  client: IscClient,
  identityId: string,
): Promise<AuthUserFields | null> {
  if (!identityId) {
    return null;
  }
  try {
    return (await client.request(
      "GET",
      `/auth-users/v1/${encodeURIComponent(identityId)}`,
    )) as AuthUserFields;
  } catch (error) {
    if (error instanceof SailPointApiError && error.status === 404) {
      return null;
    }
    throw error;
  }
}

function todayUtc(now: Date): string {
  return now.toISOString().slice(0, 10);
}

function accountUsername(entry: ExpiryAccount): string {
  return (entry.signInName || entry.account).trim().toLowerCase();
}

export function mergeLoginRecord(
  existing: LoginRecord | null,
  input: {
    taskGid: string;
    username: string;
    identityId: string;
    tenant: string;
    extensionCount: number;
    authUser: AuthUserFields | null;
    now: Date;
  },
): LoginRecord {
  const passwordRaw = input.authUser?.lastPasswordChangeDate;
  const passwordSetAt =
    passwordRaw !== undefined && passwordRaw !== null && String(passwordRaw).trim()
      ? String(passwordRaw).trim()
      : (existing?.passwordSetAt ?? null);
  const loginDates = input.authUser
    ? loginDatesFromAuthUser(input.authUser, existing?.loginDates ?? [])
    : (existing?.loginDates ?? []);
  const seenFromAuth = input.authUser ? lastSeenAtFromAuthUser(input.authUser) : null;
  let lastSeenAt = existing?.lastSeenAt ?? null;
  if (seenFromAuth) {
    lastSeenAt =
      lastSeenAt && Date.parse(lastSeenAt) > Date.parse(seenFromAuth) ? lastSeenAt : seenFromAuth;
  }
  return {
    taskGid: input.taskGid,
    username: input.username,
    identityId: input.identityId || existing?.identityId || "",
    tenant: input.tenant,
    passwordSetAt,
    loginDates,
    lastSeenAt,
    lastCheckedAt: input.now.toISOString(),
    extensionCount: input.extensionCount,
    endedAt: existing?.endedAt ?? null,
    endReason: existing?.endReason ?? null,
  };
}

async function persistLoginRecord(
  store: SafPocStore,
  record: LoginRecord,
): Promise<void> {
  const key = loginRecordKey(record.taskGid, record.username);
  const existing = await store.get<LoginRecord>(key);
  const expect = existing?.lastCheckedAt ?? null;
  let outcome = await store.putIfLastCheckedAt(key, record, expect);
  if (outcome === "conflict" && existing) {
    const latest = await store.get<LoginRecord>(key);
    if (!latest) {
      return;
    }
    const merged = mergeLoginRecord(latest, {
      taskGid: record.taskGid,
      username: record.username,
      identityId: record.identityId || latest.identityId,
      tenant: record.tenant,
      extensionCount: Math.max(record.extensionCount, latest.extensionCount),
      authUser: {
        lastPasswordChangeDate: record.passwordSetAt,
        lastLoginTimestamp:
          record.loginDates.length > 0 ? record.loginDates[record.loginDates.length - 1] : undefined,
      },
      now: new Date(record.lastCheckedAt),
    });
    merged.loginDates = [...new Set([...latest.loginDates, ...record.loginDates])].sort();
    merged.passwordSetAt = record.passwordSetAt ?? latest.passwordSetAt;
    outcome = await store.putIfLastCheckedAt(key, merged, latest.lastCheckedAt);
  }
  void outcome;
}

export type SnapshotCandidate = {
  taskGid: string;
  account: ExpiryAccount;
  extensionCount: number;
};

export function selectSnapshotCandidates(
  expiryRecords: ExpiryRecord[],
  loginRecords: LoginRecord[],
  now: Date,
  limit = LOGIN_SNAPSHOT_BATCH_SIZE,
): SnapshotCandidate[] {
  const today = todayUtc(now);
  const loginByKey = new Map(
    loginRecords.map((record) => [loginRecordKey(record.taskGid, record.username), record]),
  );
  const queue: Array<SnapshotCandidate & { sortKey: string }> = [];
  for (const record of expiryRecords) {
    if (record.removedAt) {
      continue;
    }
    const extensionCount = record.extensionCount ?? 0;
    for (const account of record.accounts) {
      if (account.removedAt) {
        continue;
      }
      const username = accountUsername(account);
      const key = loginRecordKey(record.taskGid, username);
      const existing = loginByKey.get(key);
      const lastChecked = existing?.lastCheckedAt;
      // Polled earlier today but login may have happened later; keep polling until we record a login day.
      if (
        lastChecked &&
        lastChecked.slice(0, 10) === today &&
        (existing?.loginDates.length ?? 0) > 0
      ) {
        continue;
      }
      queue.push({
        taskGid: record.taskGid,
        account,
        extensionCount,
        sortKey: lastChecked ?? "",
      });
    }
  }
  queue.sort((left, right) => left.sortKey.localeCompare(right.sortKey));
  return queue.slice(0, limit).map(({ sortKey: _sortKey, ...rest }) => {
    void _sortKey;
    return rest;
  });
}

export async function snapshotOneAccount(
  store: SafPocStore,
  candidate: SnapshotCandidate,
  options: { client?: IscClient; now?: Date; tenant?: string } = {},
): Promise<"ok" | "rate_limited" | "failed"> {
  const now = options.now ?? new Date();
  const client = options.client ?? sailPointClientForDesk();
  const tenant = options.tenant ?? loadSafPocConfig().tenant ?? "";
  const username = accountUsername(candidate.account);
  const key = loginRecordKey(candidate.taskGid, username);
  const existing = await store.get<LoginRecord>(key);
  try {
    const resolved = await identityIdForSandboxSignIn(client, username);
    let identityId =
      resolved ||
      candidate.account.identityId?.trim() ||
      existing?.identityId?.trim() ||
      "";
    if (!identityId) {
      return "failed";
    }
    const authUser = await readAuthUser(client, identityId);
    if (!authUser) {
      const ended: LoginRecord = {
        taskGid: candidate.taskGid,
        username,
        identityId,
        tenant,
        passwordSetAt: existing?.passwordSetAt ?? null,
        loginDates: existing?.loginDates ?? [],
        lastSeenAt: existing?.lastSeenAt ?? null,
        lastCheckedAt: now.toISOString(),
        extensionCount: candidate.extensionCount,
        endedAt: existing?.endedAt ?? now.toISOString(),
        endReason: existing?.endReason ?? "unknown",
      };
      await persistLoginRecord(store, ended);
      return "ok";
    }
    const record = mergeLoginRecord(existing, {
      taskGid: candidate.taskGid,
      username,
      identityId,
      tenant,
      extensionCount: candidate.extensionCount,
      authUser,
      now,
    });
    await persistLoginRecord(store, record);
    return "ok";
  } catch (error) {
    if (error instanceof SailPointApiError && error.status === 429) {
      return "rate_limited";
    }
    console.error(
      JSON.stringify({
        timestamp: now.toISOString(),
        kind: "login-snapshot",
        taskGid: candidate.taskGid,
        error: error instanceof Error ? error.message : "unknown_error",
      }),
    );
    return "failed";
  }
}

export async function runLoginSnapshotBatch(
  store: SafPocStore,
  options: { now?: Date; client?: IscClient; tenant?: string } = {},
): Promise<{ checked: number; failed: number; rateLimited: boolean; remaining: number }> {
  const now = options.now ?? new Date();
  const expiryDocs = await store.list<ExpiryRecord>(EXPIRY_PREFIX);
  const loginDocs = await store.list<LoginRecord>(LOGIN_SNAPSHOT_PREFIX);
  const records = expiryDocs.map((doc) => doc.value).filter(Boolean) as ExpiryRecord[];
  const logins = loginDocs.map((doc) => doc.value).filter(Boolean) as LoginRecord[];
  const allCandidates = selectSnapshotCandidates(records, logins, now, 10_000);
  const batch = allCandidates.slice(0, LOGIN_SNAPSHOT_BATCH_SIZE);
  let checked = 0;
  let failed = 0;
  let rateLimited = false;
  for (const candidate of batch) {
    const result = await snapshotOneAccount(store, candidate, options);
    if (result === "rate_limited") {
      rateLimited = true;
      break;
    }
    if (result === "failed") {
      failed += 1;
      continue;
    }
    checked += 1;
  }
  const remaining = Math.max(0, allCandidates.length - checked - (rateLimited ? 1 : 0) - failed);
  console.log(
    JSON.stringify({
      timestamp: now.toISOString(),
      kind: "login-snapshot-batch",
      checked,
      failed,
      remaining,
      rateLimited,
    }),
  );
  return { checked, failed, rateLimited, remaining };
}

export async function snapshotBeforeDeprovision(
  store: SafPocStore,
  input: {
    taskGid: string;
    account: ExpiryAccount;
    extensionCount: number;
    client?: IscClient;
    timeoutMs?: number;
  },
): Promise<void> {
  const timeoutMs = input.timeoutMs ?? SNAPSHOT_BEFORE_DEPROVISION_MS;
  await Promise.race([
    snapshotOneAccount(store, {
      taskGid: input.taskGid,
      account: input.account,
      extensionCount: input.extensionCount,
    }, { client: input.client }),
    new Promise<"timeout">((resolve) => {
      setTimeout(() => resolve("timeout"), timeoutMs);
    }),
  ]).catch((error) => {
    console.error(
      JSON.stringify({
        timestamp: new Date().toISOString(),
        kind: "login-snapshot-deprovision",
        taskGid: input.taskGid,
        error: error instanceof Error ? error.message : "unknown_error",
      }),
    );
  });
}

export async function closeLoginRecordsAfterDeprovision(
  store: SafPocStore,
  input: {
    taskGid: string;
    account: ExpiryAccount;
    endReason: LoginEndReason;
    now?: Date;
  },
): Promise<void> {
  const now = input.now ?? new Date();
  const username = accountUsername(input.account);
  const key = loginRecordKey(input.taskGid, username);
  const existing = await store.get<LoginRecord>(key);
  const tenant = loadSafPocConfig().tenant ?? "";
  const next: LoginRecord = existing ?? {
    taskGid: input.taskGid,
    username,
    identityId: input.account.identityId ?? "",
    tenant,
    passwordSetAt: null,
    loginDates: [],
    lastSeenAt: null,
    lastCheckedAt: now.toISOString(),
    extensionCount: 0,
    endedAt: null,
    endReason: null,
  };
  await store.put(key, {
    ...next,
    endedAt: now.toISOString(),
    endReason: input.endReason,
    lastCheckedAt: now.toISOString(),
  });
}

export const OPERATOR_REPORT_AUTH_RECONCILE_LIMIT = 30;

/** Refresh auth-user fields for report rows still missing login days (also persists to the store). */
export async function reconcileLoginRecordFromAuth(
  store: SafPocStore,
  input: { taskGid: string; username: string; extensionCount: number },
  options: { client?: IscClient; now?: Date; tenant?: string } = {},
): Promise<LoginRecord | null> {
  const username = input.username.trim().toLowerCase();
  if (!username || username === "(unknown account)") {
    return null;
  }
  const now = options.now ?? new Date();
  const client = options.client ?? sailPointClientForDesk();
  const tenant = options.tenant ?? loadSafPocConfig().tenant ?? "";
  const key = loginRecordKey(input.taskGid, username);
  const existing = await store.get<LoginRecord>(key);
  const resolved = await identityIdForSandboxSignIn(client, username);
  const identityId =
    resolved || existing?.identityId?.trim() || "";
  if (!identityId) {
    return existing ?? null;
  }
  const authUser = await readAuthUser(client, identityId);
  if (!authUser) {
    return existing ?? null;
  }
  const record = mergeLoginRecord(existing, {
    taskGid: input.taskGid,
    username,
    identityId,
    tenant,
    extensionCount: input.extensionCount,
    authUser,
    now,
  });
  await store.put(key, record);
  return record;
}

export function endReasonFromAnswerSource(
  source: "requester" | "admin" | "system" | undefined,
): LoginEndReason {
  if (source === "requester") {
    return "requester";
  }
  if (source === "admin") {
    return "admin";
  }
  if (source === "system") {
    return "system";
  }
  return "unknown";
}