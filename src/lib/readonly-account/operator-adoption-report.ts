import {
  customerNameFromNotes,
  requestTypeFromNotes,
  type TestDriveRequestType,
} from "@/lib/readonly-account/asana";
import type { AdoptionReportTask } from "@/lib/readonly-account/adoption-report";
import { EXPIRY_PREFIX, type ExpiryAccount, type ExpiryRecord } from "@/lib/readonly-account/expiry";
import type { LoginRecord } from "@/lib/readonly-account/login-snapshot";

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
  onTenant: boolean;
  test: boolean;
  flags: string[];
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
    withoutExpiryRecord: number;
    implementedWithoutSnapshot: number;
  };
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

export function buildOperatorAdoptionReport(
  tasks: AdoptionReportTask[],
  expiryRecords: ExpiryRecord[],
  logins: LoginRecord[],
  tenantByTask: Map<string, Array<{ accountId: string; identityId?: string }>>,
  options: {
    from: string;
    to: string;
    reportDate: string;
    doneStatus: string;
    excludedTaskGids: string[];
    now?: Date;
  },
): OperatorAdoptionReport {
  const done = options.doneStatus.trim().toLowerCase();
  const excluded = new Set(options.excludedTaskGids);
  const cohortTasks = tasks.filter((task) => dateInRange(task.cohortDate, options.from, options.to));
  const expiryByTask = new Map(expiryRecords.map((record) => [record.taskGid, record]));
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
    const onTenant = (tenantByTask.get(task.taskGid) ?? []).some(
      (entry) => entry.accountId.toLowerCase() === sandboxAccount.toLowerCase(),
    );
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
      onTenant,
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
    if (tenantAccounts.length > 0) {
      for (const tenantAccount of tenantAccounts) {
        upsert(task, {
          account: tenantAccount.accountId,
          signInName: tenantAccount.accountId,
          identityId: tenantAccount.identityId ?? null,
        });
      }
    } else if (task.status.trim().toLowerCase() === done) {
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
      withoutExpiryRecord,
      implementedWithoutSnapshot,
    },
    accounts,
  };
}
