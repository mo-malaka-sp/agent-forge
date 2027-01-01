import { filterSaneLoginDates } from "@/lib/readonly-account/operator-report-display";

export function utcDateAddDays(isoDate: string, days: number): string {
  const [y, m, d] = isoDate.split("-").map(Number);
  return new Date(Date.UTC(y, m - 1, d + days)).toISOString().slice(0, 10);
}

export type OperatorAccountStatus =
  | "Not activated"
  | "Password set"
  | "Active"
  | "Returning"
  | "Expired unused";

export type OperatorMetricsInput = {
  requestType: string;
  periodFrom: string;
  periodTo: string;
  reportDate: string;
  loginDates: string[];
  eventActiveDays: number | null;
  loginEventCount: number | null;
  passwordSet: boolean;
  expiresAt: string | null;
};

export function isExternalRequestType(type: string): boolean {
  return type === "customer" || type === "partner";
}

export function loginDaysInPeriod(loginDates: string[], from: string, to: string): number {
  return filterSaneLoginDates(loginDates).filter((day) => day >= from && day <= to).length;
}

export function distinctLoginDaysInPeriod(input: OperatorMetricsInput): number {
  const fromSnapshot = loginDaysInPeriod(input.loginDates, input.periodFrom, input.periodTo);
  const fromEvents = input.eventActiveDays ?? 0;
  return Math.max(fromSnapshot, fromEvents);
}

/** At least one login in the report period (ISC AUTH or auth-user snapshot days). */
export function activatedInPeriod(input: OperatorMetricsInput): boolean {
  return (
    (input.loginEventCount ?? 0) >= 1 ||
    (input.eventActiveDays ?? 0) >= 1 ||
    loginDaysInPeriod(input.loginDates, input.periodFrom, input.periodTo) >= 1
  );
}

export function returningInPeriod(input: OperatorMetricsInput): boolean {
  return distinctLoginDaysInPeriod(input) >= 2;
}

/** No evidence of login from snapshot cumulative days or ISC in this period. */
export function neverLoggedIn(input: OperatorMetricsInput): boolean {
  return (
    filterSaneLoginDates(input.loginDates).length === 0 &&
    (input.loginEventCount ?? 0) === 0 &&
    (input.eventActiveDays ?? 0) === 0
  );
}

export function expiryUtcDay(expiresAt: string | null | undefined): string | null {
  if (!expiresAt?.trim()) {
    return null;
  }
  return expiresAt.slice(0, 10);
}

export function accountStatus(input: OperatorMetricsInput): OperatorAccountStatus {
  const exp = expiryUtcDay(input.expiresAt);
  if (exp && exp < input.reportDate && neverLoggedIn(input)) {
    return "Expired unused";
  }
  if (returningInPeriod(input)) {
    return "Returning";
  }
  if (activatedInPeriod(input)) {
    return "Active";
  }
  if (input.passwordSet) {
    return "Password set";
  }
  return "Not activated";
}

export type CardMetric =
  | { kind: "count"; value: number; detail?: string }
  | { kind: "na"; reason: string };

export function expiringUnusedExternal(
  rows: OperatorMetricsInput[],
  reportDate: string,
): CardMetric {
  const external = rows.filter((row) => isExternalRequestType(row.requestType));
  if (external.length === 0) {
    return { kind: "count", value: 0, detail: "no external accounts in cohort" };
  }
  const missingExpiry = external.filter((row) => !expiryUtcDay(row.expiresAt)).length;
  if (missingExpiry === external.length) {
    return { kind: "na", reason: "expiry date missing on all external accounts" };
  }
  const expireThrough = utcDateAddDays(reportDate, 7);
  const count = external.filter((row) => {
    if (!neverLoggedIn(row)) {
      return false;
    }
    const exp = expiryUtcDay(row.expiresAt);
    if (!exp) {
      return false;
    }
    return exp >= reportDate && exp <= expireThrough;
  }).length;
  return { kind: "count", value: count };
}

export function expiredUnusedExternal(
  rows: OperatorMetricsInput[],
  reportDate: string,
): CardMetric {
  const external = rows.filter((row) => isExternalRequestType(row.requestType));
  if (external.length === 0) {
    return { kind: "count", value: 0 };
  }
  const withExpiry = external.filter((row) => expiryUtcDay(row.expiresAt));
  if (withExpiry.length === 0) {
    return { kind: "na", reason: "expiry date missing" };
  }
  const count = external.filter((row) => {
    if (!neverLoggedIn(row)) {
      return false;
    }
    const exp = expiryUtcDay(row.expiresAt);
    return Boolean(exp && exp < reportDate);
  }).length;
  return { kind: "count", value: count };
}