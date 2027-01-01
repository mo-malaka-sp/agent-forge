/** Unified operator adoption: ISC activity in the report period (not auth snapshot login days). */

export function accountActivated(input: {
  eventActiveDays: number | null;
  loginEventCount: number | null;
}): boolean {
  return (input.eventActiveDays ?? 0) >= 1 || (input.loginEventCount ?? 0) >= 1;
}

export function isExternalRequestType(type: string): boolean {
  return type === "customer" || type === "partner";
}

export function isClassifiedRequestType(type: string): boolean {
  return type === "internal" || isExternalRequestType(type);
}