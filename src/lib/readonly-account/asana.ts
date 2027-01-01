import fs from "node:fs";
import path from "node:path";

import { resolveAgentForgeDataDir } from "@/lib/db/store";
import {
  asanaAccessToken,
  loadAsanaDesk,
  missingDeskFields,
  sailPointClientForDesk,
  tenantLink,
  type AsanaDeskConfig,
} from "@/lib/readonly-account/asana-desk";
import { postAdminAccountMessageOnce } from "@/lib/readonly-account/admin-channel";
import type { ResetOtpState } from "@/lib/readonly-account/reset-otp";
import {
  DEFAULT_ASANA_PROJECT_NAME,
  defaultWebhookStore,
  findProjectGid,
  findSectionGid,
} from "@/lib/readonly-account/asana-webhook";
import {
  type DmResult,
  type SlackDmOptions,
  type SlackMessage,
  sendDeclineThreadReply,
  sendTestDriveDm,
  sendTestDriveThreadReply,
  isSlackMemberId,
  slackUserIdFromNotes,
  testDriveDmMessage,
} from "@/lib/readonly-account/slack-dm";
import { SailPointApiError } from "@/lib/saf-poc/sailpoint";
import { getSafPocStore, type SafPocStore } from "@/lib/saf-poc/storage";
import {
  DIGIT_TOKEN_DURATION_MINUTES,
  activateTestAccount,
  createTestAccount,
  findAsanaDriveAccounts,
  findTestAccountByName,
  type ActivationResult,
  type CreateResult,
  type TenantRefs,
  type TestUser,
} from "@/lib/readonly-account/tenant";
import type { AdoptionReportTask } from "@/lib/readonly-account/adoption-report";
import { recordTestDriveAccounts, type ExpiryRecord, type ExpiryTaskContext } from "@/lib/readonly-account/expiry";

type SailClient = ReturnType<typeof sailPointClientForDesk>;

const ASANA_API = "https://app.asana.com/api/1.0";
const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
// A short username such as bold.quokka7344: letters, digits and dots, with no domain.
const ACCOUNT_USERNAME = /^[a-z][a-z0-9]*\.[a-z][a-z0-9]*$/;
const TASK_GID = /^[0-9]{5,20}$/;
const LEAD_SE_FIELD = /^lead se$/i;
const DRIVE_STATUS_FIELD = "Test Drive Status";
const DRIVE_STATUS_DONE = "Done";
const TASK_FIELDS = [
  "name",
  "custom_fields.name",
  "custom_fields.type",
  "custom_fields.people_value",
  "custom_fields.people_value.name",
  "custom_fields.people_value.email",
].join(",");

// One Test Drive account. A request can hold up to three; the job itself is the first one.
export type AccountSlot = {
  user: TestUser;
  refs: TenantRefs;
  sailPointTaskId: string | null;
  processed: boolean;
  inviteSent: boolean;
  inviteError: string | null;
  attempt: number;
  identityId?: string | null;
  activated?: boolean;
  // The username the identity really signs in with, read from SailPoint after activation.
  username?: string;
  resetCode?: string;
  resetCodeError?: string;
  // When the current reset code was issued. Reset OTP uses it to tell whether the code has expired.
  resetIssuedAt?: string;
  // Set once Slack accepts this account's DM. A saved slot with this value is not sent again.
  dmSentAt?: string;
};

export type AsanaAccountJob = {
  asanaTaskGid: string;
  user: TestUser;
  refs: TenantRefs;
  sailPointTaskId: string | null;
  processed: boolean;
  inviteSent: boolean;
  inviteError: string | null;
  attempt: number;
  commented: boolean;
  detail: string;
  createdAt: string;
  resetCode?: string;
  resetCodeError?: string;
  failed?: boolean;
  // Set once Slack accepts the DM. A saved job with this value is never sent again.
  dmSentAt?: string;
  dmError?: string;
  // The requester's direct message channel, from the first DM Slack accepts. Used for the thread link.
  dmChannel?: string;
  // Set once the reply in the submission thread is posted. The reply is posted at most once per task.
  threadRepliedAt?: string;
  // Accounts 2 and 3 when the request names more than one customer email.
  companions?: AccountSlot[];
  identityId?: string | null;
  activated?: boolean;
  username?: string;
};

export type AsanaAccountStatus = {
  accepted: boolean;
  asanaTaskGid: string;
  userId: string;
  email: string;
  done: boolean;
  failed?: boolean;
  detail: string;
  // Present only when this call tried to send the DM.
  dmSent?: boolean;
  dmDetail?: string;
};

type AsanaPerson = {
  gid?: string;
  name?: string;
  email?: string | null;
};

type EnumOption = { gid?: string; name?: string };

export type AsanaCustomField = {
  gid?: string;
  name?: string;
  type?: string;
  resource_subtype?: string;
  display_value?: string | null;
  text_value?: string | null;
  enum_value?: { gid?: string; name?: string } | null;
  enum_options?: EnumOption[];
  people_value?: AsanaPerson[] | null;
};

type AsanaTask = {
  name?: string;
  notes?: string;
  custom_type?: { gid?: string; name?: string } | null;
  custom_type_status_option?: { gid?: string; name?: string } | null;
  custom_fields?: AsanaCustomField[];
  memberships?: Array<{ project?: { gid?: string }; section?: { gid?: string; name?: string } }>;
};

type AsanaCallOptions = {
  token?: string;
  fetchImpl?: typeof fetch;
  store?: JobStore;
  random?: () => number;
  client?: SailClient;
  projectGid?: string;
  desk?: AsanaDeskConfig;
  discoveryIntervalMs?: number;
  slack?: SlackDmOptions;
  // Shared store for the per-task claim. Defaults to the deployed table, or none locally.
  claims?: SafPocStore | null;
  // Expiry records. Defaults to the deployed table, or none locally.
  expiry?: SafPocStore | null;
};

export type LeadSe = {
  gid: string;
  name: string;
  email: string;
};

// Jobs are read and written one at a time, so two servers never overwrite each other's jobs.
type JobStore = {
  load(): Promise<AsanaAccountJob[]>;
  put(job: AsanaAccountJob): Promise<void>;
  remove(taskGid: string): Promise<void>;
};

export function asanaTaskGid(value: string): string {
  const gid = value.trim();
  if (!TASK_GID.test(gid)) {
    throw new Error("Asana task id is missing or invalid.");
  }
  return gid;
}

export function leadSeFromAsanaTask(task: AsanaTask): LeadSe {
  const field = (task.custom_fields ?? []).find((item) => LEAD_SE_FIELD.test((item.name ?? "").trim()));
  const person = (field?.people_value ?? []).find((value) => value.gid || value.email || value.name);
  if (!person) {
    throw new Error("The task needs a Lead SE.");
  }
  return {
    gid: person.gid?.trim() ?? "",
    name: person.name?.trim() ?? "",
    email: person.email?.trim() ?? "",
  };
}

const JOB_PREFIX = "READONLY_JOB#";

// Local runs keep the jobs in one file.
export function fileJobStore(filePath = defaultJobPath()): JobStore {
  const readAll = (): AsanaAccountJob[] => {
    if (!fs.existsSync(filePath)) {
      return [];
    }
    const parsed = JSON.parse(fs.readFileSync(filePath, "utf8")) as { jobs?: AsanaAccountJob[] };
    return Array.isArray(parsed.jobs) ? parsed.jobs : [];
  };
  const writeAll = (jobs: AsanaAccountJob[]) => {
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    fs.writeFileSync(filePath, JSON.stringify({ jobs }, null, 2));
  };
  return {
    async load() {
      return readAll();
    },
    async put(job) {
      const jobs = readAll();
      const index = jobs.findIndex((item) => item.asanaTaskGid === job.asanaTaskGid);
      if (index >= 0) {
        jobs[index] = job;
      } else {
        jobs.push(job);
      }
      writeAll(jobs);
    },
    async remove(taskGid) {
      writeAll(readAll().filter((job) => job.asanaTaskGid !== taskGid));
    },
  };
}

// Deployed servers keep each job as its own item in the shared table. Any server can then
// move a job forward, including a scheduled tick that runs on a different instance.
export function sharedJobStore(store: SafPocStore): JobStore {
  return {
    async load() {
      const documents = await store.list<AsanaAccountJob>(JOB_PREFIX);
      return documents
        .map((document) => document.value)
        .filter((job): job is AsanaAccountJob => Boolean(job));
    },
    async put(job) {
      await store.put(`${JOB_PREFIX}${job.asanaTaskGid}`, job);
    },
    async remove(taskGid) {
      await store.delete(`${JOB_PREFIX}${taskGid}`);
    },
  };
}

export function defaultJobStore(): JobStore {
  return process.env.SAF_POC_TABLE_NAME?.trim() ? sharedJobStore(getSafPocStore()) : fileJobStore();
}

// A missing or incomplete desk is a gap in the saved configuration, not a problem
// with the task, so nothing is written to the task and no account work starts.
function deskGap(desk: AsanaDeskConfig): string | null {
  const missing = missingDeskFields(desk);
  return missing.length > 0 ? missing.join(", ") : null;
}

function notReady(gid: string, missing: string): AsanaAccountStatus {
  return {
    accepted: false,
    asanaTaskGid: gid,
    userId: "",
    email: "",
    done: false,
    failed: false,
    detail: `No saved back desk was found (${missing}). The task was left unchanged. Save and connect again.`,
  };
}

const taskLocks = new Map<string, Promise<unknown>>();

async function withTaskLock<T>(taskGid: string, run: () => Promise<T>): Promise<T> {
  const previous = taskLocks.get(taskGid) ?? Promise.resolve();
  const next = previous.then(run, run);
  taskLocks.set(taskGid, next);
  try {
    return await next;
  } finally {
    if (taskLocks.get(taskGid) === next) {
      taskLocks.delete(taskGid);
    }
  }
}

async function persistJob(store: JobStore, job: AsanaAccountJob) {
  await store.put(job);
}

export async function acceptAsanaTask(
  taskGid: string,
  options: AsanaCallOptions = {},
): Promise<AsanaAccountStatus> {
  const gid = asanaTaskGid(taskGid);
  return withTaskLock(gid, () => acceptLocked(gid, options));
}

