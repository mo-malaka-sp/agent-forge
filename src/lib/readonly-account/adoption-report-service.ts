import type { SafPocStore } from "@/lib/saf-poc/storage";

import { buildAdoptionReport, type AdoptionReportResult } from "@/lib/readonly-account/adoption-report";
import { loadAsanaDesk } from "@/lib/readonly-account/asana-desk";
import { listAdoptionReportTasks } from "@/lib/readonly-account/asana";
import { LOGIN_SNAPSHOT_PREFIX, type LoginRecord } from "@/lib/readonly-account/login-snapshot";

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