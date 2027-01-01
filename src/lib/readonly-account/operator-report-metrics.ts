import type { OperatorAccountRow } from "@/lib/readonly-account/operator-adoption-report";
import {
  accountActivated,
  isExternalRequestType,
} from "@/lib/readonly-account/operator-report-activation";

export type ActivationByTypeRow = {
  type: string;
  accounts: number;
  activated: number;
  rate_pct: number;
};

export type OperatorLeadershipSummary = {
  accounts: number;
  external: {
    accounts: number;
    customer: number;
    partner: number;
    activated: number;
    activation_pct: number;
    returning: number;
    active_last_7: number;
    active_prior_7: number;
    active_last_7_delta: number;
    expiring_unused: number;
  };
  internal: {
    accounts: number;
    activated: number;
    activation_pct: number;
  };
  activated_total: number;
  unknown_type_accounts: number;
  no_snapshot: number;
  activation_by_type: ActivationByTypeRow[];
};

export function utcDateAddDays(isoDate: string, days: number): string {
  const [y, m, d] = isoDate.split("-").map(Number);
  return new Date(Date.UTC(y, m - 1, d + days)).toISOString().slice(0, 10);
}

function lastSeenUtcDay(row: OperatorAccountRow): string | null {
  const iso = row.lastSeenAt;
  if (!iso?.trim()) {
    return null;
  }
  return iso.slice(0, 10);
}

function activeOnUtcDay(row: OperatorAccountRow, from: string, to: string): boolean {
  if (!accountActivated(row)) {
    return false;
  }
  const day = lastSeenUtcDay(row);
  if (!day) {
    return false;
  }
  return day >= from && day <= to;
}

function activationPct(activated: number, total: number): number {
  if (total <= 0) {
    return 0;
  }
  return Math.round((activated / total) * 1000) / 10;
}

export function buildOperatorLeadershipSummary(
  accounts: OperatorAccountRow[],
  reportDate: string,
): OperatorLeadershipSummary {
  const externalRows = accounts.filter((row) => isExternalRequestType(row.requestType));
  const internalRows = accounts.filter((row) => row.requestType === "internal");
  const externalActivated = externalRows.filter((row) => accountActivated(row));
  const internalActivated = internalRows.filter((row) => accountActivated(row));

  const last7From = utcDateAddDays(reportDate, -6);
  const prior7From = utcDateAddDays(reportDate, -13);
  const prior7To = utcDateAddDays(reportDate, -7);
  const expireThrough = utcDateAddDays(reportDate, 7);

  const externalActiveLast7 = externalRows.filter((row) => activeOnUtcDay(row, last7From, reportDate)).length;
  const externalActivePrior7 = externalRows.filter((row) =>
    activeOnUtcDay(row, prior7From, prior7To),
  ).length;

  const externalReturning = externalRows.filter((row) => (row.eventActiveDays ?? 0) >= 2).length;

  const externalExpiringUnused = externalRows.filter((row) => {
    if (accountActivated(row)) {
      return false;
    }
    const exp = row.expiresAt?.slice(0, 10);
    if (!exp) {
      return false;
    }
    return exp >= reportDate && exp <= expireThrough;
  }).length;

  const typeOrder = ["customer", "partner", "internal", "unknown"];
  const byType = new Map<string, { accounts: number; activated: number }>();
  for (const row of accounts) {
    const bucket = byType.get(row.requestType) ?? { accounts: 0, activated: 0 };
    bucket.accounts += 1;
    if (accountActivated(row)) {
      bucket.activated += 1;
    }
    byType.set(row.requestType, bucket);
  }
  const activation_by_type = [...byType.entries()]
    .map(([type, stats]) => ({
      type,
      accounts: stats.accounts,
      activated: stats.activated,
      rate_pct: activationPct(stats.activated, stats.accounts),
    }))
    .sort(
      (left, right) =>
        typeOrder.indexOf(left.type) - typeOrder.indexOf(right.type) ||
        right.accounts - left.accounts,
    );

  const customer = externalRows.filter((row) => row.requestType === "customer").length;
  const partner = externalRows.filter((row) => row.requestType === "partner").length;

  return {
    accounts: accounts.length,
    external: {
      accounts: externalRows.length,
      customer,
      partner,
      activated: externalActivated.length,
      activation_pct: activationPct(externalActivated.length, externalRows.length),
      returning: externalReturning,
      active_last_7: externalActiveLast7,
      active_prior_7: externalActivePrior7,
      active_last_7_delta: externalActiveLast7 - externalActivePrior7,
      expiring_unused: externalExpiringUnused,
    },
    internal: {
      accounts: internalRows.length,
      activated: internalActivated.length,
      activation_pct: activationPct(internalActivated.length, internalRows.length),
    },
    activated_total: accounts.filter((row) => accountActivated(row)).length,
    unknown_type_accounts: accounts.filter((row) => row.requestType === "unknown").length,
    no_snapshot: accounts.filter((row) => row.flags.includes("no-snapshot")).length,
    activation_by_type,
  };
}