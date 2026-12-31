import {
  canonicalCompanyKey,
  type CompanyAliasEntry,
} from "@/lib/readonly-account/company-aliases";
import {
  contactEmailsFromNotes,
  customerNameFromNotes,
  intakeFromNotes,
  isInternalRequest,
  MNDA_NOT_SIGNED_REASON,
  requestTypeFromNotes,
  TOO_MANY_EMAILS_REASON,
} from "@/lib/readonly-account/asana";
import type { LoginEndReason, LoginRecord } from "@/lib/readonly-account/login-snapshot";

export type AdoptionReportTask = {
  taskGid: string;
  /** UTC calendar date the request is attributed to (YYYY-MM-DD). */
  cohortDate: string;
  status: string;
  notes: string;
  declineReason?: string | null;
  /** Submitter Name custom field when notes omit Requester. */
  submitterName?: string;
  /** Sandbox account custom field (desk label) when fulfillment notes are absent. */
  sandboxFromField?: string;
};

export type AdoptionReportOptions = {
  from: string;
  to: string;
  reportDate: string;
  doneStatus: string;
  declinedStatus: string;
  excludedTaskGids?: string[];
  previewTaskGids?: string[];
  aliases?: CompanyAliasEntry[];
  now?: Date;
};

export type DeclineBucket = "mnda" | "too_many_emails" | "technical" | "other";

export type CompanyFunnelRow = {
  company: string;
  preview: boolean;
  requested: boolean;
  provisioned: boolean;
  declined: boolean;
  declineBucket: DeclineBucket | null;
  activationUnknown: boolean;
  codeNeverUsed: boolean;
  activated: boolean;
  returned: boolean;
  extended: boolean;
  expired: boolean;
  stillInProgress: boolean;
};

export type AdoptionReportResult = {
  reportDate: string;
  periodFrom: string;
  periodTo: string;
  totals: {
    companiesRequested: number;
    companiesProvisioned: number;
    companiesActivated: number;
    companiesReturned: number;
    companiesDeclined: number;
    companiesActivationUnknown: number;
    companiesCodeNeverUsed: number;
    companiesExtended: number;
    companiesExpired: number;
    companiesStillInProgress: number;
  };
  declineReasons: Record<DeclineBucket, number>;
  weeklyTrend: Array<{ weekStart: string; companiesActivated: number }>;
  companies: CompanyFunnelRow[];
  coverage: {
    loginRecordsCheckedLast48h: number;
    loginRecordsActive: number;
    cohortTasks: number;
    cohortTasksWithLoginRecord: number;
    returnedIsMinimum: boolean;
  };
  previewTaskGids: string[];
};

function dateInRange(date: string, from: string, to: string): boolean {
  return date >= from && date <= to;
}

function normalizeUsername(value: string): string {
  const trimmed = value.trim();
  if (trimmed.includes("@")) {
    return trimmed.split("@")[0]?.toLowerCase() ?? trimmed.toLowerCase();
  }
  return trimmed.toLowerCase();
}

function sailPointStaffEmailInRequest(notes: string): boolean {
  return contactEmailsFromNotes(notes).some((email) => email.endsWith("@sailpoint.com"));
}

export function taskIncludedInAdoptionReport(
  task: AdoptionReportTask,
  options: Pick<AdoptionReportOptions, "excludedTaskGids">,
): boolean {
  if (options.excludedTaskGids?.includes(task.taskGid)) {
    return false;
  }
  if (isInternalRequest(task.notes)) {
    return false;
  }
  const type = requestTypeFromNotes(task.notes);
  if (type !== "customer" && type !== "partner") {
    return false;
  }
  if (type === "customer" && sailPointStaffEmailInRequest(task.notes)) {
    return false;
  }
  return true;
}

export function declineBucketForReason(reason: string | null | undefined): DeclineBucket {
  const text = (reason ?? "").trim();
  if (text.includes(MNDA_NOT_SIGNED_REASON) || /mnda/i.test(text)) {
    return "mnda";
  }
  if (text.includes(TOO_MANY_EMAILS_REASON) || /too many email/i.test(text)) {
    return "too_many_emails";
  }
  if (/technical|sailpoint did not|could not|failed/i.test(text)) {
    return "technical";
  }
  return "other";
}

function loginRecordsForTask(
  taskGid: string,
  logins: LoginRecord[],
): LoginRecord[] {
  return logins.filter((record) => record.taskGid === taskGid);
}

function mondayWeekStart(date: string): string {
  const parsed = Date.parse(`${date}T12:00:00.000Z`);
  const day = new Date(parsed).getUTCDay();
  const diff = day === 0 ? -6 : 1 - day;
  const start = new Date(parsed);
  start.setUTCDate(start.getUTCDate() + diff);
  return start.toISOString().slice(0, 10);
}