async function acceptLocked(gid: string, options: AsanaCallOptions): Promise<AsanaAccountStatus> {
  const store = options.store ?? defaultJobStore();
  const desk = options.desk ?? await loadAsanaDesk();
  const client = options.client ?? sailPointClientForDesk();
  const gap = deskGap(desk);
  if (gap) {
    return notReady(gid, gap);
  }
  const existing = (await store.load()).find((job) => job.asanaTaskGid === gid);
  if (existing?.failed) {
    await store.remove(gid);
    await releaseFirstCodeClaim(options, gid);
    await releaseDmSendClaim(options, gid);
  } else if (existing) {
    return statusOf(await advanceJob(existing, store, { ...options, client, desk }));
  }
  // The intake is checked before any account is created. Nothing is provisioned for an
  // MNDA that is not signed, or for more customer emails than one request allows.
  const intake = await readIntake(gid, { ...options, desk });
  if (intake.mndaSigned === false) {
    return declineAtIntake(gid, MNDA_NOT_SIGNED_REASON, { ...options, desk });
  }
  if (intake.emailCount > MAX_ACCOUNTS_PER_REQUEST) {
    return declineAtIntake(gid, TOO_MANY_EMAILS_REASON, { ...options, desk });
  }
  const random = options.random ?? Math.random;
  const opened = await createTestAccount(client, random, "");
  const companions: AccountSlot[] = [];
  for (let index = 1; index < Math.max(1, intake.emailCount); index += 1) {
    companions.push(slotFrom(await createTestAccount(client, random, "")));
  }
  const job: AsanaAccountJob = {
    asanaTaskGid: gid,
    user: opened.user,
    refs: opened.refs,
    sailPointTaskId: opened.taskId,
    processed: false,
    inviteSent: false,
    inviteError: null,
    attempt: 0,
    commented: false,
    detail: "Account requested.",
    createdAt: new Date().toISOString(),
    ...(companions.length > 0 ? { companions } : {}),
  };
  await persistJob(store, job);
  try {
    await writeAccountField(job, { ...options, desk });
  } catch (error) {
    job.detail = error instanceof Error ? error.message : "Asana did not save the account.";
    await persistJob(store, job);
  }
  await setTaskStatus(gid, desk.workingStatus, { ...options, desk });
  return statusOf(await advanceJob(job, store, { ...options, client, desk }));
}

export async function resumeAsanaTask(
  taskGid: string,
  options: AsanaCallOptions = {},
): Promise<AsanaAccountStatus | null> {
  const gid = asanaTaskGid(taskGid);
  return withTaskLock(gid, () => resumeLocked(gid, options));
}

async function resumeLocked(gid: string, options: AsanaCallOptions): Promise<AsanaAccountStatus | null> {
  const store = options.store ?? defaultJobStore();
  const desk = options.desk ?? await loadAsanaDesk();
  const gap = deskGap(desk);
  if (gap) {
    return notReady(gid, gap);
  }
  const client = options.client ?? sailPointClientForDesk();
  let job = (await store.load()).find((item) => item.asanaTaskGid === gid);
  if (!job) {
    const recovered = await recoverJob(gid, { ...options, client, desk });
    if (!recovered) {
      return null;
    }
    job = recovered;
    await persistJob(store, job);
  }
  if (job.commented) {
    return statusOf(job);
  }
  return statusOf(await advanceJob(job, store, { ...options, client, desk }));
}

// The page calls finish every few seconds. Looking up every account in the tenant
// on each call floods the tenant's firewall, so the lookup runs only now and then.
// Tasks already tracked are finished on every call without touching SailPoint.
const DISCOVERY_INTERVAL_MS = 5 * 60 * 1000;
let lastDiscoveryAt = 0;

export function resetAsanaDiscovery() {
  lastDiscoveryAt = 0;
}

async function discoverAccounts(
  client: SailClient,
  intervalMs: number,
): Promise<Awaited<ReturnType<typeof findAsanaDriveAccounts>>> {
  const now = Date.now();
  if (now - lastDiscoveryAt < intervalMs) {
    return [];
  }
  lastDiscoveryAt = now;
  try {
    return await findAsanaDriveAccounts(client);
  } catch {
    // A blocked lookup must not stop tracked tasks from finishing.
    return [];
  }
}

export async function finishPendingAsanaAccounts(
  options: AsanaCallOptions = {},
): Promise<AsanaAccountStatus[]> {
  const store = options.store ?? defaultJobStore();
  const desk = options.desk ?? await loadAsanaDesk();
  if (deskGap(desk)) {
    return [];
  }
  const client = options.client ?? sailPointClientForDesk();
  const discovered = await discoverAccounts(client, options.discoveryIntervalMs ?? DISCOVERY_INTERVAL_MS);
  for (const account of discovered) {
    if (!account.taskGid) {
      continue;
    }
    if ((await store.load()).some((job) => job.asanaTaskGid === account.taskGid)) {
      continue;
    }
    const sent = await invitationAlreadySent(account.taskGid, options.token, options.fetchImpl);
    await withTaskLock(account.taskGid, async () => {
      if ((await store.load()).some((job) => job.asanaTaskGid === account.taskGid)) {
        return;
      }
      await persistJob(store, {
        asanaTaskGid: account.taskGid,
        user: account.user,
        refs: account.refs,
        sailPointTaskId: null,
        processed: false,
        inviteSent: sent,
        inviteError: null,
        attempt: 0,
        commented: false,
        detail: sent ? "Invitation already sent." : "Account already exists for this Asana task.",
        createdAt: new Date().toISOString(),
      });
    });
  }
  await resumeWorkingTasks({ ...options, store, client, desk });
  return tickAsanaAccounts({ ...options, store, client, desk });
}

async function resumeWorkingTasks(
  options: AsanaCallOptions & { store: JobStore; client: SailClient; desk: AsanaDeskConfig },
) {
  const token = asanaAccessToken(options.token, options.desk);
  if (!token) {
    return;
  }
  const fetchImpl = options.fetchImpl ?? fetch;
  try {
    const projectGid = await resolveProjectGid(token, fetchImpl, options.projectGid, options.desk);
    const wanted = options.desk.workingStatus.trim().toLowerCase();
    const response = await fetchImpl(
      `${ASANA_API}/projects/${projectGid}/tasks?opt_fields=${encodeURIComponent("name,custom_type_status_option.name")}&limit=100`,
      { headers: { Authorization: `Bearer ${token}`, Accept: "application/json" } },
    );
    if (!response.ok) {
      return;
    }
    const tasks =
      ((await response.json()) as { data?: Array<{ gid?: string; custom_type_status_option?: { name?: string } }> })
        .data ?? [];
    for (const task of tasks) {
      const name = task.custom_type_status_option?.name?.trim().toLowerCase() ?? "";
      if (!task.gid || name !== wanted) {
        continue;
      }
      await resumeAsanaTask(task.gid, options);
    }
  } catch {
    // The local job list is still finished when the project task list cannot be read.
  }
}

const TICK_BATCH_SIZE = 5;

export async function tickAsanaAccounts(
  options: AsanaCallOptions = {},
): Promise<AsanaAccountStatus[]> {
  const store = options.store ?? defaultJobStore();
  const desk = options.desk ?? await loadAsanaDesk();
  if (deskGap(desk)) {
    return [];
  }
  const client = options.client ?? sailPointClientForDesk();
  // Jobs with the fewest attempts go first, so a few jobs that are stuck cannot push the
  // others out of each run.
  const pending = (await store.load())
    .filter((job) => !job.commented)
    .sort((left, right) => left.attempt - right.attempt)
    .slice(0, TICK_BATCH_SIZE);
  const statuses: AsanaAccountStatus[] = [];
  for (const queued of pending) {
    const gid = queued.asanaTaskGid;
    const status = await withTaskLock(gid, async () => {
      const job = (await store.load()).find((item) => item.asanaTaskGid === gid);
      if (!job) {
        return null;
      }
      try {
        return statusOf(await advanceJob(job, store, { ...options, client, desk }));
      } catch (error) {
        const message = error instanceof Error ? error.message : "Account activation failed.";
        await failTask(job, store, message, { ...options, desk });
        return statusOf(job);
      }
    });
    if (status) {
      statuses.push(status);
    }
  }
  return statuses;
}

async function advanceJob(
  job: AsanaAccountJob,
  store: JobStore,
  options: AsanaCallOptions & { client: SailClient; desk: AsanaDeskConfig },
): Promise<AsanaAccountJob> {
  if (job.commented) {
    return job;
  }
  // Every account must be active before any code is issued, so the DM lists them all at once.
  // Each pass moves every unfinished account forward, so three accounts take about as long as one.
  const slots = allSlots(job);
  let waitingDetail = "";
  for (const slot of slots) {
    if (slot.activated) {
      continue;
    }
    const result = await activateSlot(options.client, slot);
    if (result.done) {
      slot.activated = true;
    } else if (!waitingDetail) {
      waitingDetail = result.detail;
    }
    job.detail = result.detail;
  }
  if (waitingDetail) {
    const ready = slots.filter((slot) => slot.activated).length;
    job.detail = slots.length > 1 ? `${ready} of ${slots.length} accounts ready. ${waitingDetail}` : waitingDetail;
    await persistJob(store, job);
    return job;
  }
  // Runs once every account is active, whether or not some codes already exist. A server that
  // loads a job part-way through issuing codes must not issue the rest, so it stops here. Only
  // the server whose first-code claim is created goes on to issue codes and send the DM.
  if (!job.dmSentAt) {
    const hasCodes = slots.some((slot) => Boolean(slot.resetCode));
    const gate = await gateFirstCode(job, options);
    if (gate.action === "stop") {
      await saveStopOnStoredCopy(store, job, gate.detail);
      return job;
    }
    if (gate.action === "wait") {
      // A copy that already has codes is not written back, so it cannot overwrite the other
      // server's saves. Activation progress is saved only when there are no codes yet.
      if (!hasCodes) {
        await persistJob(store, job);
      }
      return job;
    }
  }
  for (const slot of slots) {
    if (slot.resetCode) {
      continue;
    }
    try {
      slot.resetCode = await issueResetCode(options.client, slot);
      slot.resetCodeError = "";
      await persistJob(store, job);
    } catch (error) {
      const reason = error instanceof Error ? error.message : "SailPoint did not issue a reset code.";
      slot.resetCodeError = reason;
      await failTask(job, store, `Reset code was not issued. ${reason}`, options);
      return job;
    }
  }
  // Only the server that wins the send claim goes on. A loser writes nothing to Asana or the
  // store, so it cannot overwrite the winner's job or fail it. An error leaves the job as it
  // is, so the next pass tries again.
  const claim = await claimDmSend(job.asanaTaskGid, options);
  if (claim !== "won") {
    job.detail = claim === "lost" ? "Another server is sending the access details." : job.detail;
    return job;
  }
  // The commit is saved before the Asana write and the DM. A crash after this point leaves a
  // committed job, so Resend DM can recover it. A failed Asana write fails the job as before.
  job.commented = true;
  await persistJob(store, job);
  let notes: string;
  try {
    notes = await writeTaskResult(job, options);
  } catch (error) {
    const message = error instanceof Error ? error.message : "Asana did not save the account.";
    await failTask(job, store, message, options);
    return job;
  }
  // The DM carries the code, so it goes out before the code is cleared. A failed DM
  // leaves the task Implemented, with a comment and a Resend action, and never Declined.
  await deliverDm(job, notes, { ...options, store });
  clearPassword(job);
  await persistJob(store, job);
  return job;
}

// Checks the intake fields the team agreed on. "No" for MNDA declines the request. More
// than three customer emails declines it too, so a second request is needed for more.
export const MNDA_NOT_SIGNED_REASON =
  "MNDA not signed. Resubmit the request once the MNDA or Eval Agreement is signed.";
export const TOO_MANY_EMAILS_REASON =
  "Up to 3 customer emails are allowed per request. Submit a second request for more.";
