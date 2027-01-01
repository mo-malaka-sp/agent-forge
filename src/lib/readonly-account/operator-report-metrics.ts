import type { OperatorAccountRow } from "@/lib/readonly-account/operator-adoption-report";
import {
  activatedInPeriod,
  expiredUnusedExternal,
  expiringUnusedExternal,
  isExternalRequestType,
  returningInPeriod,
  utcDateAddDays,
  type CardMetric,
  type OperatorMetricsInput,
} from "@/lib/readonly-account/operator-report-definitions";
import { rowMetricsInput } from "@/lib/readonly-account/operator-report-activation";

export { utcDateAddDays };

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
    activation_main: string;
    activation_pct: number | null;
    returning: number;
    active_last_7: CardMetric;
    active_prior_7: number;
    active_last_7_delta: number | null;
    unused_expiring: CardMetric;
    unused_expired: CardMetric;
  };
  internal: {
    accounts: number;
    activated: number;
    activation_pct: number;
  };
  activated_total: number;
  unknown_type_accounts: number;
  no_snapshot: number;
  missing_expiry: number;
  missing_company: number;
  activation_by_type: ActivationByTypeRow[];
  chart_by_type: ActivationByTypeRow[];
};

function activationPct(activated: number, total: number): number | null {
  if (total <= 0) {
    return null;
  }
  return Math.round((activated / total) * 1000) / 10;
}

function lastSeenUtcDay(row: OperatorAccountRow): string | null {
  const iso = row.lastSeenAt;
  if (!iso?.trim()) {
    return null;
  }
  return iso.slice(0, 10);
}

function activeOnUtcDay(
  row: OperatorAccountRow,
  from: string,
  to: string,
  periodFrom: string,
  periodTo: string,
  reportDate: string,
): boolean {
  const input = rowMetricsInput(
    {
      requestType: row.requestType,
      loginDates: row.loginDates,
      eventActiveDays: row.eventActiveDays,
      loginEventCount: row.loginEventCount,
      passwordSet: row.passwordSet,
      expiresAt: row.expiresAt,
    },
    periodFrom,
    periodTo,
    reportDate,
  );
  if (!activatedInPeriod(input)) {
    return false;
  }
  const day = lastSeenUtcDay(row);
  if (!day) {
    return false;
  }
  return day >= from && day <= to;
}

function toMetricsRows(
  accounts: OperatorAccountRow[],
  periodFrom: string,
  periodTo: string,
  reportDate: string,
): OperatorMetricsInput[] {
  return accounts.map((row) =>
    rowMetricsInput(
      {
        requestType: row.requestType,
        loginDates: row.loginDates,
        eventActiveDays: row.eventActiveDays,
        loginEventCount: row.loginEventCount,
        passwordSet: row.passwordSet,
        expiresAt: row.expiresAt,
      },
      periodFrom,
      periodTo,
      reportDate,
    ),
  );
}

export function buildOperatorLeadershipSummary(
  accounts: OperatorAccountRow[],
  reportDate: string,
  periodFrom: string,
  periodTo: string,
): OperatorLeadershipSummary {
  const metricRows = toMetricsRows(accounts, periodFrom, periodTo, reportDate);
  const externalRows = accounts.filter((row) => isExternalRequestType(row.requestType));
  const internalRows = accounts.filter((row) => row.requestType === "internal");
  const externalActivated = externalRows.filter((row) =>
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
        periodFrom,
        periodTo,
        reportDate,
      ),
    ),
  ).length;

  const last7From = utcDateAddDays(reportDate, -6);
  const prior7From = utcDateAddDays(reportDate, -13);
  const prior7To = utcDateAddDays(reportDate, -7);

  const externalActiveLast7 = externalRows.filter((row) =>
    activeOnUtcDay(row, last7From, reportDate, periodFrom, periodTo, reportDate),
  ).length;
  const externalActivePrior7 = externalRows.filter((row) =>
    activeOnUtcDay(row, prior7From, prior7To, periodFrom, periodTo, reportDate),
  ).length;

  const externalReturning = externalRows.filter((row) =>
    returningInPeriod(
      rowMetricsInput(
        {
          requestType: row.requestType,
          loginDates: row.loginDates,
          eventActiveDays: row.eventActiveDays,
          loginEventCount: row.loginEventCount,
          passwordSet: row.passwordSet,
          expiresAt: row.expiresAt,
        },
        periodFrom,
        periodTo,
        reportDate,
      ),
    ),
  ).length;

  const internalActivated = internalRows.filter((row) =>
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
        periodFrom,
        periodTo,
        reportDate,
      ),
    ),
  ).length;

  const typeOrder = ["customer", "partner", "internal", "unknown"];
  const byType = new Map<string, { accounts: number; activated: number }>();
  for (let index = 0; index < accounts.length; index += 1) {
    const row = accounts[index]!;
    const metrics = metricRows[index]!;
    const bucket = byType.get(row.requestType) ?? { accounts: 0, activated: 0 };
    bucket.accounts += 1;
    if (activatedInPeriod(metrics)) {
      bucket.activated += 1;
    }
    byType.set(row.requestType, bucket);
  }

  const activation_by_type = [...byType.entries()]
    .map(([type, stats]) => ({
      type,
      accounts: stats.accounts,
      activated: stats.activated,
      rate_pct: activationPct(stats.activated, stats.accounts) ?? 0,
    }))
    .sort(
      (left, right) =>
        typeOrder.indexOf(left.type) - typeOrder.indexOf(right.type) ||
        right.accounts - left.accounts,
    );

  const chartTypes = ["customer", "partner", "internal"] as const;
  const chart_by_type = chartTypes.map((type) => {
    const stats = byType.get(type) ?? { accounts: 0, activated: 0 };
    return {
      type,
      accounts: stats.accounts,
      activated: stats.activated,
      rate_pct: activationPct(stats.activated, stats.accounts) ?? 0,
    };
  });

  const customer = externalRows.filter((row) => row.requestType === "customer").length;
  const partner = externalRows.filter((row) => row.requestType === "partner").length;

  const activeLast7Metric: CardMetric =
    externalRows.length === 0
      ? { kind: "na", reason: "no external accounts in cohort" }
      : { kind: "count", value: externalActiveLast7 };

  return {
    accounts: accounts.length,
    external: {
      accounts: externalRows.length,
      customer,
      partner,
      activated: externalActivated,
      activation_main: `${externalActivated} of ${externalRows.length}`,
      activation_pct: activationPct(externalActivated, externalRows.length),
      returning: externalReturning,
      active_last_7: activeLast7Metric,
      active_prior_7: externalActivePrior7,
      active_last_7_delta:
        externalActiveLast7 > 0 || externalActivePrior7 > 0
          ? externalActiveLast7 - externalActivePrior7
          : null,
      unused_expiring: expiringUnusedExternal(metricRows, reportDate),
      unused_expired: expiredUnusedExternal(metricRows, reportDate),
    },
    internal: {
      accounts: internalRows.length,
      activated: internalActivated,
      activation_pct: activationPct(internalActivated, internalRows.length) ?? 0,
    },
    activated_total: accounts.filter((row, index) => activatedInPeriod(metricRows[index]!)).length,
    unknown_type_accounts: accounts.filter((row) => row.requestType === "unknown").length,
    no_snapshot: accounts.filter((row) => row.flags.includes("no-snapshot")).length,
    missing_expiry: accounts.filter((row) => !row.expiresAt?.trim()).length,
    missing_company: accounts.filter((row) => row.company === "—" || !row.company.trim()).length,
    activation_by_type,
    chart_by_type,
  };
}