export function buildAdoptionReport(
  tasks: AdoptionReportTask[],
  logins: LoginRecord[],
  options: AdoptionReportOptions,
): AdoptionReportResult {
  const aliases = options.aliases ?? [];
  const excluded = new Set(options.excludedTaskGids ?? []);
  const preview = new Set(options.previewTaskGids ?? []);
  const done = options.doneStatus.trim().toLowerCase();
  const declined = options.declinedStatus.trim().toLowerCase();
  const now = options.now ?? new Date();
  const coverageWindowMs = 48 * 60 * 60 * 1000;

  const cohortTasks = tasks.filter(
    (task) =>
      taskIncludedInAdoptionReport(task, options) &&
      dateInRange(task.cohortDate, options.from, options.to),
  );

  const byCompany = new Map<string, { tasks: AdoptionReportTask[]; preview: boolean }>();
  for (const task of cohortTasks) {
    const name = customerNameFromNotes(task.notes) || "Unknown company";
    const key = canonicalCompanyKey(name, aliases) || normalizeUsername(name);
    const existing = byCompany.get(key);
    const isPreview = preview.has(task.taskGid);
    if (existing) {
      existing.tasks.push(task);
      existing.preview ||= isPreview;
    } else {
      byCompany.set(key, { tasks: [task], preview: isPreview });
    }
  }

  const companies: CompanyFunnelRow[] = [];
  const weekly = new Map<string, number>();
  const declineReasons: Record<DeclineBucket, number> = {
    mnda: 0,
    too_many_emails: 0,
    technical: 0,
    other: 0,
  };

  let checkedLast48h = 0;
  let activeLoginRecords = 0;
  for (const record of logins) {
    if (record.endedAt) {
      continue;
    }
    activeLoginRecords += 1;
    if (now.getTime() - Date.parse(record.lastCheckedAt) <= coverageWindowMs) {
      checkedLast48h += 1;
    }
  }
  const cohortTasksWithLoginRecord = cohortTasks.filter((task) =>
    logins.some((record) => record.taskGid === task.taskGid),
  ).length;

  for (const [companyKey, group] of byCompany) {
    const displayName =
      group.tasks.map((task) => customerNameFromNotes(task.notes)).find((name) => name.trim()) ??
      companyKey;
    const statuses = group.tasks.map((task) => task.status.trim().toLowerCase());
    const isProvisioned = statuses.some((status) => status === done);
    const isDeclined = statuses.some((status) => status === declined);
    const declineTask = group.tasks.find((task) => task.status.trim().toLowerCase() === declined);
    const bucket = isDeclined ? declineBucketForReason(declineTask?.declineReason) : null;
    if (bucket) {
      declineReasons[bucket] += 1;
    }

    const taskLogins = group.tasks.flatMap((task) => loginRecordsForTask(task.taskGid, logins));
    const anyLogin = taskLogins.some((record) => record.loginDates.length > 0);
    const anyReturned = taskLogins.some((record) => record.loginDates.length >= 2);
    const anyExtended = taskLogins.some((record) => (record.extensionCount ?? 0) > 0);
    const anyExpired = taskLogins.some((record) => record.endReason === "system");
    const anyEnded = taskLogins.some((record) => Boolean(record.endedAt));
    const codeNeverUsed =
      anyEnded &&
      taskLogins.length > 0 &&
      taskLogins.every(
        (record) =>
          record.endedAt &&
          !record.passwordSetAt &&
          record.loginDates.length === 0,
      );
    const missingRecord =
      isProvisioned &&
      group.tasks.some((task) => {
        const records = loginRecordsForTask(task.taskGid, logins);
        return records.length === 0;
      });

    const stillInProgress = isProvisioned && !anyEnded && !anyLogin;

    const activated = anyLogin;
    if (activated) {
      for (const task of group.tasks) {
        const week = mondayWeekStart(task.cohortDate);
        weekly.set(week, (weekly.get(week) ?? 0) + 1);
      }
    }

    companies.push({
      company: displayName,
      preview: group.preview,
      requested: true,
      provisioned: isProvisioned,
      declined: isDeclined,
      declineBucket: bucket,
      activationUnknown: missingRecord && !activated,
      codeNeverUsed,
      activated,
      returned: anyReturned,
      extended: anyExtended,
      expired: anyExpired,
      stillInProgress,
    });
  }

  companies.sort((left, right) => left.company.localeCompare(right.company));

  const totals = {
    companiesRequested: companies.length,
    companiesProvisioned: companies.filter((row) => row.provisioned).length,
    companiesActivated: companies.filter((row) => row.activated).length,
    companiesReturned: companies.filter((row) => row.returned).length,
    companiesDeclined: companies.filter((row) => row.declined).length,
    companiesActivationUnknown: companies.filter((row) => row.activationUnknown).length,
    companiesCodeNeverUsed: companies.filter((row) => row.codeNeverUsed).length,
    companiesExtended: companies.filter((row) => row.extended).length,
    companiesExpired: companies.filter((row) => row.expired).length,
    companiesStillInProgress: companies.filter((row) => row.stillInProgress).length,
  };

  const weeklyTrend = [...weekly.entries()]
    .sort((left, right) => left[0].localeCompare(right[0]))
    .map(([weekStart, companiesActivated]) => ({ weekStart, companiesActivated }));

  return {
    reportDate: options.reportDate,
    periodFrom: options.from,
    periodTo: options.to,
    totals,
    declineReasons,
    weeklyTrend,
    companies,
    coverage: {
      loginRecordsCheckedLast48h: checkedLast48h,
      loginRecordsActive: activeLoginRecords,
      cohortTasks: cohortTasks.length,
      cohortTasksWithLoginRecord,
      returnedIsMinimum: true,
    },
    previewTaskGids: [...preview],
  };
}

export function uniqueEmailsForPersonCount(notes: string): Set<string> {
  const emails = contactEmailsFromNotes(notes);
  return new Set(emails);
}

export function intakeExcludedFromAdoption(notes: string): boolean {
  const intake = intakeFromNotes(notes);
  if (intake.requestType === "internal") {
    return true;
  }
  if (intake.requestType === "customer" && sailPointStaffEmailInRequest(notes)) {
    return true;
  }
  return false;
}