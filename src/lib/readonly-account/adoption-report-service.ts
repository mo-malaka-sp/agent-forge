import type { SafPocStore } from "@/lib/saf-poc/storage";

import { buildAdoptionReport, type AdoptionReportResult } from "@/lib/readonly-account/adoption-report";
import { loadAsanaDesk, sailPointClientForDesk } from "@/lib/readonly-account/asana-desk";
import { asanaReportLinkContext, listAdoptionReportTasks } from "@/lib/readonly-account/asana";
import { slackUserIdFromNotes, slackDisplayName } from "@/lib/readonly-account/slack-dm";
import { EXPIRY_PREFIX, type ExpiryRecord } from "@/lib/readonly-account/expiry";
import { LOGIN_SNAPSHOT_PREFIX, type LoginRecord } from "@/lib/readonly-account/login-snapshot";
import {
  buildOperatorAdoptionReport,
  type OperatorAdoptionReport,
} from "@/lib/readonly-account/operator-adoption-report";
import { findAsanaDriveAccounts } from "@/lib/readonly-account/tenant";

export function excludedReportTaskGids(env: NodeJS.ProcessEnv = process.env): string[] {
  return (env.READONLY_REPORT_EXCLUDED_TASK_GIDS ?? "")
    .split(",")
    .map((value) => value.trim())
    .filter((value) => /^[0-9]{5,20}$/.test(value));
}

export async function loadLoginRecords(store: SafPocStore): Promise<LoginRecord[]> {
  const docs = await store.list<LoginRecord>(LOGIN_SNAPSHOT_PREFIX);
  return docs.map((doc) => doc.value).filter(Boolean) as LoginRecord[];
}

export async function loadExpiryRecords(store: SafPocStore): Promise<ExpiryRecord[]> {
  const docs = await store.list<ExpiryRecord>(EXPIRY_PREFIX);
  return docs.map((doc) => doc.value).filter(Boolean) as ExpiryRecord[];
}

type TenantScanResult = {
  byTask: Map<string, Array<{ accountId: string }>>;
  accountCount: number;
  error?: string;
};

async function tenantAccountsByTask(): Promise<TenantScanResult> {
  const byTask = new Map<string, Array<{ accountId: string }>>();
  try {
    const client = sailPointClientForDesk();
    const accounts = await findAsanaDriveAccounts(client);
    for (const entry of accounts) {
      const list = byTask.get(entry.taskGid) ?? [];
      list.push({ accountId: entry.user.id });
      byTask.set(entry.taskGid, list);
    }
    return { byTask, accountCount: accounts.length };
  } catch (error) {
    const message = error instanceof Error ? error.message : "tenant scan failed";
    console.warn(JSON.stringify({ kind: "operator-report-tenant-scan", error: message }));
    return { byTask, accountCount: 0, error: message };
  }
}

async function slackDisplayNamesForTasks(
  tasks: Awaited<ReturnType<typeof listAdoptionReportTasks>>,
  expiryRecords: ExpiryRecord[],
): Promise<Map<string, string>> {
  const expiryByTask = new Map(expiryRecords.map((record) => [record.taskGid, record]));
  const ids = new Set<string>();
  for (const task of tasks) {
    const fromNotes = slackUserIdFromNotes(task.notes);
    if (fromNotes) {
      ids.add(fromNotes);
    }
    const fromExpiry = expiryByTask.get(task.taskGid)?.slackUserId?.trim();
    if (fromExpiry) {
      ids.add(fromExpiry);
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
    excludedTaskGids: excludedReportTaskGids(),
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
  const [tasks, logins, expiryRecords, tenantScan, asanaLinks] = await Promise.all([
    listAdoptionReportTasks({ desk }),
    loadLoginRecords(store),
    loadExpiryRecords(store),
    tenantAccountsByTask(),
    asanaReportLinkContext({ desk }),
  ]);
  const slackDisplayNames = await slackDisplayNamesForTasks(tasks, expiryRecords);
  const now = input.now ?? new Date();
  return buildOperatorAdoptionReport(tasks, expiryRecords, logins, tenantScan.byTask, {
    from: input.from,
    to: input.to,
    reportDate: input.reportDate ?? now.toISOString().slice(0, 10),
    doneStatus: desk.doneStatus,
    excludedTaskGids: excludedReportTaskGids(),
    now,
    asanaLinks,
    slackDisplayNames,
    tenantScan: { accountCount: tenantScan.accountCount, error: tenantScan.error },
  });
}