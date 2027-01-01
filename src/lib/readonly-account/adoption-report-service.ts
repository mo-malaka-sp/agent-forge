import type { SafPocStore } from "@/lib/saf-poc/storage";

import { buildAdoptionReport, type AdoptionReportResult } from "@/lib/readonly-account/adoption-report";
import { loadAsanaDesk, sailPointClientForDesk } from "@/lib/readonly-account/asana-desk";
import {
  asanaReportLinkContext,
  listAdoptionReportTasks,
  slackUserIdFromTask,
} from "@/lib/readonly-account/asana";
import { slackDisplayName, slackWorkspaceHost } from "@/lib/readonly-account/slack-dm";
import { EXPIRY_PREFIX, type ExpiryRecord } from "@/lib/readonly-account/expiry";
import {
  ACTIVITY_SNAPSHOT_PREFIX,
  activityRecordKey,
  collectIdentityActivityForSandbox,
  type IdentityActivityRecord,
} from "@/lib/readonly-account/identity-activity";
import {
  LOGIN_SNAPSHOT_PREFIX,
  OPERATOR_REPORT_AUTH_RECONCILE_LIMIT,
  reconcileLoginRecordFromAuth,
  type LoginRecord,
} from "@/lib/readonly-account/login-snapshot";
import { isExternalRequestType } from "@/lib/readonly-account/operator-report-activation";
import { normalizeSandboxAccount } from "@/lib/readonly-account/report-exclusions";
import {
  buildOperatorAdoptionReport,
  type OperatorAdoptionReport,
  type TenantAccountMeta,
} from "@/lib/readonly-account/operator-adoption-report";
import { findAsanaDriveAccounts } from "@/lib/readonly-account/tenant";

import { loadReportSandboxExclusions } from "@/lib/readonly-account/report-exclusions";

export async function loadLoginRecords(store: SafPocStore): Promise<LoginRecord[]> {
  const docs = await store.list<LoginRecord>(LOGIN_SNAPSHOT_PREFIX);
  return docs.map((doc) => doc.value).filter(Boolean) as LoginRecord[];
}

export async function loadActivityRecords(store: SafPocStore): Promise<IdentityActivityRecord[]> {
  const docs = await store.list<IdentityActivityRecord>(ACTIVITY_SNAPSHOT_PREFIX);
  return docs.map((doc) => doc.value).filter(Boolean) as IdentityActivityRecord[];
}

export async function loadExpiryRecords(store: SafPocStore): Promise<ExpiryRecord[]> {
  const docs = await store.list<ExpiryRecord>(EXPIRY_PREFIX);
  return docs.map((doc) => doc.value).filter(Boolean) as ExpiryRecord[];
}

type TenantScanResult = {
  byTask: Map<string, Array<{ accountId: string; createdAt: string | null }>>;
  byAccountId: Map<string, TenantAccountMeta>;
  accountCount: number;
  linkedTaskCount: number;
  error?: string;
};

function registerTenantAccount(
  byAccountId: Map<string, TenantAccountMeta>,
  accountId: string,
  email: string,
  meta: TenantAccountMeta,
): void {
  const register = (key: string) => {
    const normalized = key.trim().toLowerCase();
    if (!normalized) {
      return;
    }
    if (!byAccountId.has(normalized)) {
      byAccountId.set(normalized, meta);
    }
  };
  register(accountId);
  register(email);
  const normalized = normalizeSandboxAccount(accountId);
  if (normalized) {
    register(normalized);
  }
}

async function tenantAccountsByTask(): Promise<TenantScanResult> {
  const byTask = new Map<string, Array<{ accountId: string; createdAt: string | null }>>();
  const byAccountId = new Map<string, TenantAccountMeta>();
  try {
    const client = sailPointClientForDesk();
    const accounts = await findAsanaDriveAccounts(client);
    let linkedTaskCount = 0;
    for (const entry of accounts) {
      const meta: TenantAccountMeta = {
        taskGid: entry.taskGid,
        createdAt: entry.accountCreatedAt,
      };
      registerTenantAccount(byAccountId, entry.user.id, entry.user.email, meta);
      if (entry.taskGid) {
        const list = byTask.get(entry.taskGid) ?? [];
        list.push({ accountId: entry.user.id, createdAt: entry.accountCreatedAt });
        byTask.set(entry.taskGid, list);
        linkedTaskCount += 1;
      }
    }
    return { byTask, byAccountId, accountCount: accounts.length, linkedTaskCount };
  } catch (error) {
    const message = error instanceof Error ? error.message : "tenant scan failed";
    console.warn(JSON.stringify({ kind: "operator-report-tenant-scan", error: message }));
    return { byTask, byAccountId, accountCount: 0, linkedTaskCount: 0, error: message };
  }
}

