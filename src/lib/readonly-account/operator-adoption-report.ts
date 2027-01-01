import {
  customerNameFromNotes,
  requestTypeFromNotes,
  requesterDisplayName,
  sandboxAccountsFromNotes,
  slackUserIdFromTask,
  type TestDriveRequestType,
} from "@/lib/readonly-account/asana";
import {
  activatedInPeriod,
  rowMetricsInput,
} from "@/lib/readonly-account/operator-report-activation";
import { accountStatus } from "@/lib/readonly-account/operator-report-definitions";
import type { AdoptionReportTask } from "@/lib/readonly-account/adoption-report";
import type { OperatorAccountStatus } from "@/lib/readonly-account/operator-report-definitions";
import { EXPIRY_PREFIX, type ExpiryAccount, type ExpiryRecord } from "@/lib/readonly-account/expiry";
import type { IdentityActivityRecord } from "@/lib/readonly-account/identity-activity";
import type { LoginRecord } from "@/lib/readonly-account/login-snapshot";
import {
  filterSaneLoginDates,
  sanitizeLastSeenIso,
} from "@/lib/readonly-account/operator-report-display";
import { isSandboxExcluded, normalizeSandboxAccount } from "@/lib/readonly-account/report-exclusions";

export type TenantAccountMeta = {
  taskGid: string;
  createdAt: string | null;
};

export type OperatorAccountRow = {
  taskGid: string;
  cohortDate: string;
  company: string;
  requestType: TestDriveRequestType | "unknown";
  asanaStatus: string;
  sandboxAccount: string;
  identityId: string | null;
  loginDates: string[];
  loginDateCount: number;
  lastLoginDate: string | null;
  accountStatus: OperatorAccountStatus;
  lastSeenAt: string | null;
  /** Distinct UTC days with AUTH login-like events (ISC search), when collected. */
  eventActiveDays: number | null;
  loginEventCount: number | null;
  sessionCount: number | null;
  passwordSet: boolean;
  lastSnapshotAt: string | null;
  extensionCount: number;
  expiresAt: string | null;
  endedAt: string | null;
  accountCreatedAt: string | null;
  onTenant: boolean;
  requester: string;
  requesterSlackUserId: string | null;
  flags: string[];
};

export type OperatorAsanaLinks = {
  workspaceGid: string;
  projectGid: string;
};

export type OperatorAdoptionReport = {
  reportDate: string;
  periodFrom: string;
  periodTo: string;
  totals: {
    accounts: number;
    implemented: number;
    activated: number;
    noSnapshot: number;
    onTenantOnly: number;
  };
  reconciliation: {
    tenantAccountsInPeriod: number;
    tenantAccountCount: number;
    tenantLinkedToTaskCount: number;
    tenantScanError?: string;
    loginSnapshotRecords: number;
    withoutExpiryRecord: number;
    implementedWithoutSnapshot: number;
    excludedSandboxRows: number;
    unknownTypeAccounts: number;
    missingExpiryAccounts: number;
    missingCompanyAccounts: number;
    excludedByCohortAccountRows: number;
  };
  asanaLinks: OperatorAsanaLinks | null;
  slackWorkspaceHost: string;
  accounts: OperatorAccountRow[];
};

function dateInRange(date: string, from: string, to: string): boolean {
  return date >= from && date <= to;
}

function accountNamesForTask(
  task: AdoptionReportTask,
  expiry: ExpiryRecord | undefined,
  tenantByTask: Map<string, Array<{ accountId: string }>>,
  done: string,
): string[] {
  const names = new Set<string>();
  if (expiry) {
    for (const account of expiry.accounts) {
      const name = (account.signInName || account.account).trim();
      if (name) {
        names.add(name);
      }
    }
    return [...names];
  }
  for (const name of sandboxAccountsFromNotes(task.notes)) {
    names.add(name);
  }
  if (task.sandboxFromField) {
    names.add(task.sandboxFromField);
  }
  for (const tenantAccount of tenantByTask.get(task.taskGid) ?? []) {
    names.add(tenantAccount.accountId);
  }
  if (names.size === 0 && task.status.trim().toLowerCase() === done) {
    names.add("(unknown account)");
  }
  return [...names];
}

function countAccountRowsOutsideCohort(
  tasks: AdoptionReportTask[],
  expiryByTask: Map<string, ExpiryRecord>,
  tenantByTask: Map<string, Array<{ accountId: string }>>,
  from: string,
  to: string,
  done: string,
  excludedSandboxes: Set<string>,
): number {
  let count = 0;
  for (const task of tasks) {
    if (dateInRange(task.cohortDate, from, to)) {
      continue;
    }
    const expiry = expiryByTask.get(task.taskGid);
    for (const name of accountNamesForTask(task, expiry, tenantByTask, done)) {
      if (!isSandboxExcluded(name, excludedSandboxes)) {
        count += 1;
      }
    }
  }
  return count;
}

