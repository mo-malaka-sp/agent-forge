import type { SafPocStore } from "@/lib/saf-poc/storage";

export const REPORT_EXCLUDED_SANDBOXES_KEY = "READONLY_ACCOUNT#report-excluded-sandboxes";

export type ReportSandboxExclusions = {
  sandboxes: string[];
  updatedAt: string;
};

const SANDBOX = /^[a-z0-9][a-z0-9._@-]{0,120}$/i;

export function normalizeSandboxAccount(value: string): string {
  const trimmed = value.trim().toLowerCase();
  if (!trimmed || trimmed === "(unknown account)") {
    return "";
  }
  if (trimmed.includes("@")) {
    return trimmed.split("@")[0] ?? trimmed;
  }
  return trimmed;
}

export function parseSandboxExclusionInput(raw: string): string[] {
  const items = new Set<string>();
  for (const part of raw.split(/[\n,]+/)) {
    const normalized = normalizeSandboxAccount(part);
    if (normalized && SANDBOX.test(normalized)) {
      items.add(normalized);
    }
  }
  return [...items].sort();
}

export function defaultReportSandboxExclusions(): ReportSandboxExclusions {
  return { sandboxes: [], updatedAt: new Date().toISOString() };
}

export async function loadReportSandboxExclusions(store: SafPocStore): Promise<ReportSandboxExclusions> {
  const doc = await store.get<ReportSandboxExclusions>(REPORT_EXCLUDED_SANDBOXES_KEY);
  if (!doc?.sandboxes?.length) {
    return defaultReportSandboxExclusions();
  }
  return {
    sandboxes: parseSandboxExclusionInput(doc.sandboxes.join("\n")),
    updatedAt: doc.updatedAt ?? new Date().toISOString(),
  };
}

export async function saveReportSandboxExclusions(
  store: SafPocStore,
  sandboxes: string[],
): Promise<ReportSandboxExclusions> {
  const value: ReportSandboxExclusions = {
    sandboxes: parseSandboxExclusionInput(sandboxes.join("\n")),
    updatedAt: new Date().toISOString(),
  };
  await store.put(REPORT_EXCLUDED_SANDBOXES_KEY, value);
  return value;
}

export function isSandboxExcluded(sandboxAccount: string, excluded: Set<string>): boolean {
  if (excluded.size === 0) {
    return false;
  }
  const key = normalizeSandboxAccount(sandboxAccount);
  return key ? excluded.has(key) : false;
}