import { z } from "zod";

const isoDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);

/** Query params for the operator HTML report (`GET /api/readonly-account/report`). */
export const operatorReportQuerySchema = z.object({
  from: isoDate,
  to: isoDate,
});

/** @deprecated Leadership report removed; kept for tests that still exercise funnel logic. */
export const adoptionReportQuerySchema = z.object({
  from: isoDate,
  to: isoDate,
  preview: z
    .string()
    .optional()
    .transform((value) =>
      value
        ? value
            .split(",")
            .map((part) => part.trim())
            .filter(Boolean)
        : [],
    ),
});

export const reportScheduleSchema = z.object({
  frequency: z.enum(["off", "weekly", "biweekly", "monthly"]),
  day: z.number().int().min(1).max(28),
  time: z.string().regex(/^([01]\d|2[0-3]):([0-5]\d)$/),
  timeZone: z.string().trim().min(1).max(80),
  startDate: isoDate,
});