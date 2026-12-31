import { sailPointClientForDesk } from "@/lib/readonly-account/asana-desk";
import {
  identityIdForSandboxSignIn,
  TESTDRIVE_TESTMAIL_SUFFIX,
} from "@/lib/readonly-account/login-snapshot";

type IscClient = ReturnType<typeof sailPointClientForDesk>;

export const ACTIVITY_SNAPSHOT_PREFIX = "READONLY_ACTIVITY#";
export const ACTIVITY_SEARCH_PAGE_SIZE = 250;
export const ACTIVITY_SEARCH_MAX_PAGES = 4;
export const DEFAULT_SESSION_GAP_MINUTES = 30;

export type IdentityActivityRecord = {
  taskGid: string;
  username: string;
  identityId: string;
  periodFrom: string;
  periodTo: string;
  loginEventCount: number;
  authEventCount: number;
  sessionCount: number;
  distinctActiveDays: number;
  lastSeenAt: string | null;
  firstSeenAt: string | null;
  areaCounts: Record<string, number>;
  collectedAt: string;
};

export type AuditEventRow = {
  created: string | null;
  type: string | null;
  action: string | null;
  technicalName: string | null;
  name: string | null;
  status: string | null;
  actorName: string | null;
};

function asRecord(value: unknown): Record<string, unknown> | null {
  if (!value || typeof value !== "object") {
    return null;
  }
  return value as Record<string, unknown>;
}

