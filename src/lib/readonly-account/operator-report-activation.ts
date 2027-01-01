import {
  activatedInPeriod,
  isExternalRequestType,
  type OperatorMetricsInput,
} from "@/lib/readonly-account/operator-report-definitions";

export { activatedInPeriod, isExternalRequestType };

/** @deprecated Use activatedInPeriod with full metrics input. */
export function accountActivated(input: {
  eventActiveDays: number | null;
  loginEventCount: number | null;
  loginDates?: string[];
  periodFrom?: string;
  periodTo?: string;
}): boolean {
  return activatedInPeriod({
    requestType: "internal",
    periodFrom: input.periodFrom ?? "1970-01-01",
    periodTo: input.periodTo ?? "2099-12-31",
    reportDate: input.periodTo ?? "2099-12-31",
    loginDates: input.loginDates ?? [],
    eventActiveDays: input.eventActiveDays,
    loginEventCount: input.loginEventCount,
    passwordSet: false,
    expiresAt: null,
  });
}

export function isClassifiedRequestType(type: string): boolean {
  return type === "internal" || isExternalRequestType(type);
}

export function rowMetricsInput(
  row: {
    requestType: string;
    loginDates: string[];
    eventActiveDays: number | null;
    loginEventCount: number | null;
    passwordSet: boolean;
    expiresAt: string | null;
  },
  periodFrom: string,
  periodTo: string,
  reportDate: string,
): OperatorMetricsInput {
  return {
    requestType: row.requestType,
    periodFrom,
    periodTo,
    reportDate,
    loginDates: row.loginDates,
    eventActiveDays: row.eventActiveDays,
    loginEventCount: row.loginEventCount,
    passwordSet: row.passwordSet,
    expiresAt: row.expiresAt,
  };
}