function loginUsernameKey(sandboxAccount: string): string {
  return normalizeSandboxAccount(sandboxAccount) || sandboxAccount.trim().toLowerCase();
}

function bestLoginForUsername(logins: LoginRecord[], sandboxAccount: string): LoginRecord | undefined {
  const user = loginUsernameKey(sandboxAccount);
  const matches = logins.filter((record) => loginUsernameKey(record.username) === user);
  if (matches.length === 0) {
    return undefined;
  }
  return matches.sort((left, right) => right.loginDates.length - left.loginDates.length)[0];
}

type ReconcileCandidate = {
  taskGid: string;
  username: string;
  extensionCount: number;
  score: number;
  external: boolean;
};

function operatorReconcileCandidates(input: {
  tasks: Awaited<ReturnType<typeof listAdoptionReportTasks>>;
  expiryRecords: ExpiryRecord[];
  logins: LoginRecord[];
  from: string;
  to: string;
  doneStatus: string;
}): ReconcileCandidate[] {
  const done = input.doneStatus.trim().toLowerCase();
  const expiryByTask = new Map(input.expiryRecords.map((record) => [record.taskGid, record]));
  const candidates: ReconcileCandidate[] = [];

  for (const task of input.tasks) {
    if (task.cohortDate < input.from || task.cohortDate > input.to) {
      continue;
    }
    if (task.status.trim().toLowerCase() !== done) {
      continue;
    }
    const requestType = task.requestType ?? null;
    const external = isExternalRequestType(requestType ?? "");
    const expiry = expiryByTask.get(task.taskGid);
    const accounts = expiry?.accounts ?? [];
    for (const account of accounts) {
      const username = (account.signInName || account.account).trim();
      if (!username) {
        continue;
      }
      const login = bestLoginForUsername(input.logins, username);
      const score = login?.passwordSetAt ? 2 : login ? 1 : 0;
      candidates.push({
        taskGid: task.taskGid,
        username: username.toLowerCase(),
        extensionCount: expiry?.extensionCount ?? 0,
        score,
        external,
      });
    }
  }
  candidates.sort(
    (left, right) =>
      Number(right.external) - Number(left.external) || right.score - left.score,
  );
  return candidates;
}

async function reconcileLoginsForOperatorReport(
  store: SafPocStore,
  input: {
    tasks: Awaited<ReturnType<typeof listAdoptionReportTasks>>;
    expiryRecords: ExpiryRecord[];
    logins: LoginRecord[];
    from: string;
    to: string;
    doneStatus: string;
  },
): Promise<LoginRecord[]> {
  const candidates = operatorReconcileCandidates(input).filter((item) => {
    const login = bestLoginForUsername(input.logins, item.username);
    return !login || login.loginDates.length === 0;
  });
  const todo = candidates.slice(0, OPERATOR_REPORT_AUTH_RECONCILE_LIMIT);
  if (todo.length === 0) {
    return input.logins;
  }

  const client = sailPointClientForDesk();
  for (const item of todo) {
    await reconcileLoginRecordFromAuth(store, item, { client }).catch((error) => {
      console.warn(
        JSON.stringify({
          kind: "operator-report-login-reconcile",
          username: item.username,
          error: error instanceof Error ? error.message : "unknown_error",
        }),
      );
    });
  }
  return loadLoginRecords(store);
}