export const MAX_ACCOUNTS_PER_REQUEST = 3;
const MNDA_LINE = /^\s*MNDA Signed\?:\s*(Yes|No)\s*$/im;
const CONTACT_LABEL = /^\s*Main Contact Email\(s\):(.*)$/i;
// A "Label: value" line starts the next field, so the contact emails stop there.
const NEXT_FIELD_LINE = /^\s*[A-Za-z][A-Za-z /()#.-]*:/;
// Matches the address inside "Name <addr>", "addr," or "addr;". Brackets, quotes, commas and
// semicolons are never part of the match.
const EMAIL_IN_TEXT = /[a-z0-9._%+-]+@[a-z0-9-]+(?:\.[a-z0-9-]+)*\.[a-z]{2,}/g;
// Written by the intake form as "Prospect/Customer: {Customer}". The spec lists this line; confirm on a live task.
const PROSPECT_LINE = /^\s*Prospect\/Customer:[ \t]*(.*)$/im;
// Written by the intake form as "Request For: Internal SailPoint employee | Customer | Partner".
const REQUEST_FOR_LINE = /^\s*Request For:[ \t]*(.+?)\s*$/im;
const REQUEST_FOR_INLINE = /Request For:\s*([^,\n]+)/i;

export type TestDriveRequestType = "internal" | "customer" | "partner";

function parseRequestTypeLabel(raw: string): TestDriveRequestType | null {
  const lower = raw.trim().toLowerCase();
  if (!lower) {
    return null;
  }
  if (lower.startsWith("internal")) {
    return "internal";
  }
  if (lower === "partner" || lower.includes("partner")) {
    return "partner";
  }
  if (lower === "customer" || lower.startsWith("customer")) {
    return "customer";
  }
  return null;
}

export function requestTypeFromNotes(notes: string): TestDriveRequestType | null {
  const raw =
    notes.match(REQUEST_FOR_LINE)?.[1]?.trim() ??
    notes.match(REQUEST_FOR_INLINE)?.[1]?.trim() ??
    "";
  return parseRequestTypeLabel(raw);
}

/** Notes first, then Asana Request For custom field (desk label, e.g. "Request For"). */
export function requestTypeFromTask(
  notes: string,
  fields: AsanaCustomField[] | undefined,
  requestForFieldName: string,
): TestDriveRequestType | null {
  const fromNotes = requestTypeFromNotes(notes);
  if (fromNotes) {
    return fromNotes;
  }
  const fromField = customFieldTextByName(fields, requestForFieldName);
  return fromField ? parseRequestTypeLabel(fromField) : null;
}

export function isInternalRequest(notes: string): boolean {
  return requestTypeFromNotes(notes) === "internal";
}

export type TaskIntake = {
  mndaSigned: boolean | null;
  emailCount: number;
  requestType: TestDriveRequestType | null;
};

export function intakeFromNotes(notes: string): TaskIntake {
  const requestType = requestTypeFromNotes(notes);
  if (requestType === "internal") {
    return { mndaSigned: null, emailCount: 0, requestType };
  }
  const mnda = notes.match(MNDA_LINE)?.[1]?.toLowerCase();
  return {
    mndaSigned: mnda === "yes" ? true : mnda === "no" ? false : null,
    emailCount: contactEmailsFromNotes(notes).length,
    requestType,
  };
}

// The customer's contact emails in the order they were typed, without duplicates. Account 1 gets the
// first, account 2 the second, and so on, so the order is the mapping.
export function contactEmailsFromNotes(notes: string): string[] {
  const block = contactBlock(notes).toLowerCase();
  return [...new Set(block.match(EMAIL_IN_TEXT) ?? [])];
}

// The text under "Main Contact Email(s):". Emails can follow on the same line or on the lines below
// it. The block ends at a blank line, a "---" marker, or the next "Label:" line.
function contactBlock(notes: string): string {
  const lines = notes.split(/\r?\n/);
  const start = lines.findIndex((line) => CONTACT_LABEL.test(line));
  if (start < 0) {
    return "";
  }
  const collected = [lines[start]?.match(CONTACT_LABEL)?.[1] ?? ""];
  for (const line of lines.slice(start + 1)) {
    const trimmed = line.trim();
    if (trimmed === "" || trimmed.startsWith("---") || NEXT_FIELD_LINE.test(line)) {
      break;
    }
    collected.push(line);
  }
  return collected.join("\n");
}

// The customer name the intake form writes. Used only in the requester's DM; not stored.
export function customerNameFromNotes(notes: string): string {
  return (notes.match(PROSPECT_LINE)?.[1] ?? "").trim();
}

// The internal requester's display name, written by the workflow as "Requester: {name}".
// Empty when the line is missing or still holds an unfilled variable, so the caller can fall back.
const REQUESTER_LINE = /^\s*Requester:[ \t]*(.*)$/im;
const REQUESTER_INLINE = /Requester:\s*([^,\n]+)/i;

function cleanPersonLabel(raw: string): string {
  const normalized = raw.replace(/\s+/g, " ").trim();
  const withoutComma = normalized.includes(",") ? normalized.slice(0, normalized.indexOf(",")).trim() : normalized;
  if (!withoutComma || /[{}<>]/.test(withoutComma) || /^<@/.test(withoutComma)) {
    return "";
  }
  return withoutComma.slice(0, 80);
}

export function requesterNameFromNotes(notes: string): string {
  const fromLine = notes.match(REQUESTER_LINE)?.[1] ?? "";
  const fromInline = notes.match(REQUESTER_INLINE)?.[1] ?? "";
  return cleanPersonLabel(fromLine) || cleanPersonLabel(fromInline);
}

const SUBMITTER_FIELD = /submitter\s*name/i;

export function submitterNameFromCustomFields(fields: AsanaCustomField[] | undefined): string {
  const field = (fields ?? []).find((item) => SUBMITTER_FIELD.test((item.name ?? "").trim()));
  if (!field) {
    return "";
  }
  const people = field.people_value?.[0]?.name?.trim() ?? "";
  return cleanPersonLabel(field.text_value ?? field.display_value ?? people ?? "");
}

export function customFieldTextByName(fields: AsanaCustomField[] | undefined, fieldName: string): string {
  const wanted = fieldName.trim().toLowerCase();
  if (!wanted) {
    return "";
  }
  const field = (fields ?? []).find((item) => (item.name ?? "").trim().toLowerCase() === wanted);
  const enumName = field?.enum_value?.name?.trim();
  if (enumName) {
    return enumName;
  }
  return (field?.text_value || field?.display_value || "").trim();
}

/** Requester from notes or Submitter Name (not a raw Slack member id). */
export function requesterDisplayName(notes: string, submitterFromField = ""): string {
  const fromNotes = requesterNameFromNotes(notes);
  if (fromNotes) {
    return fromNotes;
  }
  const field = submitterFromField.trim();
  if (field && !isSlackMemberId(field)) {
    return cleanPersonLabel(field);
  }
  return "";
}

export function slackUserIdFromTask(task: AdoptionReportTask, expiry?: ExpiryRecord): string {
  const fromNotes = slackUserIdFromNotes(task.notes);
  if (fromNotes) {
    return fromNotes;
  }
  const submitter = task.submitterName?.trim() ?? "";
  if (isSlackMemberId(submitter)) {
    return submitter;
  }
  return expiry?.slackUserId?.trim() ?? "";
}

// Account emails are kept in their own block, outside the fulfillment block that Power Automate
// may parse. One line per account, in account order. "none" marks an account with no email.
const CUSTOMER_EMAILS_START = "--- CUSTOMER EMAILS ---";
const CUSTOMER_EMAILS_END = "--- END CUSTOMER EMAILS ---";

// The emails for each account, in account order. Once the block exists it is the source, so a
// later edit to the contact line cannot change which email belongs to which username.
export function customerEmailsFor(notes: string): string[] {
  const start = notes.indexOf(CUSTOMER_EMAILS_START);
  const end = start >= 0 ? notes.indexOf(CUSTOMER_EMAILS_END, start) : -1;
  if (start < 0 || end < 0) {
    return contactEmailsFromNotes(notes);
  }
  const section = notes.slice(start + CUSTOMER_EMAILS_START.length, end);
  return section
    .split("\n")
    .map((line) => line.match(/^\s*CUSTOMER_EMAIL:\s*(\S+)/)?.[1] ?? null)
    .filter((value): value is string => value !== null)
    .map((value) => (value === "none" ? "" : value));
}

// The customer email for each sandbox account, keyed by lowercase account name. Accounts with no
// email ("none") are left out. A task without the block has no mapping, so no emails are shown.
export function customerEmailMapFromNotes(notes: string): Record<string, string> {
  const start = notes.indexOf(CUSTOMER_EMAILS_START);
  const end = start >= 0 ? notes.indexOf(CUSTOMER_EMAILS_END, start) : -1;
  const map: Record<string, string> = {};
  if (start < 0 || end < 0) {
    return map;
  }
  for (const line of notes.slice(start + CUSTOMER_EMAILS_START.length, end).split("\n")) {
    const match = line.match(/^\s*CUSTOMER_EMAIL:\s*(\S+)\s*\(SANDBOX_ACCOUNT:\s*([^)\s]+)\s*\)/);
    if (match && match[1] !== "none") {
      map[match[2]!.toLowerCase()] = match[1]!;
    }
  }
  return map;
}

// Fulfillment and customer-email blocks list sandbox sign-in ids without loading expiry from Dynamo.
export function sandboxAccountsFromNotes(notes: string): string[] {
  const accounts = new Set<string>();
  for (const match of notes.matchAll(/^\s*SANDBOX_ACCOUNT:\s*(\S+)/gim)) {
    const id = match[1]?.trim();
    if (id) {
      accounts.add(id);
    }
  }
  const start = notes.indexOf(CUSTOMER_EMAILS_START);
  const end = start >= 0 ? notes.indexOf(CUSTOMER_EMAILS_END, start) : -1;
  if (start >= 0 && end >= 0) {
    for (const line of notes.slice(start + CUSTOMER_EMAILS_START.length, end).split("\n")) {
      const match = line.match(/^\s*CUSTOMER_EMAIL:\s*\S+\s*\(SANDBOX_ACCOUNT:\s*([^)\s]+)\s*\)/);
      const id = match?.[1]?.trim();
      if (id) {
        accounts.add(id);
      }
    }
  }
  return [...accounts];
}

export function asanaTaskFocusUrl(workspaceGid: string, projectGid: string, taskGid: string): string {
  return `https://app.asana.com/1/${workspaceGid.trim()}/project/${projectGid.trim()}/task/${taskGid.trim()}?focus=true`;
}

async function workspaceGidForProject(
  projectGid: string,
  token: string,
  fetchImpl: typeof fetch,
): Promise<string> {
  const response = await fetchImpl(
    `${ASANA_API}/projects/${projectGid}?opt_fields=${encodeURIComponent("workspace.gid")}`,
    { headers: { Authorization: `Bearer ${token}`, Accept: "application/json" } },
  );
  if (!response.ok) {
    return "";
  }
  const body = (await response.json()) as { data?: { workspace?: { gid?: string } } };
  return body.data?.workspace?.gid?.trim() ?? "";
}

