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
import { LOGIN_SNAPSHOT_PREFIX, type LoginRecord } from "@/lib/readonly-account/login-snapshot";
import {
  buildOperatorAdoptionReport,
  type OperatorAdoptionReport,
  type TenantAccountMeta,
} from "@/lib/readonly-account/operator-adoption-report";
import { findAsanaDriveAccounts } from "@/lib/readonly-account/tenant";

import {
  loadReportSandboxExclusions,
  normalizeSandboxAccount,
} from "@/lib/readonly-account/report-exclusions";

export async function loadLoginRecords(store: SafPocStore): Promise<LoginRecord[]> {
  const docs = await store.list<LoginRecord>(LOGIN_SNAPSHOT_PREFIX);
  return docs.map((doc) => doc.value).filter(Boolean) as LoginRecord[];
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
  const [tasks, logins, expiryRecords, tenantScan, asanaLinks, exclusions] = await Promise.all([
    listAdoptionReportTasks({ desk }),
    loadLoginRecords(store),
    loadExpiryRecords(store),
    tenantAccountsByTask(),
    asanaReportLinkContext({ desk }),
    loadReportSandboxExclusions(store),
  ]);
  const excludedSandboxes = new Set(exclusions.sandboxes);
  const slackDisplayNames = await slackDisplayNamesForTasks(tasks, expiryRecords);
  const now = input.now ?? new Date();
  return buildOperatorAdoptionReport(tasks, expiryRecords, logins, tenantScan.byTask, {
    from: input.from,
    to: input.to,
    reportDate: input.reportDate ?? now.toISOString().slice(0, 10),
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