async function collectActivityForOperatorReport(
  store: SafPocStore,
  input: {
    tasks: Awaited<ReturnType<typeof listAdoptionReportTasks>>;
    expiryRecords: ExpiryRecord[];
    logins: LoginRecord[];
    from: string;
    to: string;
    doneStatus: string;
  },
): Promise<IdentityActivityRecord[]> {
  const todo = operatorReconcileCandidates(input).slice(0, OPERATOR_REPORT_AUTH_RECONCILE_LIMIT);
  if (todo.length === 0) {
    return loadActivityRecords(store);
  }
  const client = sailPointClientForDesk();
  for (const item of todo) {
    await collectIdentityActivityForSandbox(
      {
        taskGid: item.taskGid,
        username: item.username,
        periodFrom: input.from,
        periodTo: input.to,
        identityId: bestLoginForUsername(input.logins, item.username)?.identityId ?? null,
      },
      { client },
    )
      .then(async (record) => {
        if (!record) {
          return;
        }
        await store.put(activityRecordKey(item.taskGid, item.username), record);
      })
      .catch((error) => {
        console.warn(
          JSON.stringify({
            kind: "operator-report-activity-collect",
            username: item.username,
            error: error instanceof Error ? error.message : "unknown_error",
          }),
        );
      });
  }
  return loadActivityRecords(store);
}

async function slackDisplayNamesForTasks(
  tasks: Awaited<ReturnType<typeof listAdoptionReportTasks>>,
  expiryRecords: ExpiryRecord[],
): Promise<Map<string, string>> {
  const expiryByTask = new Map(expiryRecords.map((record) => [record.taskGid, record]));
  const ids = new Set<string>();
  for (const task of tasks) {
    const id = slackUserIdFromTask(task, expiryByTask.get(task.taskGid));
    if (id) {
      ids.add(id);
    }
  }
  const names = new Map<string, string>();
  await Promise.all(
    [...ids].map(async (id) => {
      const display = await slackDisplayName(id);
      if (display) {
        names.set(id, display);
      }
    }),
  );
  return names;
}

export async function buildAdoptionReportFromSources(
  store: SafPocStore,
  input: {
    from: string;
    to: string;
    reportDate?: string;
    previewTaskGids?: string[];
    now?: Date;
  },
): Promise<AdoptionReportResult> {
  const desk = await loadAsanaDesk();
  const tasks = await listAdoptionReportTasks({ desk });
  const logins = await loadLoginRecords(store);
  const now = input.now ?? new Date();
  return buildAdoptionReport(tasks, logins, {
    from: input.from,
    to: input.to,
    reportDate: input.reportDate ?? now.toISOString().slice(0, 10),
    doneStatus: desk.doneStatus,
    declinedStatus: desk.declinedStatus,
    previewTaskGids: input.previewTaskGids,
    now,
  });
}

export async function buildOperatorReportFromSources(
  store: SafPocStore,
  input: {
    from: string;
    to: string;
    reportDate?: string;
    now?: Date;
  },
): Promise<OperatorAdoptionReport> {
  const desk = await loadAsanaDesk();
  const [tasks, expiryRecords, tenantScan, asanaLinks, exclusions] = await Promise.all([
    listAdoptionReportTasks({ desk }),
    loadExpiryRecords(store),
    tenantAccountsByTask(),
    asanaReportLinkContext({ desk }),
    loadReportSandboxExclusions(store),
  ]);
  const now = input.now ?? new Date();
  const reportDate = input.reportDate ?? now.toISOString().slice(0, 10);
  const to = input.to > reportDate ? reportDate : input.to;
  const from = input.from > to ? to : input.from;
  let logins = await loadLoginRecords(store);
  logins = await reconcileLoginsForOperatorReport(store, {
    tasks,
    expiryRecords,
    logins,
    from,
    to,
    doneStatus: desk.doneStatus,
  });
  const activities = await collectActivityForOperatorReport(store, {
    tasks,
    expiryRecords,
    logins,
    from,
    to,
    doneStatus: desk.doneStatus,
  });
  const excludedSandboxes = new Set(exclusions.sandboxes);
  const slackDisplayNames = await slackDisplayNamesForTasks(tasks, expiryRecords);
  return buildOperatorAdoptionReport(tasks, expiryRecords, logins, tenantScan.byTask, activities, {
    from,
    to,
    reportDate,
    doneStatus: desk.doneStatus,
    excludedSandboxes,
    now,
    asanaLinks,
    slackDisplayNames,
    slackWorkspaceHost: slackWorkspaceHost(),
    tenantByAccountId: tenantScan.byAccountId,
    loginSnapshotRecordCount: logins.length,
    tenantScan: {
      accountCount: tenantScan.accountCount,
      linkedTaskCount: tenantScan.linkedTaskCount,
      error: tenantScan.error,
    },
  });
}