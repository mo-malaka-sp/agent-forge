import {
  customerNameFromNotes,
  requestTypeFromNotes,
  requesterNameFromNotes,
  sandboxAccountsFromNotes,
  type TestDriveRequestType,
} from "@/lib/readonly-account/asana";
import { slackUserIdFromNotes } from "@/lib/readonly-account/slack-dm";
import type { AdoptionReportTask } from "@/lib/readonly-account/adoption-report";
import { EXPIRY_PREFIX, type ExpiryAccount, type ExpiryRecord } from "@/lib/readonly-account/expiry";
import type { LoginRecord } from "@/lib/readonly-account/login-snapshot";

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
  loginDateCount: number;
  lastLoginDate: string | null;
  passwordSet: boolean;
  lastSnapshotAt: string | null;
  extensionCount: number;
  expiresAt: string | null;
  endedAt: string | null;
  accountCreatedAt: string | null;
  onTenant: boolean;
  requester: string;
  test: boolean;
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
    testAccounts: number;
  };
  reconciliation: {
    tenantAccountsInPeriod: number;
    tenantAccountCount: number;
    tenantLinkedToTaskCount: number;
    tenantScanError?: string;
    withoutExpiryRecord: number;
    implementedWithoutSnapshot: number;
  };
  asanaLinks: OperatorAsanaLinks | null;
  accounts: OperatorAccountRow[];
};

function dateInRange(date: string, from: string, to: string): boolean {
  return date >= from && date <= to;
}

function accountKey(taskGid: string, sandboxAccount: string): string {
  return `${taskGid}#${sandboxAccount.trim().toLowerCase()}`;
}

function loginFor(
  logins: LoginRecord[],
  taskGid: string,
  sandboxAccount: string,
): LoginRecord | undefined {
  const user = sandboxAccount.trim().toLowerCase();
  return logins.find(
    (record) => record.taskGid === taskGid && record.username.trim().toLowerCase() === user,
  );
}

function flagsFor(input: {
  implemented: boolean;
  login: LoginRecord | undefined;
  onTenant: boolean;
  test: boolean;
  ended: boolean;
  passwordSet: boolean;
  activated: boolean;
}): string[] {
  const flags: string[] = [];
  if (input.test) {
    flags.push("test");
  }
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

function requesterLabel(
  task: AdoptionReportTask,
  expiry: ExpiryRecord | undefined,
  slackNames: Map<string, string>,
): string {
  const fromNotes = requesterNameFromNotes(task.notes);
  if (fromNotes) {
    return fromNotes;
  }
  const slackUserId = slackUserIdFromNotes(task.notes) || expiry?.slackUserId?.trim() || "";
  if (!slackUserId) {
    return "—";
  }
  return slackNames.get(slackUserId) ?? slackUserId;
}

function accountCreatedAtFor(
  sandboxAccount: string,
  task: AdoptionReportTask,
  expiry: ExpiryRecord | undefined,
  tenantByAccountId: Map<string, TenantAccountMeta>,
  implemented: boolean,
): string | null {
  if (sandboxAccount !== "(unknown account)") {
    const fromTenant = tenantByAccountId.get(sandboxAccount.trim().toLowerCase())?.createdAt;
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
  options: {
    from: string;
    to: string;
    reportDate: string;
    doneStatus: string;
    excludedTaskGids: string[];
    now?: Date;
    asanaLinks?: OperatorAsanaLinks | null;
    slackDisplayNames?: Map<string, string>;
    tenantByAccountId?: Map<string, TenantAccountMeta>;
    tenantScan?: { accountCount: number; linkedTaskCount: number; error?: string };
  },
): OperatorAdoptionReport {
  const done = options.doneStatus.trim().toLowerCase();
  const excluded = new Set(options.excludedTaskGids);
  const cohortTasks = tasks.filter((task) => dateInRange(task.cohortDate, options.from, options.to));
  const expiryByTask = new Map(expiryRecords.map((record) => [record.taskGid, record]));
  const slackNames = options.slackDisplayNames ?? new Map<string, string>();
  const tenantByAccountId = options.tenantByAccountId ?? new Map<string, TenantAccountMeta>();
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
    const requestType = requestTypeFromNotes(task.notes) ?? "unknown";
    const company = customerNameFromNotes(task.notes) || "—";
    const sandboxKey = sandboxAccount.toLowerCase();
    const taskTenant = tenantByTask.get(task.taskGid) ?? [];
    const onTenant =
      Boolean(tenantByAccountId.get(sandboxKey)) ||
      taskTenant.some((entry) => entry.accountId.toLowerCase() === sandboxKey) ||
      (sandboxAccount === "(unknown account)" && taskTenant.length > 0);
    const passwordSet = Boolean(login?.passwordSetAt);
    const loginDates = login?.loginDates ?? [];
    const activated = loginDates.length > 0;
    const test = excluded.has(task.taskGid);
    const expiry = expiryByTask.get(task.taskGid);
    const expiryAccount = expiry?.accounts.find(
      (entry) =>
        entry.account.toLowerCase() === sandboxAccount.toLowerCase() ||
        entry.signInName.toLowerCase() === sandboxAccount.toLowerCase(),
    );
    rows.set(key, {
      taskGid: task.taskGid,
      cohortDate: task.cohortDate,
      company,
      requestType,
      asanaStatus: task.status,
      sandboxAccount,
      identityId: account.identityId ?? login?.identityId ?? null,
      loginDateCount: loginDates.length,
      lastLoginDate: loginDates.length > 0 ? loginDates[loginDates.length - 1]! : null,
      passwordSet,
      lastSnapshotAt: login?.lastCheckedAt ?? null,
      extensionCount: login?.extensionCount ?? expiry?.extensionCount ?? 0,
      expiresAt: expiryAccount?.expiresAt ?? null,
      endedAt: login?.endedAt ?? null,
      accountCreatedAt: accountCreatedAtFor(sandboxAccount, task, expiry, tenantByAccountId, implemented),
      onTenant,
      requester: requesterLabel(task, expiry, slackNames),
      test,
      flags: flagsFor({
        implemented,
        login,
        onTenant,
        test,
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

  const accounts = [...rows.values()].sort((left, right) =>
    left.cohortDate.localeCompare(right.cohortDate) || left.sandboxAccount.localeCompare(right.sandboxAccount),
  );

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
      activated: accounts.filter((row) => row.flags.includes("activated")).length,
      noSnapshot: accounts.filter((row) => row.flags.includes("no-snapshot")).length,
      onTenantOnly: accounts.filter((row) => row.flags.includes("tenant-only")).length,
      testAccounts: accounts.filter((row) => row.test).length,
    },
    reconciliation: {
      tenantAccountsInPeriod: [...tenantByTask.keys()].filter((taskGid) =>
        cohortTasks.some((task) => task.taskGid === taskGid),
      ).length,
      tenantAccountCount: options.tenantScan?.accountCount ?? [...tenantByTask.values()].reduce((sum, list) => sum + list.length, 0),
      tenantLinkedToTaskCount: options.tenantScan?.linkedTaskCount ?? 0,
      tenantScanError: options.tenantScan?.error,
      withoutExpiryRecord,
      implementedWithoutSnapshot,
    },
    asanaLinks: options.asanaLinks ?? null,
    accounts,
  };
}