function stringField(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

export function rowsFromSearchBody(body: unknown): unknown[] {
  if (Array.isArray(body)) {
    return body;
  }
  const record = asRecord(body);
  if (!record) {
    return [];
  }
  for (const key of ["items", "results", "hits", "data"]) {
    const value = record[key];
    if (Array.isArray(value)) {
      return value;
    }
    const nested = asRecord(value);
    if (nested && Array.isArray(nested.hits)) {
      return nested.hits;
    }
  }
  return [];
}

export function parseAuditEventRow(raw: unknown): AuditEventRow | null {
  const record = asRecord(raw);
  if (!record) {
    return null;
  }
  const source = asRecord(record._source) ?? record;
  const actor = asRecord(source.actor);
  return {
    created: stringField(source.created),
    type: stringField(source.type),
    action: stringField(source.action),
    technicalName: stringField(source.technicalName),
    name: stringField(source.name),
    status: stringField(source.status),
    actorName: stringField(actor?.name) ?? stringField(source["actor.name"]),
  };
}

export function isLoginLikeAuthEvent(event: AuditEventRow): boolean {
  if ((event.type ?? "").toUpperCase() !== "AUTH") {
    return false;
  }
  if (event.status && event.status.toUpperCase() !== "PASSED") {
    return false;
  }
  const action = (event.action ?? "").toUpperCase();
  const technicalName = (event.technicalName ?? "").toUpperCase();
  const name = (event.name ?? "").toLowerCase();
  if (
    technicalName.includes("LOGOUT") ||
    action.includes("LOGOUT") ||
    name.includes("logout") ||
    name.includes("log out")
  ) {
    return false;
  }
  if (action.startsWith("AUTHENTICATION-1") || technicalName.includes("AUTHENTICATION_REQUEST")) {
    return true;
  }
  if (action === "SESSION-1" || technicalName.includes("SESSION")) {
    return true;
  }
  return (
    name.includes("login") ||
    name.includes("authentication") ||
    name.includes("authn") ||
    name.includes("sp-login")
  );
}

export function utcDayFromIso(iso: string): string | null {
  const parsed = Date.parse(iso);
  if (!Number.isFinite(parsed)) {
    return null;
  }
  return new Date(parsed).toISOString().slice(0, 10);
}

export function distinctUtcDaysFromTimestamps(timestamps: string[]): string[] {
  const days = new Set<string>();
  for (const iso of timestamps) {
    const day = utcDayFromIso(iso);
    if (day) {
      days.add(day);
    }
  }
  return [...days].sort();
}

/** Groups timestamps into sessions using a maximum gap (Entro uses 30 minutes). */
export function sessionCountFromTimestamps(
  timestamps: string[],
  gapMinutes = DEFAULT_SESSION_GAP_MINUTES,
): number {
  const times = timestamps
    .map((iso) => Date.parse(iso))
    .filter((value) => Number.isFinite(value))
    .sort((left, right) => left - right);
  if (times.length === 0) {
    return 0;
  }
  const gapMs = gapMinutes * 60_000;
  let sessions = 1;
  for (let index = 1; index < times.length; index += 1) {
    if (times[index]! - times[index - 1]! > gapMs) {
      sessions += 1;
    }
  }
  return sessions;
}

export function eventAreaBucket(event: AuditEventRow): string {
  const type = (event.type ?? "OTHER").toUpperCase();
  if (type === "AUTH") {
    return "Auth";
  }
  if (type === "CERTIFICATION" || type === "CERTIFICATIONS") {
    return "Certification";
  }
  if (type === "ACCESS" || type === "ACCESS_REQUEST") {
    return "Access";
  }
  if (type === "WORKFLOW") {
    return "Workflow";
  }
  if (type === "IDENTITY" || type === "IDENTITIES") {
    return "Identity";
  }
  if (type === "SOURCE" || type === "SOURCES") {
    return "Sources";
  }
  return "Other";
}

function periodBounds(from: string, to: string): { gte: string; lte: string } {
  return {
    gte: `${from}T00:00:00.000Z`,
    lte: `${to}T23:59:59.999Z`,
  };
}

export function activityRecordKey(taskGid: string, username: string): string {
  return `${ACTIVITY_SNAPSHOT_PREFIX}${taskGid}#${username.trim().toLowerCase()}`;
}

export async function searchAuthEventsForSignIn(
  client: IscClient,
  signIn: string,
  from: string,
  to: string,
): Promise<AuditEventRow[]> {
  const actor = signIn.trim();
  if (!actor) {
    return [];
  }
  const bounds = periodBounds(from, to);
  const collected: AuditEventRow[] = [];
  for (let page = 0; page < ACTIVITY_SEARCH_MAX_PAGES; page += 1) {
    const body = await client.request("POST", "/search/v1", {
      indices: ["events"],
      queryType: "DSL",
      sort: ["-created"],
      limit: ACTIVITY_SEARCH_PAGE_SIZE,
      offset: page * ACTIVITY_SEARCH_PAGE_SIZE,
      queryDsl: {
        bool: {
          must: [{ match: { type: "AUTH" } }, { range: { created: bounds } }],
          should: [
            { match: { "actor.name": actor } },
            { match: { "actor.name": `${actor}${TESTDRIVE_TESTMAIL_SUFFIX}` } },
            { match: { "target.name": actor } },
          ],
          minimum_should_match: 1,
        },
      },
    });
    const rows = rowsFromSearchBody(body);
    if (rows.length === 0) {
      break;
    }
    for (const row of rows) {
      const parsed = parseAuditEventRow(row);
      if (parsed) {
        collected.push(parsed);
      }
    }
    if (rows.length < ACTIVITY_SEARCH_PAGE_SIZE) {
      break;
    }
  }
  return collected;
}

export function summarizeIdentityActivity(
  events: AuditEventRow[],
  input: {
    taskGid: string;
    username: string;
    identityId: string;
    periodFrom: string;
    periodTo: string;
    now?: Date;
  },
): IdentityActivityRecord {
  const authEvents = events.filter((event) => (event.type ?? "").toUpperCase() === "AUTH");
  const loginEvents = authEvents.filter(isLoginLikeAuthEvent);
  const loginTimestamps = loginEvents.map((event) => event.created).filter((value): value is string => Boolean(value));
  const areaCounts: Record<string, number> = {};
  for (const event of authEvents) {
    const bucket = eventAreaBucket(event);
    areaCounts[bucket] = (areaCounts[bucket] ?? 0) + 1;
  }
  const sorted = loginTimestamps
    .map((iso) => ({ iso, ms: Date.parse(iso) }))
    .filter((entry) => Number.isFinite(entry.ms))
    .sort((left, right) => left.ms - right.ms);
  return {
    taskGid: input.taskGid,
    username: input.username.trim().toLowerCase(),
    identityId: input.identityId,
    periodFrom: input.periodFrom,
    periodTo: input.periodTo,
    loginEventCount: loginEvents.length,
    authEventCount: authEvents.length,
    sessionCount: sessionCountFromTimestamps(loginTimestamps),
    distinctActiveDays: distinctUtcDaysFromTimestamps(loginTimestamps).length,
    firstSeenAt: sorted[0]?.iso ?? null,
    lastSeenAt: sorted.length > 0 ? sorted[sorted.length - 1]!.iso : null,
    areaCounts,
    collectedAt: (input.now ?? new Date()).toISOString(),
  };
}

export async function collectIdentityActivityForSandbox(
  input: {
    taskGid: string;
    username: string;
    periodFrom: string;
    periodTo: string;
    identityId?: string | null;
  },
  options: { client?: IscClient; now?: Date } = {},
): Promise<IdentityActivityRecord | null> {
  const username = input.username.trim().toLowerCase();
  if (!username || username === "(unknown account)") {
    return null;
  }
  const client = options.client ?? sailPointClientForDesk();
  const identityId =
    input.identityId?.trim() || (await identityIdForSandboxSignIn(client, username)) || "";
  if (!identityId) {
    return null;
  }
  const events = await searchAuthEventsForSignIn(client, username, input.periodFrom, input.periodTo);
  return summarizeIdentityActivity(events, {
    taskGid: input.taskGid,
    username,
    identityId,
    periodFrom: input.periodFrom,
    periodTo: input.periodTo,
    now: options.now,
  });
}