// Workspace and project gids for operator report task links. Null when Asana is not reachable.
export async function asanaReportLinkContext(
  options: AsanaCallOptions = {},
): Promise<{ workspaceGid: string; projectGid: string } | null> {
  try {
    const desk = options.desk ?? (await loadAsanaDesk());
    const gap = deskGap(desk);
    if (gap) {
      return null;
    }
    const token = asanaAccessToken(options.token, desk);
    const fetchImpl = options.fetchImpl ?? fetch;
    const projectGid = await resolveProjectGid(token, fetchImpl, options.projectGid, desk);
    const workspaceGid =
      (process.env.ASANA_WORKSPACE_GID ?? "").trim() || (await workspaceGidForProject(projectGid, token, fetchImpl));
    if (!projectGid || !workspaceGid) {
      return null;
    }
    return { workspaceGid, projectGid };
  } catch {
    return null;
  }
}

// Reads the customer name and the account emails from the Asana task, for the expiry prompt.
export async function loadExpiryTaskContext(
  taskGid: string,
  options: { token?: string; fetchImpl?: typeof fetch; desk?: AsanaDeskConfig } = {},
): Promise<ExpiryTaskContext> {
  const desk = options.desk ?? (await loadAsanaDesk());
  const token = asanaAccessToken(options.token, desk);
  // The notes are not in the default field list, so the task must be read with them.
  const task = await fetchAsanaTask(asanaTaskGid(taskGid), token, options.fetchImpl ?? fetch, true);
  const notes = task.notes ?? "";
  if (!notes.trim()) {
    // Without notes there is no name and no mapping, so the prompt goes out with account names only.
    console.warn(JSON.stringify({ kind: "expiry-context-no-notes", taskGid }));
  }
  return {
    customerName: customerNameFromNotes(notes),
    requestType: requestTypeFromNotes(notes),
    emailByAccount: customerEmailMapFromNotes(notes),
  };
}

// Writes the mapping block, replacing any earlier one. Text outside the blocks is kept.
export function withCustomerEmailBlock(
  notes: string,
  pairs: Array<{ email: string; username: string }>,
): string {
  const lines = pairs.map(
    (pair) => `CUSTOMER_EMAIL: ${pair.email || "none"} (SANDBOX_ACCOUNT: ${pair.username})`,
  );
  const block = `${CUSTOMER_EMAILS_START}\n${lines.join("\n")}\n${CUSTOMER_EMAILS_END}`;
  const withoutOld = notes.replace(
    /--- CUSTOMER EMAILS ---[\s\S]*?--- END CUSTOMER EMAILS ---\n?/,
    "",
  );
  const kept = withoutOld.replace(/\s+$/, "");
  return kept ? `${kept}\n${block}\n` : `${block}\n`;
}

async function readIntake(
  gid: string,
  options: AsanaCallOptions & { desk: AsanaDeskConfig },
): Promise<TaskIntake> {
  const token = asanaAccessToken(options.token, options.desk);
  const task = await fetchAsanaTask(gid, token, options.fetchImpl ?? fetch, true);
  return intakeFromNotes(task.notes ?? "");
}

// Declines a task before any account exists. Same steps as a failed provisioning, without a job.
async function declineAtIntake(
  gid: string,
  reason: string,
  options: AsanaCallOptions & { desk: AsanaDeskConfig },
): Promise<AsanaAccountStatus> {
  const token = asanaAccessToken(options.token, options.desk);
  const fetchImpl = options.fetchImpl ?? fetch;
  await writeTaskErrorNotes(gid, reason, options);
  await commentAsanaOnce(gid, `SAF Test Drive\n${reason}`, token, fetchImpl);
  await setTaskStatus(gid, options.desk.declinedStatus, options);
  const delivery = await notifyDeclinedTask(gid, reason, options);
  return {
    accepted: false,
    asanaTaskGid: gid,
    userId: "",
    email: "",
    done: false,
    failed: true,
    detail: reason,
    dmSent: delivery.status === "sent",
    dmDetail: `Decline notice: ${delivery.detail}`,
  };
}

function slotFrom(opened: CreateResult): AccountSlot {
  return {
    user: opened.user,
    refs: opened.refs,
    sailPointTaskId: opened.taskId,
    processed: false,
    inviteSent: false,
    inviteError: null,
    attempt: 0,
  };
}

function allSlots(job: AsanaAccountJob): AccountSlot[] {
  return [job, ...(job.companions ?? [])];
}

async function activateSlot(client: SailClient, slot: AccountSlot): Promise<ActivationResult> {
  const result = await activateTestAccount(client, {
    ...slot.refs,
    userId: slot.user.id,
    accountName: slot.refs.accountNameIsEmail ? slot.user.email : slot.user.id,
    taskId: slot.sailPointTaskId,
    attempt: slot.attempt,
    processed: slot.processed,
    sendInvite: true,
    inviteEmail: slot.user.email,
    inviteSent: slot.inviteSent,
    inviteError: slot.inviteError,
  });
  slot.attempt += 1;
  slot.processed = result.processed;
  slot.inviteSent = result.inviteSent;
  slot.inviteError = result.inviteError;
  slot.identityId = result.identityId ?? slot.identityId ?? null;
  // A username has no spaces. An identity name such as "Bold Quokka" is not one, so it is ignored.
  if (result.alias && !/\s/.test(result.alias)) {
    slot.username = result.alias;
  }
  return result;
}

// The DM outcome for a call, kept out of the saved job. Each call reads only its own result.
const lastDelivery = new WeakMap<AsanaAccountJob, DmResult>();

async function deliverDm(
  job: AsanaAccountJob,
  notes: string,
  options: AsanaCallOptions & { desk: AsanaDeskConfig; store: JobStore },
) {
  if (job.dmSentAt) {
    return;
  }
  const slackUserId = slackUserIdFromNotes(notes);
  const internal = isInternalRequest(notes);
  const customerName = internal ? "" : customerNameFromNotes(notes);
  const emails = internal ? [] : customerEmailsFor(notes);
  const link = tenantLink(options.desk);
  const slots = allSlots(job);
  // One DM per account, in account order. A slot that was already sent is skipped. The loop
  // stops at the first Slack failure; Resend DM later sends every account again with new codes.
  let failure: DmResult | null = null;
  for (const [index, slot] of slots.entries()) {
    if (slot.dmSentAt) {
      continue;
    }
    const result = await sendTestDriveDm(
      {
        slackUserId,
        customerName,
        tenantLink: link,
        internal,
        account: {
          account: signInName(slot),
          code: slot.resetCode ?? "",
          email: emails[index] || undefined,
        },
      },
      options.slack,
    );
    if (result.status !== "sent") {
      failure = result;
      break;
    }
    slot.dmSentAt = result.sentAt;
    job.dmChannel = result.channel ?? job.dmChannel;
    job.dmError = "";
    await persistJob(options.store, job);
  }
  const total = slots.length;
  const sentCount = slots.filter((slot) => Boolean(slot.dmSentAt)).length;
  let delivery: DmResult;
  if (failure) {
    const detail = total > 1 ? `${sentCount} of ${total} DMs sent. ${failure.detail}` : failure.detail;
    delivery = { status: failure.status, detail };
    job.dmError = detail;
  } else {
    const sentAt = slots[total - 1]?.dmSentAt ?? new Date().toISOString();
    job.dmSentAt = sentAt;
    job.dmError = "";
    delivery = {
      status: "sent",
      detail: total > 1 ? `${total} of ${total} DMs sent at ${sentAt}.` : `Slack DM sent at ${sentAt}.`,
      sentAt,
    };
  }
  lastDelivery.set(job, delivery);
  await persistJob(options.store, job);
  // The accounts are recorded whether or not the DM arrived, so the 10-day expiry still applies.
  const expiryStore = expiryStoreFor(options);
  if (expiryStore) {
    try {
      await recordTestDriveAccounts(expiryStore, {
        taskGid: job.asanaTaskGid,
        slackUserId,
        createdAt: job.createdAt,
        accountType: internal ? "internal" : "external",
        accounts: allSlots(job).map((slot) => ({
          account: signInName(slot),
          signInName: signInName(slot),
          identityId: slot.identityId ?? null,
          ...(slot.resetIssuedAt ? { codeIssuedAt: slot.resetIssuedAt } : {}),
        })),
      });
    } catch (error) {
      console.error(
        JSON.stringify({
          timestamp: new Date().toISOString(),
          taskGid: job.asanaTaskGid,
          kind: "expiry-record",
          error: error instanceof Error ? error.message : "unknown_error",
        }),
      );
    }
    // The admin message is posted after the expiry record exists, so its Extend and Deprovision
    // buttons always find a record. It is posted whether or not the DM arrived.
    await postAdminMessageSafely(job, notes, expiryStore, options);
  }
  if (delivery.status === "sent") {
    await postThreadReplyOnce(job, notes, options);
  }
  console.log(
    JSON.stringify({
      timestamp: new Date().toISOString(),
      taskGid: job.asanaTaskGid,
      deliveryStatus: delivery.status,
    }),
  );
  const token = asanaAccessToken(options.token, options.desk);
  // The time makes each attempt a distinct comment, so a resend is not skipped as a duplicate.
  const at = new Date().toISOString();
  const text =
    delivery.status === "sent"
      ? `SAF Test Drive\nAccess details were sent to the requester by Slack DM at ${at}.`
      : `SAF Test Drive\nThe Slack DM was not delivered at ${at}. ${delivery.detail} Use Resend DM in the back desk after fixing the cause.`;
  try {
    await commentAsanaOnce(job.asanaTaskGid, text, token, options.fetchImpl);
  } catch (error) {
    const reason = error instanceof Error ? error.message : "Asana did not save the DM comment.";
    job.dmError = `${job.dmError ?? ""} ${reason}`.trim();
    await persistJob(options.store, job);
  }
}

// The Workflow Builder writes the submission message link into the task as "Slack Thread TS: <link>".
// The POC uses the same line. Only a full Slack permalink is accepted; anything else is no thread.
const SLACK_THREAD_LINE = /^\s*Slack Thread TS:[ \t]*(\S+)\s*$/im;
const SLACK_PERMALINK = /^https:\/\/([a-z0-9-]+(?:\.[a-z0-9-]+)*\.slack\.com)\/archives\/([CG][A-Z0-9]+)\/p(\d{16})(?:\?\S*)?$/;

export type SlackThread = { host: string; channel: string; threadTs: string };

// The submission thread for this task, or null when the task has no valid link.
export function slackThreadFromNotes(notes: string): SlackThread | null {
  const url = notes.match(SLACK_THREAD_LINE)?.[1] ?? "";
  const match = url.match(SLACK_PERMALINK);
  if (!match) {
    return null;
  }
  const digits = match[3] ?? "";
  return {
    host: match[1] ?? "",
    channel: match[2] ?? "",
    threadTs: `${digits.slice(0, 10)}.${digits.slice(10)}`,
  };
}

