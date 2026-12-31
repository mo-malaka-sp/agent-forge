import type { SafPocStore } from "@/lib/saf-poc/storage";

export const REPORT_SCHEDULE_KEY = "READONLY_REPORT_SCHEDULE";
export const REPORT_RUN_PREFIX = "READONLY_REPORT_RUN#";

export type ReportFrequency = "off" | "weekly" | "biweekly" | "monthly";

export type ReportSchedule = {
  frequency: ReportFrequency;
  /** 1–7 Monday=1 … Sunday=7 for weekly/biweekly; 1–28 for monthly. */
  day: number;
  /** 24h HH:MM */
  time: string;
  timeZone: string;
  /** YYYY-MM-DD anchor for biweekly periods */
  startDate: string;
};

export type ReportRunRecord = {
  periodId: string;
  periodFrom: string;
  periodTo: string;
  status: "claimed" | "sent" | "failed";
  attempts: number;
  lastError?: string;
  totals?: {
    companiesRequested?: number;
    companiesActivated?: number;
    accounts?: number;
    activated?: number;
  };
};

export function reportScheduleEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.READONLY_REPORT_SCHEDULE_ENABLED === "true";
}

export function defaultReportSchedule(): ReportSchedule {
  return {
    frequency: "off",
    day: 1,
    time: "09:00",
    timeZone: "America/Chicago",
    startDate: "2026-01-01",
  };
}

function parseTimeHm(value: string): { hour: number; minute: number } | null {
  const match = /^([01]\d|2[0-3]):([0-5]\d)$/.exec(value.trim());
  if (!match) {
    return null;
  }
  return { hour: Number(match[1]), minute: Number(match[2]) };
}

function zonedParts(date: Date, timeZone: string): { y: number; m: number; d: number; hour: number; minute: number } {
  const formatter = new Intl.DateTimeFormat("en-US", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  });
  const parts = formatter.formatToParts(date);
  const pick = (type: string) => Number(parts.find((part) => part.type === type)?.value ?? "0");
  return {
    y: pick("year"),
    m: pick("month"),
    d: pick("day"),
    hour: pick("hour"),
    minute: pick("minute"),
  };
}

function isoDate(y: number, m: number, d: number): string {
  return `${y}-${String(m).padStart(2, "0")}-${String(d).padStart(2, "0")}`;
}

function mondayWeekStartFromParts(y: number, m: number, d: number): string {
  const utc = new Date(Date.UTC(y, m - 1, d, 12));
  const day = utc.getUTCDay();
  const diff = day === 0 ? -6 : 1 - day;
  utc.setUTCDate(utc.getUTCDate() + diff);
  return utc.toISOString().slice(0, 10);
}

export type DueReportPeriod = {
  periodId: string;
  from: string;
  to: string;
};

export function dueReportPeriod(schedule: ReportSchedule, now: Date): DueReportPeriod | null {
  if (schedule.frequency === "off") {
    return null;
  }
  const hm = parseTimeHm(schedule.time);
  if (!hm) {
    return null;
  }
  const z = zonedParts(now, schedule.timeZone);
  const weekday = new Date(Date.UTC(z.y, z.m - 1, z.d, 12)).getUTCDay();
  const weekdayMon1 = weekday === 0 ? 7 : weekday;
  if (z.hour < hm.hour || (z.hour === hm.hour && z.minute < hm.minute)) {
    return null;
  }

  if (schedule.frequency === "monthly") {
    if (z.d !== schedule.day) {
      return null;
    }
    const end = new Date(Date.UTC(z.y, z.m - 1, 1, 12));
    end.setUTCDate(0);
    const from = isoDate(end.getUTCFullYear(), end.getUTCMonth() + 1, 1);
    const to = isoDate(end.getUTCFullYear(), end.getUTCMonth() + 1, end.getUTCDate());
    return { periodId: `monthly:${from}:${to}`, from, to };
  }

  if (schedule.frequency === "weekly") {
    if (weekdayMon1 !== schedule.day) {
      return null;
    }
    const end = new Date(Date.UTC(z.y, z.m - 1, z.d, 12));
    end.setUTCDate(end.getUTCDate() - 7);
    const start = new Date(Date.UTC(z.y, z.m - 1, z.d, 12));
    start.setUTCDate(start.getUTCDate() - (weekdayMon1 - 1) - 7);
    const endSunday = new Date(start);
    endSunday.setUTCDate(start.getUTCDate() + 6);
    const from = start.toISOString().slice(0, 10);
    const to = endSunday.toISOString().slice(0, 10);
    return { periodId: `weekly:${from}:${to}`, from, to };
  }

  if (schedule.frequency === "biweekly") {
    if (weekdayMon1 !== schedule.day) {
      return null;
    }
    const anchor = Date.parse(`${schedule.startDate}T12:00:00.000Z`);
    const thisMonday = mondayWeekStartFromParts(z.y, z.m, z.d);
    const weeks = Math.floor(
      (Date.parse(`${thisMonday}T12:00:00.000Z`) - anchor) / (7 * 24 * 60 * 60 * 1000),
    );
    if (weeks < 0 || weeks % 2 !== 0) {
      return null;
    }
    const endMonday = thisMonday;
    const start = new Date(Date.parse(`${endMonday}T12:00:00.000Z`));
    start.setUTCDate(start.getUTCDate() - 14);
    const end = new Date(Date.parse(`${endMonday}T12:00:00.000Z`));
    end.setUTCDate(end.getUTCDate() - 1);
    const from = start.toISOString().slice(0, 10);
    const to = end.toISOString().slice(0, 10);
    return { periodId: `biweekly:${from}:${to}`, from, to };
  }

  return null;
}

export function reportRunKey(periodId: string): string {
  return `${REPORT_RUN_PREFIX}${periodId}`;
}

export async function loadReportSchedule(store: SafPocStore): Promise<ReportSchedule> {
  return (await store.get<ReportSchedule>(REPORT_SCHEDULE_KEY)) ?? defaultReportSchedule();
}

export async function claimReportRun(
  store: SafPocStore,
  period: DueReportPeriod,
): Promise<boolean> {
  const key = reportRunKey(period.periodId);
  const created = await store.create<ReportRunRecord>(key, {
    periodId: period.periodId,
    periodFrom: period.from,
    periodTo: period.to,
    status: "claimed",
    attempts: 1,
  });
  if (created) {
    return true;
  }
  const existing = await store.get<ReportRunRecord>(key);
  if (existing?.status === "sent") {
    return false;
  }
  if (existing && existing.attempts >= 3) {
    return false;
  }
  await store.put<ReportRunRecord>(key, {
    periodId: period.periodId,
    periodFrom: period.from,
    periodTo: period.to,
    status: "claimed",
    attempts: (existing?.attempts ?? 0) + 1,
    lastError: existing?.lastError,
  });
  return true;
}