function accountKey(taskGid: string, sandboxAccount: string): string {
  return `${taskGid}#${sandboxAccount.trim().toLowerCase()}`;
}

function activityFor(
  activities: IdentityActivityRecord[],
  taskGid: string,
  sandboxAccount: string,
  periodFrom: string,
  periodTo: string,
): IdentityActivityRecord | undefined {
  const user = loginUsernameKey(sandboxAccount);
  const matches = activities.filter(
    (record) =>
      loginUsernameKey(record.username) === user &&
      record.periodFrom === periodFrom &&
      record.periodTo === periodTo,
  );
  if (matches.length === 0) {
    return undefined;
  }
  const exact = matches.find((record) => record.taskGid === taskGid);
  if (exact) {
    return exact;
  }
  return matches.sort((left, right) => right.collectedAt.localeCompare(left.collectedAt))[0];
}

function loginUsernameKey(sandboxAccount: string): string {
  return normalizeSandboxAccount(sandboxAccount) || sandboxAccount.trim().toLowerCase();
}

function loginFor(
  logins: LoginRecord[],
  taskGid: string,
  sandboxAccount: string,
): LoginRecord | undefined {
  const user = loginUsernameKey(sandboxAccount);
  const matches = logins.filter((record) => loginUsernameKey(record.username) === user);
  if (matches.length === 0) {
    return undefined;
  }
  return matches.sort((left, right) => {
    const byLoginDays = right.loginDates.length - left.loginDates.length;
    if (byLoginDays !== 0) {
      return byLoginDays;
    }
    const bySeen = (right.lastSeenAt ?? "").localeCompare(left.lastSeenAt ?? "");
    if (bySeen !== 0) {
      return bySeen;
    }
    const leftExact = left.taskGid === taskGid ? 1 : 0;
    const rightExact = right.taskGid === taskGid ? 1 : 0;
    if (rightExact !== leftExact) {
      return rightExact - leftExact;
    }
    return right.lastCheckedAt.localeCompare(left.lastCheckedAt);
  })[0];
}

function flagsFor(input: {
  implemented: boolean;
  login: LoginRecord | undefined;
  onTenant: boolean;
  ended: boolean;
  passwordSet: boolean;
  activated: boolean;
}): string[] {
  const flags: string[] = [];
  if (!input.implemented) {
    flags.push("not-implemented");
  }
  if (input.implemented && !input.login) {
    flags.push("no-snapshot");
  }
  if (input.onTenant && !input.login && input.implemented) {
    flags.push("tenant-only");
  }
  if (input.activated) {
    flags.push("activated");
  } else if (input.passwordSet && input.implemented) {
    flags.push("password-only");
  }
  if (input.ended) {
    flags.push("ended");
  }
  return flags;
}

function requesterFields(
  task: AdoptionReportTask,
  expiry: ExpiryRecord | undefined,
  slackNames: Map<string, string>,
): { requester: string; requesterSlackUserId: string | null } {
  const slackUserId = slackUserIdFromTask(task, expiry);
  const fromAsana = requesterDisplayName(task.notes, task.submitterName ?? "");
  const fromSlack = slackUserId ? slackNames.get(slackUserId) ?? "" : "";
  const requester = fromAsana || fromSlack || slackUserId || "—";
  return { requester, requesterSlackUserId: slackUserId || null };
}

function accountCreatedAtFor(
  sandboxAccount: string,
  task: AdoptionReportTask,
  expiry: ExpiryRecord | undefined,
  tenantByAccountId: Map<string, TenantAccountMeta>,
  implemented: boolean,
): string | null {
  if (sandboxAccount !== "(unknown account)") {
    const fromTenant = tenantByAccountId.get(loginUsernameKey(sandboxAccount))?.createdAt;
    if (fromTenant) {
      return fromTenant;
    }
  }
  if (expiry?.createdAt) {
    return expiry.createdAt.slice(0, 10);
  }
  if (implemented) {
    return task.cohortDate;
  }
  return null;
}

