import type { SafPocStore } from "@/lib/saf-poc/storage";

import { buildAdoptionReport, type AdoptionReportResult } from "@/lib/readonly-account/adoption-report";
import { loadAsanaDesk, sailPointClientForDesk } from "@/lib/readonly-account/asana-desk";
import { listAdoptionReportTasks } from "@/lib/readonly-account/asana";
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

async function tenantAccountsByTask(): Promise<Map<string, Array<{ accountId: string }>>> {
  const map = new Map<string, Array<{ accountId: string }>>();
  try {
    const client = sailPointClientForDesk();
    const accounts = await findAsanaDriveAccounts(client);
    for (const entry of accounts) {
      const list = map.get(entry.taskGid) ?? [];
      list.push({ accountId: entry.user.id });
      map.set(entry.taskGid, list);
    }
  } catch {
    // Tenant scan is optional when the desk or tenant is unavailable.
  }
  return map;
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
  const [tasks, logins, expiryRecords, tenantByTask] = await Promise.all([
    listAdoptionReportTasks({ desk }),
    loadLoginRecords(store),
    loadExpiryRecords(store),
    tenantAccountsByTask(),
  ]);
  const now = input.now ?? new Date();
  return buildOperatorAdoptionReport(tasks, expiryRecords, logins, tenantByTask, {
    from: input.from,
    to: input.to,
    reportDate: input.reportDate ?? now.toISOString().slice(0, 10),
    doneStatus: desk.doneStatus,
    excludedTaskGids: excludedReportTaskGids(),
    now,
  });
}