// Posts the thread reply once, after the DMs are accepted. It is best effort: a failure is logged,
// and the DMs and the job result stay as they are, because the requester still has the DM.
async function postThreadReplyOnce(
  job: AsanaAccountJob,
  notes: string,
  options: AsanaCallOptions & { store: JobStore },
) {
  if (job.threadRepliedAt) {
    return;
  }
  const logThread = (status: string) =>
    console.log(
      JSON.stringify({
        timestamp: new Date().toISOString(),
        taskGid: job.asanaTaskGid,
        kind: "thread-reply",
        status,
      }),
    );
  const thread = slackThreadFromNotes(notes);
  if (!thread || !job.dmChannel) {
    logThread(thread ? "no-dm-channel" : "no-thread-link");
    return;
  }
  const result = await sendTestDriveThreadReply(
    {
      channel: thread.channel,
      threadTs: thread.threadTs,
      slackUserId: slackUserIdFromNotes(notes),
      dmLink: `https://${thread.host}/archives/${job.dmChannel}`,
    },
    options.slack,
  );
  if (result.status !== "sent") {
    logThread(result.status);
    return;
  }
  job.threadRepliedAt = new Date().toISOString();
  await persistJob(options.store, job);
  logThread("sent");
}

// Posts the admin channel message for the task. It is best effort: a failure is logged and never
// changes the DMs or the job result.
async function postAdminMessageSafely(
  job: AsanaAccountJob,
  notes: string,
  store: SafPocStore,
  options: AsanaCallOptions,
) {
  const emails = customerEmailsFor(notes);
  try {
    const outcome = await postAdminAccountMessageOnce(
      store,
      {
        taskGid: job.asanaTaskGid,
        customerName: customerNameFromNotes(notes),
        requestType: requestTypeFromNotes(notes),
        slackUserId: slackUserIdFromNotes(notes) || undefined,
        requesterName: requesterNameFromNotes(notes) || undefined,
        accounts: allSlots(job).map((slot, index) => ({
          account: signInName(slot),
          email: emails[index] || undefined,
        })),
      },
      { slack: options.slack },
    );
    console.log(
      JSON.stringify({ timestamp: new Date().toISOString(), taskGid: job.asanaTaskGid, kind: "admin-message", status: outcome }),
    );
  } catch (error) {
    console.error(
      JSON.stringify({
        timestamp: new Date().toISOString(),
        taskGid: job.asanaTaskGid,
        kind: "admin-message",
        error: error instanceof Error ? error.message : "unknown_error",
      }),
    );
  }
}

// Checks SailPoint's auth-user record to see whether the customer has set a password or logged in.
export async function isAuthUserActivated(
  identityId: string | null,
  options: AsanaCallOptions = {},
): Promise<boolean> {
  if (!identityId) {
    return false;
  }
  const client = options.client ?? sailPointClientForDesk();
  const authUser = (await client.request("GET", `/auth-users/v1/${encodeURIComponent(identityId)}`)) as {
    lastPasswordChangeDate?: unknown;
    lastLoginTimestamp?: unknown;
  };
  const hasPassword =
    typeof authUser.lastPasswordChangeDate === "string" && Boolean(authUser.lastPasswordChangeDate.trim());
  const hasLogin =
    Boolean(authUser.lastLoginTimestamp) &&
    (typeof authUser.lastLoginTimestamp === "string" || typeof authUser.lastLoginTimestamp === "number");
  const current = authUser as { currentLoginTimestamp?: unknown };
  const hasCurrentLogin =
    Boolean(current.currentLoginTimestamp) &&
    (typeof current.currentLoginTimestamp === "string" || typeof current.currentLoginTimestamp === "number");
  return hasPassword || hasLogin || hasCurrentLogin;
}

// What Reset OTP needs to decide: when the current code was issued, and whether the customer has
// already set a password. The password check reads SailPoint's auth-user record for the identity.
export async function resetOtpStateFor(
  input: { taskGid: string; index: number },
  options: AsanaCallOptions = {},
): Promise<ResetOtpState> {
  const gid = asanaTaskGid(input.taskGid);
  const store = options.store ?? defaultJobStore();
  const saved = (await store.load()).find((item) => item.asanaTaskGid === gid);
  const slot = saved && !saved.failed ? allSlots(saved)[input.index] : undefined;
  if (!slot) {
    throw new Error("No account was found for this task.");
  }
  let passwordSetAt: string | null = null;
  if (slot.identityId) {
    const client = options.client ?? sailPointClientForDesk();
    const authUser = (await client.request("GET", `/auth-users/v1/${encodeURIComponent(slot.identityId)}`)) as {
      lastPasswordChangeDate?: unknown;
    };
    passwordSetAt = typeof authUser.lastPasswordChangeDate === "string" && authUser.lastPasswordChangeDate
      ? authUser.lastPasswordChangeDate
      : null;
  }
  return { codeIssuedAt: slot.resetIssuedAt ?? null, passwordSetAt };
}

// Issues a new one-time code for one account of a task and returns the DM that shows it. The code
// is not saved: the job already drops codes once the DM is sent, and the DM is the only copy.
export async function refreshResetOtpDm(
  input: { taskGid: string; index: number },
  options: AsanaCallOptions = {},
): Promise<{ message: SlackMessage }> {
  const gid = asanaTaskGid(input.taskGid);
  return withTaskLock(gid, async () => {
    const store = options.store ?? defaultJobStore();
    const desk = options.desk ?? (await loadAsanaDesk());
    const gap = deskGap(desk);
    if (gap) {
      throw new Error(`The back desk is not set up (${gap}).`);
    }
    const saved = (await store.load()).find((item) => item.asanaTaskGid === gid);
    const slot = saved && !saved.failed ? allSlots(saved)[input.index] : undefined;
    if (!saved || !slot) {
      throw new Error("No account was found for this task.");
    }
    const client = options.client ?? sailPointClientForDesk();
    const token = asanaAccessToken(options.token, desk);
    const notes = (await fetchAsanaTask(gid, token, options.fetchImpl ?? fetch, true)).notes ?? "";
    const code = await issueResetCode(client, slot);
    // The new issue time is saved, so the next press knows when this code expires. The code itself is not.
    await persistJob(store, saved);
    const internal = isInternalRequest(notes);
    const emails = internal ? [] : customerEmailsFor(notes);
    return {
      message: testDriveDmMessage({
        slackUserId: slackUserIdFromNotes(notes),
        customerName: internal ? "" : customerNameFromNotes(notes),
        tenantLink: tenantLink(desk),
        internal,
        account: { account: signInName(slot), code, email: emails[input.index] || undefined },
      }),
    };
  });
}

// Sends the code again for a task that is already Implemented. Use it only when the
// first DM did not arrive. Each send issues a new 60-minute code.
export async function resendAsanaDm(taskGid: string, options: AsanaCallOptions = {}): Promise<AsanaAccountStatus> {
  const gid = asanaTaskGid(taskGid);
  return withTaskLock(gid, async () => {
    const store = options.store ?? defaultJobStore();
    const desk = options.desk ?? await loadAsanaDesk();
    const gap = deskGap(desk);
    if (gap) {
      return notReady(gid, gap);
    }
    const client = options.client ?? sailPointClientForDesk();
    const saved = (await store.load()).find((item) => item.asanaTaskGid === gid);
    const job = saved ?? (await recoverJob(gid, { ...options, client, desk }));
    if (!job) {
      throw new Error("No account was found for this task. Retry the request instead.");
    }
    if (job.failed) {
      throw new Error("This task was declined. Retry the request instead of resending the DM.");
    }
    if (!job.commented) {
      throw new Error("The account is still being set up. Resend the DM after the task is Implemented.");
    }
    // A resend is for the whole request: every account gets a new code and its own DM.
    for (const slot of allSlots(job)) {
      slot.resetCode = await issueResetCode(client, slot);
      slot.resetCodeError = "";
      slot.dmSentAt = undefined;
    }
    job.dmSentAt = undefined;
    await releaseDmSendClaim(options, gid);
    const notes = await writeTaskResult(job, { ...options, client, desk });
    await deliverDm(job, notes, { ...options, store, desk });
    clearPassword(job);
    await persistJob(store, job);
    return statusOf(job);
  });
}

type FirstCodeGate = { action: "proceed" } | { action: "stop"; detail: string } | { action: "wait" };

// A server that stops because another server holds the job saves only its stop onto the stored
// copy. Its own copy may be older than the other server's saves, so it must not write the whole
// job back and erase the codes or the sent state that the other server saved.
async function saveStopOnStoredCopy(store: JobStore, job: AsanaAccountJob, detail: string) {
  job.commented = true;
  job.detail = detail;
  const latest = (await store.load()).find((item) => item.asanaTaskGid === job.asanaTaskGid);
  if (latest && !latest.commented) {
    latest.commented = true;
    latest.detail = detail;
    await persistJob(store, latest);
  }
}

// A task that is already Implemented gets no new code, even if a server finds its account
// in the tenant with no local job. The claim stops two servers from both sending the code.
async function gateFirstCode(
  job: AsanaAccountJob,
  options: AsanaCallOptions & { desk: AsanaDeskConfig },
): Promise<FirstCodeGate> {
  let current: string;
  try {
    current = await describeTaskStatus(job.asanaTaskGid, {
      token: options.token,
      fetchImpl: options.fetchImpl,
      projectGid: options.projectGid,
      desk: options.desk,
    });
  } catch {
    // A temporary Asana error pauses the job. Declining the task here would be wrong.
    return { action: "wait" };
  }
  if (current.trim().toLowerCase() === options.desk.doneStatus.trim().toLowerCase()) {
    return { action: "stop", detail: `The task is already ${options.desk.doneStatus}. No code was issued.` };
  }
  const store = claimStore(options);
  if (!store) {
    return { action: "proceed" };
  }
  // The create is atomic in DynamoDB (attribute_not_exists). Only one server can win it. A
  // second server that loads the same job gets "stop", even though it has the same createdAt.
  const key = firstCodeClaimKey(job.asanaTaskGid);
  try {
    const created = await store.create(key, {
      claimedAt: new Date().toISOString(),
    });
    if (created) {
      return { action: "proceed" };
    }
  } catch {
    return { action: "wait" };
  }
  // If the claiming server crashed before sending the DM, the claim stays until cleared by hand.
  // Log a warning once a claim is older than 15 minutes so an operator can spot and clear it.
  await warnIfStaleClaim(store, key, job.asanaTaskGid);
  return {
    action: "stop",
    detail: "Another server is handling this task. The access details are sent from there.",
  };
}

const STALE_CLAIM_WARN_MS = 15 * 60 * 1000;

function claimStore(options: AsanaCallOptions): SafPocStore | null {
  if (options.claims !== undefined) {
    return options.claims;
  }
  // Only a deployed server shares state between instances. Locally there is one process.
  return process.env.SAF_POC_TABLE_NAME?.trim() ? getSafPocStore() : null;
}

function firstCodeClaimKey(taskGid: string): string {
  return `ASANA_DM_CLAIM#${taskGid}`;
}

// A failed job never reached the DM, so its claim is released before a retry. Otherwise the
// retry could never win the claim again.
async function releaseFirstCodeClaim(options: AsanaCallOptions, taskGid: string) {
  const store = claimStore(options);
  if (store) {
    await store.delete(firstCodeClaimKey(taskGid));
  }
}

// One send per task. The claim is taken after the codes are saved and before the DM goes out,
// so a second server that loads the job with its codes cannot send them again.
function dmSendClaimKey(taskGid: string): string {
  return `ASANA_DM_SENT#${taskGid}`;
}

type DmSendClaim = "won" | "lost" | "error";