export function buildOperatorAdoptionReport(
  tasks: AdoptionReportTask[],
  expiryRecords: ExpiryRecord[],
  logins: LoginRecord[],
  tenantByTask: Map<string, Array<{ accountId: string; createdAt?: string | null; identityId?: string }>>,
  activities: IdentityActivityRecord[],
  options: {
    from: string;
    to: string;
    reportDate: string;
    doneStatus: string;
    excludedSandboxes?: Set<string>;
    now?: Date;
    asanaLinks?: OperatorAsanaLinks | null;
    slackDisplayNames?: Map<string, string>;
    slackWorkspaceHost?: string;
    tenantByAccountId?: Map<string, TenantAccountMeta>;
    loginSnapshotRecordCount?: number;
    tenantScan?: { accountCount: number; linkedTaskCount: number; error?: string };
  },
): OperatorAdoptionReport {
  const done = options.doneStatus.trim().toLowerCase();
  const excludedSandboxes = options.excludedSandboxes ?? new Set<string>();
  const cohortTasks = tasks.filter((task) => dateInRange(task.cohortDate, options.from, options.to));
  const expiryByTask = new Map(expiryRecords.map((record) => [record.taskGid, record]));
  const tenantByAccountId = options.tenantByAccountId ?? new Map<string, TenantAccountMeta>();
  const slackNames = options.slackDisplayNames ?? new Map<string, string>();
  const rows = new Map<string, OperatorAccountRow>();

  const upsert = (
    task: AdoptionReportTask,
    account: Pick<ExpiryAccount, "account" | "signInName" | "identityId"> | { account: string; identityId?: string | null },
  ) => {
    const sandboxAccount = ("signInName" in account && account.signInName) ? account.signInName.trim() : account.account.trim();
    if (!sandboxAccount) {
      return;
    }
    const key = accountKey(task.taskGid, sandboxAccount);
    const login = loginFor(logins, task.taskGid, sandboxAccount);
    const implemented = task.status.trim().toLowerCase() === done;
    const requestType: TestDriveRequestType | "unknown" =
      task.requestType ?? requestTypeFromNotes(task.notes) ?? "unknown";
    const company = customerNameFromNotes(task.notes) || "—";
    const sandboxKey = loginUsernameKey(sandboxAccount);
    const taskTenant = tenantByTask.get(task.taskGid) ?? [];
    const onTenant =
      Boolean(tenantByAccountId.get(sandboxKey)) ||
      taskTenant.some((entry) => entry.accountId.toLowerCase() === sandboxKey) ||
      (sandboxAccount === "(unknown account)" && taskTenant.length > 0);
    const passwordSet = Boolean(login?.passwordSetAt);
    const loginDates = filterSaneLoginDates(login?.loginDates ?? []);
    const activity = activityFor(activities, task.taskGid, sandboxAccount, options.from, options.to);
    const expiry = expiryByTask.get(task.taskGid);
    const expiryAccount = expiry?.accounts.find(
      (entry) =>
        entry.account.toLowerCase() === sandboxAccount.toLowerCase() ||
        entry.signInName.toLowerCase() === sandboxAccount.toLowerCase(),
    );
    const metrics = rowMetricsInput(
      {
        requestType,
        loginDates,
        eventActiveDays: activity?.distinctActiveDays ?? null,
        loginEventCount: activity?.loginEventCount ?? null,
        passwordSet,
        expiresAt: expiryAccount?.expiresAt ?? null,
      },
      options.from,
      options.to,
      options.reportDate,
    );
    const activated = activatedInPeriod(metrics);
    const status = accountStatus(metrics);
    rows.set(key, {
      taskGid: task.taskGid,
      cohortDate: task.cohortDate,
      company,
      requestType,
      asanaStatus: task.status,
      sandboxAccount,
      identityId: login?.identityId ?? account.identityId ?? null,
      loginDates,
      loginDateCount: loginDates.length,
      accountStatus: status,
      lastLoginDate: loginDates.length > 0 ? loginDates[loginDates.length - 1]! : null,
      lastSeenAt: sanitizeLastSeenIso(activity?.lastSeenAt ?? login?.lastSeenAt ?? null),
      eventActiveDays: activity?.distinctActiveDays ?? null,
      loginEventCount: activity?.loginEventCount ?? null,
      sessionCount: activity?.sessionCount ?? null,
      passwordSet,
      lastSnapshotAt: login?.lastCheckedAt ?? null,
      extensionCount: login?.extensionCount ?? expiry?.extensionCount ?? 0,
      expiresAt: expiryAccount?.expiresAt ?? null,
      endedAt: login?.endedAt ?? null,
      accountCreatedAt: accountCreatedAtFor(sandboxAccount, task, expiry, tenantByAccountId, implemented),
      onTenant,
      ...requesterFields(task, expiry, slackNames),
      flags: flagsFor({
        implemented,
        login,
        onTenant,
        ended: Boolean(login?.endedAt),
        passwordSet,
        activated,
      }),
    });
  };

  for (const task of cohortTasks) {
    const expiry = expiryByTask.get(task.taskGid);
    if (expiry) {
      for (const account of expiry.accounts) {
        upsert(task, account);
      }
      continue;
    }
    const tenantAccounts = tenantByTask.get(task.taskGid) ?? [];
    const sandboxNames = new Set<string>();
    for (const name of sandboxAccountsFromNotes(task.notes)) {
      sandboxNames.add(name);
    }
    if (task.sandboxFromField) {
      sandboxNames.add(task.sandboxFromField);
    }
    for (const tenantAccount of tenantAccounts) {
      sandboxNames.add(tenantAccount.accountId);
    }
    if (sandboxNames.size > 0) {
      for (const name of sandboxNames) {
        const tenantAccount = tenantAccounts.find((entry) => entry.accountId.toLowerCase() === name.toLowerCase());
        upsert(task, {
          account: name,
          signInName: name,
          identityId: tenantAccount?.identityId ?? null,
        });
      }
      continue;
    }
    if (task.status.trim().toLowerCase() === done) {
      upsert(task, { account: "(unknown account)", identityId: null });
    }
  }

  const allRows = [...rows.values()].sort((left, right) => {
    const leftCreated = left.accountCreatedAt ?? left.cohortDate;
    const rightCreated = right.accountCreatedAt ?? right.cohortDate;
    return (
      leftCreated.localeCompare(rightCreated) ||
      left.sandboxAccount.localeCompare(right.sandboxAccount)
    );
  });
  const excludedFromReport = allRows.filter((row) => isSandboxExcluded(row.sandboxAccount, excludedSandboxes)).length;
  const accounts = allRows.filter((row) => !isSandboxExcluded(row.sandboxAccount, excludedSandboxes));

  let withoutExpiryRecord = 0;
  for (const task of cohortTasks) {
    if (task.status.trim().toLowerCase() !== done) {
      continue;
    }
    if (!expiryByTask.has(task.taskGid) && (tenantByTask.get(task.taskGid)?.length ?? 0) > 0) {
      withoutExpiryRecord += 1;
    }
  }

  const implementedWithoutSnapshot = accounts.filter(
    (row) => row.asanaStatus.trim().toLowerCase() === done && row.flags.includes("no-snapshot"),
  ).length;

  return {
    reportDate: options.reportDate,
    periodFrom: options.from,
    periodTo: options.to,
    totals: {
      accounts: accounts.length,
      implemented: accounts.filter((row) => row.asanaStatus.trim().toLowerCase() === done).length,
      activated: accounts.filter((row) =>
        activatedInPeriod(
          rowMetricsInput(
            {
              requestType: row.requestType,
              loginDates: row.loginDates,
              eventActiveDays: row.eventActiveDays,
              loginEventCount: row.loginEventCount,
              passwordSet: row.passwordSet,
              expiresAt: row.expiresAt,
            },
            options.from,
            options.to,
            options.reportDate,
          ),
        ),
      ).length,
      noSnapshot: accounts.filter((row) => row.flags.includes("no-snapshot")).length,
      onTenantOnly: accounts.filter((row) => row.flags.includes("tenant-only")).length,
    },
    reconciliation: {
      tenantAccountsInPeriod: [...tenantByTask.keys()].filter((taskGid) =>
        cohortTasks.some((task) => task.taskGid === taskGid),
      ).length,
      tenantAccountCount: options.tenantScan?.accountCount ?? [...tenantByTask.values()].reduce((sum, list) => sum + list.length, 0),
      tenantLinkedToTaskCount: options.tenantScan?.linkedTaskCount ?? 0,
      tenantScanError: options.tenantScan?.error,
      loginSnapshotRecords: options.loginSnapshotRecordCount ?? 0,
      withoutExpiryRecord,
      implementedWithoutSnapshot,
      excludedSandboxRows: excludedFromReport,
      unknownTypeAccounts: accounts.filter((row) => row.requestType === "unknown").length,
      missingExpiryAccounts: accounts.filter((row) => !row.expiresAt?.trim()).length,
      missingCompanyAccounts: accounts.filter((row) => row.company === "—" || !row.company.trim()).length,
      excludedByCohortAccountRows: countAccountRowsOutsideCohort(
        tasks,
        expiryByTask,
        tenantByTask,
        options.from,
        options.to,
        done,
        excludedSandboxes,
      ),
    },
    asanaLinks: options.asanaLinks ?? null,
    slackWorkspaceHost: options.slackWorkspaceHost ?? "sailpoint.slack.com",
    accounts,
  };
}
