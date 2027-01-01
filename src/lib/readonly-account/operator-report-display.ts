/** Shared operator-report date display (legacy table + v2 payload). */

export function filterSaneLoginDates(dates: string[]): string[] {
  return dates.filter((day) => Boolean(day?.trim()) && !day.startsWith("1970-"));
}

export function sanitizeLoginDay(value: string | null | undefined): string | null {
  if (!value?.trim() || value.startsWith("1970-")) {
    return null;
  }
  return value.slice(0, 10);
}

export function sanitizeLastSeenIso(value: string | null | undefined): string | null {
  if (!value?.trim() || value.startsWith("1970-")) {
    return null;
  }
  const ms = Date.parse(value);
  if (!Number.isFinite(ms) || ms < 86_400_000) {
    return null;
  }
  return value;
}

/** Matches pre–Phase D HTML table: `YYYY-MM-DD HH:mm:ss UTC` or em dash. */
export function formatLastSeenDisplay(value: string | null | undefined): string {
  const iso = sanitizeLastSeenIso(value);
  if (!iso) {
    return "—";
  }
  return `${iso.slice(0, 19).replace("T", " ")} UTC`;
}