async function claimDmSend(taskGid: string, options: AsanaCallOptions): Promise<DmSendClaim> {
  const store = claimStore(options);
  // Locally there is one process, so there is no second sender to stop.
  if (!store) {
    return "won";
  }
  const key = dmSendClaimKey(taskGid);
  try {
    if (await store.create(key, { claimedAt: new Date().toISOString() })) {
      return "won";
    }
  } catch {
    // The claim is unknown, so nothing is sent. The next pass tries again.
    return "error";
  }
  await warnIfStaleClaim(store, key, taskGid);
  return "lost";
}

// Resend DM is the only path that sends again. It clears the claim first, so the full resend
// is not blocked by the send that came before it.
async function releaseDmSendClaim(options: AsanaCallOptions, taskGid: string) {
  const store = claimStore(options);
  if (store) {
    await store.delete(dmSendClaimKey(taskGid));
  }
}

// If a claiming server crashed, its claim stays until cleared. Log a warning once a claim is
// older than 15 minutes so an operator can spot it. Logging never changes the outcome.
async function warnIfStaleClaim(store: SafPocStore, key: string, taskGid: string) {
  try {
    const existing = await store.get<{ claimedAt?: string }>(key);
    const claimedMs = existing?.claimedAt ? Date.parse(existing.claimedAt) : Number.NaN;
    if (Number.isFinite(claimedMs) && Date.now() - claimedMs > STALE_CLAIM_WARN_MS) {
      console.warn(
        JSON.stringify({
          kind: "asana-dm-claim-stale",
          taskGid,
          claimKey: key,
          claimedAt: existing?.claimedAt,
        }),
      );
    }
  } catch {
    // Logging is best effort; do not turn a stop into a wait.
  }
}

async function failTask(
  job: AsanaAccountJob,
  store: JobStore,
  message: string,
  options: AsanaCallOptions & { desk: AsanaDeskConfig },
) {
  try {
    const current = await describeTaskStatus(job.asanaTaskGid, {
      token: options.token,
      fetchImpl: options.fetchImpl,
      projectGid: options.projectGid,
      desk: options.desk,
    });
    if (current.trim().toLowerCase() === options.desk.doneStatus.trim().toLowerCase()) {
      clearPassword(job);
      job.failed = false;
      job.detail = `The task is already ${options.desk.doneStatus}.`;
      await persistJob(store, job);
      return;
    }
  } catch {
    // An unreadable status must not stop the failure from being recorded on the task.
  }
  job.failed = true;
  job.commented = true;
  job.detail = message;
  await persistJob(store, job);
  const token = asanaAccessToken(options.token, options.desk);
  try {
    await writeTaskErrorNotes(job.asanaTaskGid, message, options);
  } catch (error) {
    const reason = error instanceof Error ? error.message : "Asana did not save the error in the description.";
    job.detail = `${message} ${reason}`;
  }
  try {
    await commentAsanaOnce(job.asanaTaskGid, `SAF Test Drive\n${message}`, token, options.fetchImpl);
  } catch (error) {
    const reason = error instanceof Error ? error.message : "Asana did not save the comment.";
    job.detail = `${message} ${reason}`;
  }
  let declined = false;
  try {
    await setTaskStatus(job.asanaTaskGid, options.desk.declinedStatus, options);
    declined = true;
  } catch (error) {
    const reason = error instanceof Error ? error.message : "Asana did not set Declined.";
    job.detail = `${job.detail} ${reason}`;
  }
  // The requester is told only once the task really is Declined.
  if (declined) {
    const result = await notifyDeclinedTask(job.asanaTaskGid, message, options);
    lastDelivery.set(job, { ...result, detail: `Decline notice: ${result.detail}` });
  }
  await persistJob(store, job);
}

// Tells the requester by Slack DM that the task was declined, with the reason. The team
// already has the reason in the task notes and comment. A failed DM is noted on the task.
export async function notifyDeclinedTask(
  taskGid: string,
  reason: string,
  options: AsanaCallOptions & { desk?: AsanaDeskConfig } = {},
): Promise<DmResult> {
  const desk = options.desk ?? await loadAsanaDesk();
  const token = asanaAccessToken(options.token, desk);
  const fetchImpl = options.fetchImpl ?? fetch;
  let notes = "";
  try {
    notes = (await fetchAsanaTask(taskGid, token, fetchImpl, true)).notes ?? "";
  } catch {
    // Without the notes there is no Slack User ID, and the result says so.
  }
  // Every decline is posted in the submission thread. Without a thread link there is nowhere to post,
  // so the notice is logged and the Asana comment stays as the record.
  const thread = slackThreadFromNotes(notes);
  const result: DmResult = thread
    ? await sendDeclineThreadReply(
        { channel: thread.channel, threadTs: thread.threadTs, slackUserId: slackUserIdFromNotes(notes), reason },
        options.slack,
      )
    : {
        status: "no_thread",
        detail: "The task has no Slack thread link, so the decline was not posted in Slack. The Asana comment holds the reason.",
      };
  console.log(
    JSON.stringify({
      timestamp: new Date().toISOString(),
      taskGid,
      kind: "decline",
      deliveryStatus: result.status,
    }),
  );
  if (result.status !== "sent") {
    const at = new Date().toISOString();
    try {
      await commentAsanaOnce(
        taskGid,
        `SAF Test Drive\nThe decline notice was not posted in Slack at ${at}. ${result.detail}`,
        token,
        fetchImpl,
      );
    } catch {
      // The webhook log and the server log still hold the outcome.
    }
  }
  return result;
}

export async function declineAsanaTask(taskGid: string, options: AsanaCallOptions = {}): Promise<void> {
  const desk = options.desk ?? await loadAsanaDesk();
  await setTaskStatus(taskGid, desk.declinedStatus, { ...options, desk });
}

// What the requester types as the username. The identity's real username is used once it is
// known; until then it is the account name.
function signInName(slot: AccountSlot): string {
  return slot.username || (slot.refs.accountNameIsEmail ? slot.user.email : slot.user.id);
}

function clearPassword(job: AsanaAccountJob) {
  job.commented = true;
  for (const slot of allSlots(job)) {
    slot.resetCode = "";
  }
}

// The expiry records use the shared table. Locally there is one process, so none is kept.
function expiryStoreFor(options: AsanaCallOptions): SafPocStore | null {
  if (options.expiry !== undefined) {
    return options.expiry;
  }
  return process.env.SAF_POC_TABLE_NAME?.trim() ? getSafPocStore() : null;
}

// The reset code is issued for the identity's username, and SailPoint answers HTTP 400 ("invalid or
// disabled") for a name that is not one. The username can be the short id or the email, depending
// on the tenant's identity profile, so each likely name is tried and the one that works is kept.
// That name is also what the requester is told to type.
async function issueResetCode(client: SailClient, slot: AccountSlot): Promise<string> {
  const candidates = [
    ...new Set(
      [signInName(slot), slot.user.id, slot.user.email].map((name) => name.trim()).filter(Boolean),
    ),
  ];
  let lastError: unknown;
  for (const candidate of candidates) {
    try {
      const code = await passwordResetCode(client, candidate);
      slot.username = candidate;
      slot.resetIssuedAt = new Date().toISOString();
      return code;
    } catch (error) {
      lastError = error;
      if (!(error instanceof SailPointApiError) || error.status !== 400) {
        throw error;
      }
    }
  }
  throw lastError;
}

async function passwordResetCode(client: SailClient, userId: string): Promise<string> {
  const response = await client.request("POST", "/v2025/generate-password-reset-token/digit", {
    userId,
    length: 6,
    durationMinutes: DIGIT_TOKEN_DURATION_MINUTES,
  });
  const code =
    response && typeof response === "object" && "digitToken" in response
      ? String((response as { digitToken?: unknown }).digitToken ?? "").trim()
      : "";
  if (!code) {
    throw new Error("SailPoint did not return a reset code.");
  }
  return code;
}

export function statusField(
  fields: AsanaCustomField[],
  names: { triggerStatus: string; workingStatus: string; doneStatus: string },
): AsanaCustomField | null {
  const wanted = [names.triggerStatus, names.workingStatus, names.doneStatus].map((name) =>
    name.trim().toLowerCase(),
  );
  return (
    fields.find((field) => {
      const options = (field.enum_options ?? []).map((option) => (option.name ?? "").trim().toLowerCase());
      return wanted.every((name) => options.includes(name));
    }) ?? null
  );
}

export function fieldByName(fields: AsanaCustomField[], name: string): AsanaCustomField | null {
  const wanted = name.trim().toLowerCase();
  return fields.find((field) => (field.name ?? "").trim().toLowerCase() === wanted) ?? null;
}

export async function describeTaskStatus(
  taskGid: string,
  options: AsanaCallOptions = {},
): Promise<string> {
  const desk = options.desk ?? await loadAsanaDesk();
  const token = asanaAccessToken(options.token, desk);
  const fetchImpl = options.fetchImpl ?? fetch;
  const task = await fetchAsanaTask(taskGid, token, fetchImpl, true);
  const taskTypeStatus = task.custom_type_status_option?.name?.trim() ?? "";
  if (taskTypeStatus) {
    return taskTypeStatus;
  }
  const projectGid = await resolveProjectGid(
    token,
    fetchImpl,
    options.projectGid || task.memberships?.find((membership) => membership.project?.gid)?.project?.gid,
    desk,
  );
  const fields = await projectCustomFields(projectGid, token, fetchImpl);
  const status = statusField(fields, desk);
  if (status?.gid) {
    const value = (task.custom_fields ?? []).find((field) => field.gid === status.gid);
    return (value?.enum_value?.name || value?.display_value || "").trim();
  }
  return sectionName(task, projectGid, desk).trim();
}

export async function taskHasTriggerStatus(
  taskGid: string,
  options: AsanaCallOptions = {},
): Promise<boolean> {
  const desk = options.desk ?? await loadAsanaDesk();
  const name = await describeTaskStatus(taskGid, options);
  return name.toLowerCase() === desk.triggerStatus.trim().toLowerCase();
}

function sectionName(task: AsanaTask, projectGid: string, desk: AsanaDeskConfig): string {
  const memberships = task.memberships ?? [];
  const inProject = memberships.find((membership) => membership.project?.gid === projectGid);
  if (inProject?.section?.name) {
    return inProject.section.name;
  }
  const known = [desk.triggerStatus, desk.workingStatus, desk.doneStatus].map((name) =>
    name.trim().toLowerCase(),
  );
  const named = memberships.find((membership) =>
    known.includes((membership.section?.name ?? "").trim().toLowerCase()),
  );
  return named?.section?.name || memberships.find((membership) => membership.section?.name)?.section?.name || "";
}

async function setTaskStatus(taskGid: string, statusName: string, options: AsanaCallOptions) {
  const desk = options.desk ?? await loadAsanaDesk();
  const token = asanaAccessToken(options.token, desk);
  const fetchImpl = options.fetchImpl ?? fetch;
  const projectGid = await resolveProjectGid(token, fetchImpl, options.projectGid, desk);
  const task = await fetchAsanaTask(taskGid, token, fetchImpl, true);
  if (task.custom_type_status_option) {
    await putTaskTypeStatus(taskGid, task, statusName, projectGid, token, fetchImpl);
    return;
  }
  const fields = await projectCustomFields(projectGid, token, fetchImpl);
  const status = statusField(fields, desk);
  if (status?.gid) {
    await putCustomFields(
      taskGid,
      { [requireGid(status, "status")]: enumOptionGid(status, statusName) },
      token,
      fetchImpl,
    );
    return;
  }
  await moveTaskToNamedSection(taskGid, statusName, projectGid, token, fetchImpl);
}

async function taskTypeStatusOptionGid(
  task: AsanaTask,
  statusName: string,
  projectGid: string,
  token: string,
  fetchImpl: typeof fetch,
): Promise<string> {
  type StatusOption = { gid?: string; name?: string; enabled?: boolean };
  type TaskType = { gid?: string; status_options?: StatusOption[] };
  const optFields = encodeURIComponent(
    "name,status_options,status_options.gid,status_options.name,status_options.enabled",
  );
  const headers = { Authorization: `Bearer ${token}`, Accept: "application/json" };
  const wanted = statusName.trim().toLowerCase();
  const find = (types: TaskType[]) => {
    for (const type of types) {
      const option = (type.status_options ?? []).find(
        (item) =>
          item.enabled !== false &&
          item.gid &&
          item.gid !== "undefined" &&
          (item.name ?? "").trim().toLowerCase() === wanted,
      );
      if (option?.gid) {
        return option.gid;
      }
    }
    return "";
  };
  const listed = await fetchImpl(`${ASANA_API}/custom_types?project=${projectGid}&opt_fields=${optFields}`, {
    headers,
  });
  if (!listed.ok) {
    throw new Error(`Asana did not return the task types (${listed.status}).`);
  }
  const types = ((await listed.json()) as { data?: TaskType[] }).data ?? [];
  const own = task.custom_type?.gid ? types.filter((type) => type.gid === task.custom_type?.gid) : types;
  const found = find(own.length > 0 ? own : types);
  if (found) {
    return found;
  }
  if (task.custom_type?.gid) {
    const single = await fetchImpl(`${ASANA_API}/custom_types/${task.custom_type.gid}?opt_fields=${optFields}`, {
      headers,
    });
    if (single.ok) {
      const type = ((await single.json()) as { data?: TaskType }).data;
      const option = type ? find([type]) : "";
      if (option) {
        return option;
      }
    }
  }
  throw new Error(`Asana status "${statusName}" was not found.`);
}

async function putTaskTypeStatus(
  taskGid: string,
  task: AsanaTask,
  statusName: string,
  projectGid: string,
  token: string,
  fetchImpl: typeof fetch,
) {
  const optionGid = await taskTypeStatusOptionGid(task, statusName, projectGid, token, fetchImpl);
  const response = await fetchImpl(`${ASANA_API}/tasks/${taskGid}`, {
    method: "PUT",
    headers: {
      Authorization: `Bearer ${token}`,
      Accept: "application/json",
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      data: { resource_subtype: "custom", custom_type_status_option: optionGid },
    }),
  });
  if (!response.ok) {
    throw new Error(`Asana did not set the status ${statusName} (${response.status}).`);
  }
}

async function writeAccountField(
  job: AsanaAccountJob,
  options: AsanaCallOptions & { desk: AsanaDeskConfig },
) {
  const token = asanaAccessToken(options.token, options.desk);
  const fetchImpl = options.fetchImpl ?? fetch;
  const projectGid = await resolveProjectGid(token, fetchImpl, options.projectGid, options.desk);
  const fields = await projectCustomFields(projectGid, token, fetchImpl);
  const account = requireNamedField(fields, options.desk.accountField);
  await putCustomFields(
    job.asanaTaskGid,
    { [requireGid(account, options.desk.accountField)]: allSlots(job).map((slot) => signInName(slot)).join(", ") },
    token,
    fetchImpl,
  );
}

async function recoverJob(
  taskGid: string,
  options: AsanaCallOptions & { client: SailClient; desk: AsanaDeskConfig },
): Promise<AsanaAccountJob | null> {
  const token = asanaAccessToken(options.token, options.desk);
  const fetchImpl = options.fetchImpl ?? fetch;
  const task = await fetchAsanaTask(taskGid, token, fetchImpl, true);
  const projectGid = await resolveProjectGid(
    token,
    fetchImpl,
    options.projectGid || task.memberships?.find((membership) => membership.project?.gid)?.project?.gid,
    options.desk,
  );
  const fields = await projectCustomFields(projectGid, token, fetchImpl);
  const accountField = fieldByName(fields, options.desk.accountField);
  const value = (task.custom_fields ?? []).find((field) => field.gid === accountField?.gid);
  // A request with several accounts stores them comma-joined. Recovery restores each one. An entry
  // is a short username (new accounts) or a full email (older accounts).
  const names = [
    ...new Set(
      (value?.text_value || value?.display_value || "")
        .split(/[\s,;]+/)
        .map((entry) => entry.trim().toLowerCase())
        .filter((entry) => EMAIL.test(entry) || ACCOUNT_USERNAME.test(entry)),
    ),
  ].slice(0, MAX_ACCOUNTS_PER_REQUEST);
  const found: CreateResult[] = [];
  for (const name of names) {
    const account = await findTestAccountByName(options.client, name);
    if (account) {
      found.push(account);
    }
  }
  const [first, ...others] = found;
  if (!first) {
    return null;
  }
  return {
    asanaTaskGid: taskGid,
    user: first.user,
    refs: first.refs,
    sailPointTaskId: null,
    processed: false,
    inviteSent: false,
    inviteError: null,
    attempt: 0,
    commented: false,
    detail: "Account already exists for this Asana task.",
    createdAt: new Date().toISOString(),
    ...(others.length > 0 ? { companions: others.map(slotFrom) } : {}),
  };
}

// Returns the task description as it was before the write, which holds the requester's Slack User ID.
async function writeTaskResult(
  job: AsanaAccountJob,
  options: AsanaCallOptions & { desk: AsanaDeskConfig },
): Promise<string> {
  if (!options.desk.tenantLinkField) {
    throw new Error("Set the tenant link field in the back desk.");
  }
  const token = asanaAccessToken(options.token, options.desk);
  const fetchImpl = options.fetchImpl ?? fetch;
  const projectGid = await resolveProjectGid(token, fetchImpl, options.projectGid, options.desk);
  const fields = await projectCustomFields(projectGid, token, fetchImpl);
  const task = await fetchAsanaTask(job.asanaTaskGid, token, fetchImpl, true);
  const taskType = Boolean(task.custom_type_status_option);
  const status = taskType ? null : statusField(fields, options.desk);
  const account = requireNamedField(fields, options.desk.accountField);
  const code = requireNamedField(fields, options.desk.codeField);
  const link = requireNamedField(fields, options.desk.tenantLinkField);
  const drive = requireNamedField(fields, DRIVE_STATUS_FIELD);
  const linkValue = tenantLink(options.desk);
  const slots = allSlots(job);
  const values: Record<string, string> = {
    [requireGid(account, options.desk.accountField)]: slots.map((slot) => signInName(slot)).join(", "),
    [requireGid(code, options.desk.codeField)]: slots.map((slot) => slot.resetCode ?? "").join(", "),
    [requireGid(link, options.desk.tenantLinkField)]: linkValue,
    [requireGid(drive, DRIVE_STATUS_FIELD)]: enumOptionGid(drive, DRIVE_STATUS_DONE),
  };
  const emails = customerEmailsFor(task.notes ?? "");
  const notes = withCustomerEmailBlock(
    appendFulfillmentNotes(task.notes ?? "", {
      tenantLink: linkValue,
      accounts: slots.map((slot) => ({
        sandboxAccount: signInName(slot),
        initialPassword: slot.resetCode ?? "",
      })),
    }),
    slots.map((slot, index) => ({ email: emails[index] ?? "", username: signInName(slot) })),
  );
  // Fields and the description are written first. The status changes only after
  // this update succeeds, so a task is never Implemented without its notes.
  await putCustomFields(job.asanaTaskGid, values, token, fetchImpl, notes);
  if (taskType) {
    await putTaskTypeStatus(job.asanaTaskGid, task, options.desk.doneStatus, projectGid, token, fetchImpl);
  } else if (status?.gid) {
    await putCustomFields(
      job.asanaTaskGid,
      { [requireGid(status, "status")]: enumOptionGid(status, options.desk.doneStatus) },
      token,
      fetchImpl,
    );
  } else {
    await moveTaskToNamedSection(job.asanaTaskGid, options.desk.doneStatus, projectGid, token, fetchImpl);
  }
  // The DM reads the Slack user, the customer name and the customer emails from these notes.
  return notes;
}

async function moveTaskToNamedSection(
  taskGid: string,
  sectionName: string,
  projectGid: string,
  token: string,
  fetchImpl: typeof fetch,
) {
  const sectionGid = await findSectionGid(token, projectGid, sectionName, fetchImpl);
  const response = await fetchImpl(`${ASANA_API}/sections/${sectionGid}/addTask`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json",
      Accept: "application/json",
    },
    body: JSON.stringify({ data: { task: taskGid } }),
  });
  if (!response.ok) {
    throw new Error(`Asana did not move the task to ${sectionName} (${response.status}).`);
  }
}

function requireNamedField(fields: AsanaCustomField[], name: string): AsanaCustomField {
  const field = fieldByName(fields, name);
  if (!field?.gid) {
    throw new Error(`Asana field "${name}" was not found.`);
  }
  return field;
}

function requireGid(field: AsanaCustomField, label: string): string {
  if (!field.gid) {
    throw new Error(`Asana field "${label}" was not found.`);
  }
  return field.gid;
}

function enumOptionGid(field: AsanaCustomField, name: string): string {
  const option = (field.enum_options ?? []).find(
    (item) => (item.name ?? "").trim().toLowerCase() === name.trim().toLowerCase(),
  );
  if (!option?.gid) {
    throw new Error(`Asana status "${name}" was not found.`);
  }
  return option.gid;
}

async function projectCustomFields(
  projectGid: string,
  token: string,
  fetchImpl: typeof fetch = fetch,
): Promise<AsanaCustomField[]> {
  const response = await fetchImpl(
    `${ASANA_API}/projects/${projectGid}/custom_field_settings?opt_fields=${encodeURIComponent(
      "custom_field.gid,custom_field.name,custom_field.resource_subtype,custom_field.enum_options.gid,custom_field.enum_options.name",
    )}&limit=100`,
    { headers: { Authorization: `Bearer ${token}`, Accept: "application/json" } },
  );
  if (!response.ok) {
    throw new Error(`Asana did not return project fields (${response.status}).`);
  }
  const body = (await response.json()) as {
    data?: Array<{ custom_field?: AsanaCustomField }>;
  };
  return (body.data ?? []).flatMap((setting) => (setting.custom_field ? [setting.custom_field] : []));
}

const FULFILLMENT_MARKER = "--- FULFILLMENT DETAILS ---";
const FULFILLMENT_END_MARKER = "--- END FULFILLMENT DETAILS ---";

// Power Automate parses the notes, so a task must only ever hold one fulfillment block.
// Blocks written before the end marker existed run to the end of the notes.
function replaceFulfillmentBlock(existingNotes: string, lines: string[]): string {
  const block = `${FULFILLMENT_MARKER}\n${lines.join("\n")}\n${FULFILLMENT_END_MARKER}\n`;
  const start = existingNotes.indexOf(FULFILLMENT_MARKER);
  let kept = existingNotes.replace(/\s+$/, "");
  if (start >= 0) {
    const end = existingNotes.indexOf(FULFILLMENT_END_MARKER, start);
    const before = existingNotes.slice(0, start).replace(/\s+$/, "");
    const after = end >= 0
      ? existingNotes.slice(end + FULFILLMENT_END_MARKER.length).replace(/^\s+|\s+$/g, "")
      : "";
    kept = [before, after].filter(Boolean).join("\n");
  }
  return kept ? `${kept}\n${block}` : block;
}

function appendFulfillmentError(existingNotes: string, reason: string): string {
  const reasonLine = reason.replace(/\s+/g, " ").trim();
  return replaceFulfillmentBlock(existingNotes, ["STATUS: DECLINED", `REASON: ${reasonLine}`]);
}

export async function writeTaskErrorNotes(
  taskGid: string,
  reason: string,
  options: AsanaCallOptions = {},
): Promise<void> {
  const desk = options.desk ?? await loadAsanaDesk();
  const token = asanaAccessToken(options.token, desk);
  const fetchImpl = options.fetchImpl ?? fetch;
  const task = await fetchAsanaTask(taskGid, token, fetchImpl, true);
  await putTaskNotes(taskGid, appendFulfillmentError(task.notes ?? "", reason), token, fetchImpl);
}

async function putTaskNotes(
  taskGid: string,
  notes: string,
  token: string,
  fetchImpl: typeof fetch,
) {
  if (!token) {
    throw new Error("Set the Asana access token in the back desk.");
  }
  const response = await fetchImpl(`${ASANA_API}/tasks/${taskGid}`, {
    method: "PUT",
    headers: {
      Authorization: `Bearer ${token}`,
      Accept: "application/json",
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ data: { notes } }),
  });
  if (!response.ok) {
    throw new Error(`Asana did not update the task description (${response.status}).`);
  }
}

// One SANDBOX_ACCOUNT and INITIAL_PASSWORD pair per account, in order. A single-account
// request writes the same block as before.
function appendFulfillmentNotes(
  existingNotes: string,
  details: {
    tenantLink: string;
    accounts: Array<{ sandboxAccount: string; initialPassword: string }>;
  },
): string {
  const accountLines = details.accounts.flatMap((entry) => [
    `SANDBOX_ACCOUNT: ${entry.sandboxAccount}`,
    `INITIAL_PASSWORD: ${entry.initialPassword}`,
  ]);
  return replaceFulfillmentBlock(existingNotes, [
    "STATUS: APPROVED",
    `TENANT_LINK: ${details.tenantLink}`,
    ...accountLines,
  ]);
}

async function putCustomFields(
  taskGid: string,
  values: Record<string, string>,
  token: string,
  fetchImpl: typeof fetch = fetch,
  notes?: string,
) {
  if (!token) {
    throw new Error("Set the Asana access token in the back desk.");
  }
  const data: { custom_fields: Record<string, string>; notes?: string } = { custom_fields: values };
  if (notes !== undefined) {
    data.notes = notes;
  }
  const response = await fetchImpl(`${ASANA_API}/tasks/${taskGid}`, {
    method: "PUT",
    headers: {
      Authorization: `Bearer ${token}`,
      Accept: "application/json",
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ data }),
  });
  if (!response.ok) {
    throw new Error(`Asana did not update the task (${response.status}).`);
  }
}

async function resolveProjectGid(
  token: string,
  fetchImpl: typeof fetch,
  projectGid: string | undefined,
  desk: AsanaDeskConfig,
): Promise<string> {
  const given = projectGid?.trim() || "";
  if (given) {
    return given;
  }
  const stored = (await defaultWebhookStore().load())?.projectGid?.trim() ?? "";
  if (stored) {
    return stored;
  }
  const fromEnv = process.env.ASANA_PROJECT_GID?.trim() || "";
  try {
    return await findProjectGid(token, desk.projectName || DEFAULT_ASANA_PROJECT_NAME, fetchImpl);
  } catch (error) {
    if (fromEnv) {
      return fromEnv;
    }
    throw error;
  }
}

async function leadSeEmail(
  lead: LeadSe,
  token = "",
  fetchImpl: typeof fetch = fetch,
): Promise<string> {
  const asanaToken = asanaAccessToken(token);
  if (EMAIL.test(lead.email)) {
    return lead.email;
  }
  if (!lead.gid) {
    throw new Error("The task needs a Lead SE.");
  }
  if (!asanaToken) {
    throw new Error("Set the Asana access token in the back desk.");
  }
  const response = await fetchImpl(
    `${ASANA_API}/users/${lead.gid}?opt_fields=${encodeURIComponent("email,name")}`,
    { headers: { Authorization: `Bearer ${asanaToken}`, Accept: "application/json" } },
  );
  if (!response.ok) {
    throw new Error(`Asana did not return the Lead SE (${response.status}).`);
  }
  const body = (await response.json()) as { data?: { email?: string } };
  const email = body.data?.email?.trim() ?? "";
  if (!EMAIL.test(email)) {
    throw new Error("The task needs a Lead SE.");
  }
  return email;
}

function statusOf(job: AsanaAccountJob): AsanaAccountStatus {
  const delivery = lastDelivery.get(job);
  return {
    accepted: true,
    asanaTaskGid: job.asanaTaskGid,
    userId: job.user.id,
    email: job.user.email,
    done: job.commented,
    failed: job.failed === true,
    detail: job.detail,
    ...(delivery ? { dmSent: delivery.status === "sent", dmDetail: delivery.detail } : {}),
  };
}

async function invitationAlreadySent(
  taskGid: string,
  token = process.env.ASANA_ACCESS_TOKEN?.trim() ?? "",
  fetchImpl: typeof fetch = fetch,
): Promise<boolean> {
  if (!token) {
    return false;
  }
  const response = await fetchImpl(
    `${ASANA_API}/tasks/${taskGid}/stories?opt_fields=text&limit=20`,
    { headers: { Authorization: `Bearer ${token}`, Accept: "application/json" } },
  );
  if (!response.ok) {
    return false;
  }
  const body = (await response.json()) as { data?: Array<{ text?: string }> };
  return (body.data ?? []).some((story) => (story.text ?? "").includes("Invitation sent"));
}

async function fetchAsanaTask(
  taskGid: string,
  token = "",
  fetchImpl: typeof fetch = fetch,
  includeStatus = false,
): Promise<AsanaTask> {
  const asanaToken = asanaAccessToken(token);
  if (!asanaToken) {
    throw new Error("Set the Asana access token in the back desk.");
  }
  const fields = includeStatus
    ? `${TASK_FIELDS},notes,custom_type.gid,custom_type.name,custom_type_status_option.gid,custom_type_status_option.name,custom_fields.gid,custom_fields.enum_value,custom_fields.enum_value.name,custom_fields.display_value,custom_fields.text_value,memberships.project.gid,memberships.section.gid,memberships.section.name`
    : TASK_FIELDS;
  const response = await fetchImpl(
    `${ASANA_API}/tasks/${taskGid}?opt_fields=${encodeURIComponent(fields)}`,
    { headers: { Authorization: `Bearer ${asanaToken}`, Accept: "application/json" } },
  );
  if (!response.ok) {
    throw new Error(`Asana did not return the task (${response.status}).`);
  }
  const body = (await response.json()) as { data?: AsanaTask };
  return body.data ?? {};
}

export async function commentAsanaOnce(
  taskGid: string,
  text: string,
  token = "",
  fetchImpl: typeof fetch = fetch,
): Promise<void> {
  const asanaToken = asanaAccessToken(token);
  if (!asanaToken) {
    throw new Error("Set the Asana access token in the back desk.");
  }
  const listed = await fetchImpl(
    `${ASANA_API}/tasks/${taskGid}/stories?opt_fields=text&limit=20`,
    { headers: { Authorization: `Bearer ${asanaToken}`, Accept: "application/json" } },
  );
  if (listed.ok) {
    const body = (await listed.json()) as { data?: Array<{ text?: string }> };
    if ((body.data ?? []).some((story) => story.text === text)) {
      return;
    }
  }
  const response = await fetchImpl(`${ASANA_API}/tasks/${taskGid}/stories`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${asanaToken}`,
      Accept: "application/json",
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ data: { text } }),
  });
  if (!response.ok) {
    throw new Error(`Asana did not save the account comment (${response.status}).`);
  }
}

/** Asana tasks for the company-level adoption report. Read-only; includes notes for in-memory parsing only. */
export async function listAdoptionReportTasks(
  options: AsanaCallOptions = {},
): Promise<import("@/lib/readonly-account/adoption-report").AdoptionReportTask[]> {
  const desk = options.desk ?? (await loadAsanaDesk());
  const gap = deskGap(desk);
  if (gap) {
    throw new Error(`The back desk is not set up (${gap}).`);
  }
  const token = asanaAccessToken(options.token, desk);
  const fetchImpl = options.fetchImpl ?? fetch;
  const projectGid = await resolveProjectGid(token, fetchImpl, options.projectGid, desk);
  const fields = [
    "gid",
    "created_at",
    "notes",
    "custom_type_status_option.name",
    "custom_fields.name",
    "custom_fields.display_value",
    "custom_fields.text_value",
    "custom_fields.enum_value.name",
    "custom_fields.people_value.name",
  ].join(",");
  const collected: import("@/lib/readonly-account/adoption-report").AdoptionReportTask[] = [];
  let offset: string | undefined;
  for (let page = 0; page < 50; page += 1) {
    const url = new URL(`${ASANA_API}/projects/${projectGid}/tasks`);
    url.searchParams.set("opt_fields", fields);
    url.searchParams.set("limit", "100");
    if (offset) {
      url.searchParams.set("offset", offset);
    }
    const response = await fetchImpl(url.toString(), {
      headers: { Authorization: `Bearer ${token}`, Accept: "application/json" },
    });
    if (!response.ok) {
      throw new Error(`Asana did not list project tasks (${response.status}).`);
    }
    const body = (await response.json()) as {
      data?: Array<{
        gid?: string;
        created_at?: string;
        notes?: string;
        custom_type_status_option?: { name?: string };
        custom_fields?: AsanaCustomField[];
      }>;
      next_page?: { offset?: string };
    };
    for (const task of body.data ?? []) {
      if (!task.gid) {
        continue;
      }
      const created = task.created_at?.slice(0, 10) ?? "";
      if (!created) {
        continue;
      }
      const status = task.custom_type_status_option?.name?.trim() ?? "";
      const customFields = task.custom_fields ?? [];
      const notes = task.notes ?? "";
      collected.push({
        taskGid: task.gid,
        cohortDate: created,
        status,
        notes,
        declineReason: null,
        submitterName: submitterNameFromCustomFields(customFields),
        sandboxFromField: customFieldTextByName(customFields, desk.accountField),
        requestType: requestTypeFromTask(notes, customFields, desk.requestForField),
      });
    }
    offset = body.next_page?.offset;
    if (!offset) {
      break;
    }
  }
  return collected;
}

function defaultJobPath(): string {
  return path.join(resolveAgentForgeDataDir(), "readonly-account-asana.json");
}
