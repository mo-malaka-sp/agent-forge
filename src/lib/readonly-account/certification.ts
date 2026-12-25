import {
  activateCampaign,
  certificationClaimKey,
  certificationClaimPrefix,
  createMachineAccountCampaign,
  findCampaignByName,
  findSourceId,
  getCampaign,
  getCertificationTask,
  listCampaignCertifications,
  reassignCertification,
  sharedCampaignName,
  type CampaignApi,
  type CampaignCertification,
  type MachineCampaign,
} from "@/lib/saf-poc/campaigns";
import {
  EXPIRY_PREFIX,
  updateExpiryRecord,
  type ExpiryAccount,
  type ExpiryRecord,
} from "@/lib/readonly-account/expiry";
import type { SafPocStore } from "@/lib/saf-poc/storage";
import { SailPointApiError } from "@/lib/saf-poc/sailpoint";

export const CERT_SOURCE_NAME = "AD GMSA Accounts";
// The campaign handed to new accounts, the one being built next, and the lock around creating either.
export const SHARED_CAMPAIGN_KEY = "READONLY_CERT_CAMPAIGN";
export const NEXT_CAMPAIGN_KEY = "READONLY_CERT_NEXT";
export const CERT_LOCK_KEY = "READONLY_CERT_LOCK";
const MAX_WRITES_PER_TICK = 10;
const MAX_POLLS_PER_TICK = 50;
const MAX_CAMPAIGN_ATTEMPTS = 8;
const SHARED_CAMPAIGN_DAYS = 90;
const BATCH_MAX_AGE_DAYS = 60;
const DEFAULT_LOW_WATER = 25;
const LOCK_STALE_MS = 2 * 60 * 1000;
const HANDOFF_WAIT_ERROR = "The certification is still with its account owner.";
const TASK_FAILURE = new Set(["ERROR", "FAILED"]);

type BatchPointer = { campaignId: string; batch: number; createdAt?: string };
type Claim = { identityId: string; ownerId?: string; claimedAt?: string };

export function machineCertEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.READONLY_CERT_ENABLED === "true";
}

export function certSourceName(env: NodeJS.ProcessEnv = process.env): string {
  return env.READONLY_CERT_SOURCE_NAME?.trim() || CERT_SOURCE_NAME;
}

export function certLowWater(env: NodeJS.ProcessEnv = process.env): number {
  const parsed = Number.parseInt(env.READONLY_CERT_LOW_WATER ?? "", 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : DEFAULT_LOW_WATER;
}

export type CampaignBuildStatus = "pending" | "creating" | "reassigning" | "active" | "failed" | "closed";

const BUILDING = new Set<CampaignBuildStatus>(["pending", "creating", "reassigning", "failed"]);

export function campaignStatusText(record: ExpiryRecord): string {
  const tracked = record.accounts.filter((entry) => entry.campaignStatus);
  if (tracked.length === 0) {
    return "";
  }
  const ready = tracked.filter((entry) => entry.campaignStatus === "active").length;
  const preparing = tracked.filter((entry) =>
    entry.campaignStatus === "pending" || entry.campaignStatus === "creating" || entry.campaignStatus === "reassigning",
  ).length;
  const failed = tracked.filter((entry) => entry.campaignStatus === "failed").length;
  const parts = [
    ready ? `${ready} machine account certification ready` : "",
    preparing ? `${preparing} machine account certification preparing` : "",
    failed ? `${failed} machine account certification failed` : "",
  ].filter(Boolean);
  return parts.join(". ");
}

function waitingOnHandoff(entry: ExpiryAccount): boolean {
  return entry.campaignStatus === "failed" && entry.campaignError === HANDOFF_WAIT_ERROR && Boolean(entry.certificationId);
}

function campaignWasDeleted(entry: ExpiryAccount): boolean {
  return entry.campaignStatus === "failed" && (entry.campaignError ?? "").includes("HTTP 404");
}

async function loadCampaign(client: CampaignApi, campaignId: string): Promise<MachineCampaign | null> {
  try {
    return await getCampaign(client, campaignId);
  } catch (error) {
    if (error instanceof SailPointApiError && error.status === 404) {
      return null;
    }
    throw error;
  }
}

function isReady(campaign: MachineCampaign): boolean {
  return campaign.status === "ACTIVE" && campaign.totalCertifications > 0;
}

function building(entry: ExpiryAccount): boolean {
  if (!entry.campaignStatus || entry.removedAt || !entry.identityId) {
    return false;
  }
  if (waitingOnHandoff(entry) || campaignWasDeleted(entry)) {
    return true;
  }
  if (!BUILDING.has(entry.campaignStatus)) {
    return false;
  }
  return entry.campaignStatus !== "failed" || (entry.campaignAttempts ?? 0) < MAX_CAMPAIGN_ATTEMPTS;
}

function resumeHandoff(entry: ExpiryAccount): ExpiryAccount {
  if (campaignWasDeleted(entry)) {
    const {
      campaignError: _error,
      campaignAttempts: _attempts,
      campaignId: _campaign,
      certificationId: _cert,
      certificationOwnerId: _owner,
      reassignTaskId: _task,
      ...rest
    } = entry;
    void _error;
    void _attempts;
    void _campaign;
    void _cert;
    void _owner;
    void _task;
    return { ...rest, campaignStatus: "pending" };
  }
  if (!waitingOnHandoff(entry)) {
    return entry;
  }
  const { campaignError: _error, campaignAttempts: _attempts, ...rest } = entry;
  void _error;
  void _attempts;
  return { ...rest, campaignStatus: "reassigning" };
}

function note(entry: ExpiryAccount, error: unknown): ExpiryAccount {
  const attempts = (entry.campaignAttempts ?? 0) + 1;
  const message = error instanceof Error ? error.message : "Campaign step failed.";
  return {
    ...entry,
    campaignAttempts: attempts,
    campaignError: message.slice(0, 200),
    ...(attempts >= MAX_CAMPAIGN_ATTEMPTS ? { campaignStatus: "failed" as const } : {}),
  };
}

function campaignDeadline(from = new Date()): string {
  const date = new Date(from.getTime());
  date.setUTCDate(date.getUTCDate() + SHARED_CAMPAIGN_DAYS);
  return date.toISOString();
}

function withoutCampaignError(entry: ExpiryAccount, certificationId: string): ExpiryAccount {
  const { campaignError: _error, campaignAttempts: _attempts, ...rest } = entry;
  void _error;
  void _attempts;
  return { ...rest, certificationId, campaignStatus: "active" };
}

function withoutCertification(entry: ExpiryAccount): ExpiryAccount {
  const { certificationId: _cert, certificationOwnerId: _owner, reassignTaskId: _task, ...rest } = entry;
  void _cert;
  void _owner;
  void _task;
  return rest;
}

function reservedCertificationIds(documents: Array<{ value: ExpiryRecord | null }>): Set<string> {
  const reserved = new Set<string>();
  for (const document of documents) {
    for (const account of document.value?.accounts ?? []) {
      if (account.certificationId) {
        reserved.add(account.certificationId);
      }
    }
  }
  return reserved;
}

// --- Lock and batch creation -------------------------------------------------------------

// Only the holder looks up or creates a campaign. A crashed holder's lock goes stale after
// two minutes. Exactly one server wins the takeover, so a stale lock never gives two holders.
async function takeLock(store: SafPocStore, now: Date, key = CERT_LOCK_KEY): Promise<boolean> {
  const lockedAt = now.toISOString();
  if (await store.create(key, { lockedAt })) {
    return true;
  }
  const held = await store.get<{ lockedAt?: string }>(key);
  const heldAt = held?.lockedAt ? Date.parse(held.lockedAt) : Number.NaN;
  if (held && Number.isFinite(heldAt) && now.getTime() - heldAt < LOCK_STALE_MS) {
    return false;
  }
  const takeover = `${key}#TAKEOVER#${held?.lockedAt ?? "none"}`;
  if (!(await store.create(takeover, { lockedAt }))) {
    return false;
  }
  await store.delete(key);
  return store.create(key, { lockedAt });
}

export type BatchState = "building" | "ready";

export type EnsureBatchResult = {
  state: BatchState;
  pointer: BatchPointer | null;
  campaign: MachineCampaign | null;
  created: boolean;
};

// Finds or creates SAF Test Drive machine accounts N. Never waits for the certifications to
// build: it reports building until SailPoint has finished, and the next call picks it up.
export async function ensureCampaignBatch(
  client: CampaignApi,
  store: SafPocStore,
  sourceId: string | (() => Promise<string>),
  options: { slot?: "current" | "next"; now?: Date; onWrite?: () => void } = {},
): Promise<EnsureBatchResult> {
  const slot = options.slot ?? "current";
  const now = options.now ?? new Date();
  const key = slot === "next" ? NEXT_CAMPAIGN_KEY : SHARED_CAMPAIGN_KEY;
  if (!(await takeLock(store, now))) {
    return { state: "building", pointer: await store.get<BatchPointer>(key), campaign: null, created: false };
  }
  try {
    const pointer = await store.get<BatchPointer>(key);
    if (pointer) {
      const campaign = await loadCampaign(client, pointer.campaignId);
      if (campaign) {
        if (campaign.status === "STAGED") {
          await activateCampaign(client, campaign.id);
          options.onWrite?.();
          return { state: "building", pointer, campaign, created: false };
        }
        return { state: isReady(campaign) ? "ready" : "building", pointer, campaign, created: false };
      }
    }
    const current = slot === "next" ? await store.get<BatchPointer>(SHARED_CAMPAIGN_KEY) : pointer;
    const batch = slot === "next" ? (current?.batch ?? 0) + 1 : (pointer?.batch ?? 1);
    const name = sharedCampaignName(batch);
    const existing = await findCampaignByName(client, name);
    const campaign =
      existing ??
      (await createMachineAccountCampaign(client, {
        name,
        sourceId: typeof sourceId === "function" ? await sourceId() : sourceId,
        deadline: campaignDeadline(now),
      }));
    if (!existing) {
      options.onWrite?.();
    }
    const saved: BatchPointer = { campaignId: campaign.id, batch, createdAt: now.toISOString() };
    await store.put<BatchPointer>(key, saved);
    return { state: isReady(campaign) ? "ready" : "building", pointer: saved, campaign, created: !existing };
  } finally {
    await store.delete(CERT_LOCK_KEY);
  }
}

// --- Set up tenant step -------------------------------------------------------------------

export type CampaignSetupStep = {
  label: string;
  status: "created" | "pending" | "ok" | "failed";
  detail: string;
};

// Starts the first campaign before go-live. Idempotent: run it again to see progress.
export async function machineCampaignSetupStep(
  client: CampaignApi,
  store: SafPocStore,
  env: NodeJS.ProcessEnv = process.env,
): Promise<CampaignSetupStep> {
  const label = "Machine account campaign";
  if (!machineCertEnabled(env)) {
    return { label, status: "ok", detail: "Off. Set READONLY_CERT_ENABLED=true to turn machine account certification on." };
  }
  try {
    const result = await ensureCampaignBatch(client, store, () => findSourceId(client, certSourceName(env)));
    const name = result.pointer ? sharedCampaignName(result.pointer.batch) : "the first campaign";
    if (result.state === "ready" && result.campaign && result.pointer) {
      const claims = await store.list<Claim>(certificationClaimPrefix(result.pointer.campaignId));
      return {
        label,
        status: "ok",
        detail: `${name} is ready. ${result.campaign.totalCertifications} reviews, ${claims.length} taken.`,
      };
    }
    if (result.created) {
      return { label, status: "created", detail: `Started ${name}. Run Set up tenant again in a few minutes.` };
    }
    return { label, status: "pending", detail: `${name} is still building. Run Set up tenant again in a few minutes.` };
  } catch (error) {
    return { label, status: "failed", detail: error instanceof Error ? error.message.slice(0, 200) : "Campaign setup failed." };
  }
}

// --- Tick ---------------------------------------------------------------------------------

type Context = {
  client: CampaignApi;
  store: SafPocStore;
  sourceId: () => Promise<string>;
  shared: BatchPointer | null;
  reserved: Set<string>;
  now: Date;
  lowWater: number;
  writes: number;
  certifications: Map<string, CampaignCertification[]>;
  campaigns: Map<string, MachineCampaign | null>;
};

type Step = { entry: ExpiryAccount };

function onWrite(context: Context): () => void {
  return () => {
    context.writes += 1;
  };
}

async function certificationsFor(context: Context, campaignId: string): Promise<CampaignCertification[]> {
  const cached = context.certifications.get(campaignId);
  if (cached) {
    return cached;
  }
  const loaded = await listCampaignCertifications(context.client, campaignId);
  context.certifications.set(campaignId, loaded);
  return loaded;
}

async function campaignFor(context: Context, campaignId: string): Promise<MachineCampaign | null> {
  if (context.campaigns.has(campaignId)) {
    return context.campaigns.get(campaignId) ?? null;
  }
  const loaded = await loadCampaign(context.client, campaignId);
  context.campaigns.set(campaignId, loaded);
  return loaded;
}

async function claimedReviews(context: Context, campaignId: string): Promise<Map<string, Claim>> {
  const prefix = certificationClaimPrefix(campaignId);
  const documents = await context.store.list<Claim>(prefix);
  return new Map(documents.map((document) => [document.key.slice(prefix.length), document.value]));
}

async function attachCampaign(context: Context, entry: ExpiryAccount): Promise<Step> {
  const result = await ensureCampaignBatch(context.client, context.store, context.sourceId, {
    slot: "current",
    now: context.now,
    onWrite: onWrite(context),
  });
  if (!result.pointer) {
    // Another server is creating it. Stay pending without using an attempt.
    return { entry };
  }
  context.shared = result.pointer;
  return { entry: { ...entry, campaignId: result.pointer.campaignId, campaignStatus: "creating" } };
}

function isClientError(error: unknown): boolean {
  return error instanceof SailPointApiError && error.status >= 400 && error.status < 500;
}

// One tick at a time per account, so overlapping ticks cannot give one account two reviews.
async function handOff(context: Context, entry: ExpiryAccount, campaign: MachineCampaign): Promise<Step> {
  const identityId = entry.identityId;
  if (!identityId) {
    return { entry };
  }
  const key = `${CERT_LOCK_KEY}#ACCOUNT#${identityId}`;
  if (!(await takeLock(context.store, context.now, key))) {
    return { entry };
  }
  try {
    return await claimAndReassign(context, entry, campaign, identityId);
  } finally {
    await context.store.delete(key);
  }
}

async function claimAndReassign(
  context: Context,
  entry: ExpiryAccount,
  campaign: MachineCampaign,
  identityId: string,
): Promise<Step> {
  const certifications = await certificationsFor(context, campaign.id);
  const owned = certifications.find((item) => item.reviewerId === identityId);
  if (owned) {
    context.reserved.add(owned.id);
    await context.store.create(certificationClaimKey(campaign.id, owned.id), { identityId, claimedAt: context.now.toISOString() });
    return { entry: withoutCampaignError(entry, owned.id) };
  }
  const claims = await claimedReviews(context, campaign.id);
  let pick: CampaignCertification | null = null;
  let ownerId = "";
  const mine = [...claims].find(([, claim]) => claim?.identityId === identityId);
  if (mine) {
    // A retry after a crash finds the review this account already claimed.
    pick = certifications.find((item) => item.id === mine[0]) ?? null;
    ownerId = mine[1]?.ownerId ?? "";
    if (!pick) {
      await context.store.delete(certificationClaimKey(campaign.id, mine[0]));
      claims.delete(mine[0]);
    }
  }
  if (!pick) {
    for (const item of certifications) {
      if (item.completed || context.reserved.has(item.id) || claims.has(item.id)) {
        continue;
      }
      const won = await context.store.create(certificationClaimKey(campaign.id, item.id), {
        identityId,
        ...(item.reviewerId ? { ownerId: item.reviewerId } : {}),
        claimedAt: context.now.toISOString(),
      });
      if (won) {
        pick = item;
        ownerId = item.reviewerId;
        break;
      }
    }
  }
  if (!pick) {
    if (certifications.length === 0) {
      return { entry: { ...entry, campaignStatus: "creating" } };
    }
    if (context.shared && context.shared.campaignId !== campaign.id) {
      return { entry: { ...entry, campaignId: context.shared.campaignId, campaignStatus: "creating" } };
    }
    await ensureCampaignBatch(context.client, context.store, context.sourceId, {
      slot: "next",
      now: context.now,
      onWrite: onWrite(context),
    });
    return { entry: { ...entry, campaignStatus: "creating" } };
  }
  context.reserved.add(pick.id);
  let taskId: string | null;
  try {
    taskId = await reassignCertification(context.client, {
      campaignId: campaign.id,
      certificationId: pick.id,
      identityId,
    });
    context.writes += 1;
  } catch (error) {
    // SailPoint refused the request, so the review did not move. Free it for the next account.
    if (isClientError(error)) {
      await context.store.delete(certificationClaimKey(campaign.id, pick.id));
    }
    throw error;
  }
  const { reassignTaskId: _task, ...rest } = entry;
  void _task;
  return {
    entry: {
      ...rest,
      certificationId: pick.id,
      campaignStatus: "reassigning",
      ...(ownerId ? { certificationOwnerId: ownerId } : {}),
      ...(taskId ? { reassignTaskId: taskId } : {}),
    },
  };
}

async function pollHandoff(context: Context, entry: ExpiryAccount, campaignId: string): Promise<Step> {
  const identityId = entry.identityId;
  const certificationId = entry.certificationId;
  if (!identityId || !certificationId) {
    return { entry };
  }
  const certifications = await certificationsFor(context, campaignId);
  const owned = certifications.find((item) => item.reviewerId === identityId);
  if (owned) {
    return { entry: withoutCampaignError(entry, owned.id) };
  }
  const current = certifications.find((item) => item.id === certificationId);
  if (current && entry.certificationOwnerId && current.reviewerId && current.reviewerId !== entry.certificationOwnerId) {
    // Someone else took this review. Release it and pick another.
    await context.store.delete(certificationClaimKey(campaignId, certificationId));
    return { entry: { ...withoutCertification(entry), campaignStatus: "creating" } };
  }
  const taskId = entry.reassignTaskId;
  if (taskId) {
    const task = await getCertificationTask(context.client, taskId);
    if (task && (TASK_FAILURE.has(task.status) || task.error)) {
      await context.store.delete(certificationClaimKey(campaignId, certificationId));
      return {
        entry: {
          ...withoutCertification(entry),
          campaignStatus: "failed",
          campaignAttempts: (entry.campaignAttempts ?? 0) + 1,
          campaignError: (task.error || "SailPoint could not reassign the certification.").slice(0, 200),
        },
      };
    }
  }
  return { entry };
}

async function assignWhenReady(context: Context, entry: ExpiryAccount): Promise<Step> {
  const campaignId = entry.campaignId;
  if (!campaignId || !entry.identityId) {
    return { entry };
  }
  if (entry.campaignStatus === "reassigning" && entry.certificationId) {
    return pollHandoff(context, entry, campaignId);
  }
  const campaign = await campaignFor(context, campaignId);
  if (!campaign) {
    // The saved campaign was deleted. Start over from the shared pointer.
    const { campaignId: _dropped, ...rest } = entry;
    void _dropped;
    return { entry: { ...withoutCertification(rest), campaignStatus: "pending" } };
  }
  if (campaign.status === "STAGED") {
    await activateCampaign(context.client, campaignId);
    context.writes += 1;
    context.campaigns.delete(campaignId);
    return { entry: { ...entry, campaignStatus: "creating" } };
  }
  if (!isReady(campaign)) {
    return { entry: { ...entry, campaignStatus: "creating" } };
  }
  return handOff(context, entry, campaign);
}

async function stepAccount(context: Context, record: ExpiryRecord, entry: ExpiryAccount): Promise<Step> {
  const current = resumeHandoff(entry);
  if (current.campaignStatus === "failed" && (current.campaignAttempts ?? 0) >= MAX_CAMPAIGN_ATTEMPTS) {
    return { entry: current };
  }
  try {
    if (!current.campaignId || current.campaignStatus === "pending") {
      return await attachCampaign(context, current);
    }
    return await assignWhenReady(context, current);
  } catch (error) {
    console.error(
      JSON.stringify({
        timestamp: new Date().toISOString(),
        kind: "cert-campaign",
        taskGid: record.taskGid,
        account: entry.account,
        error: error instanceof Error ? error.message : "unknown_error",
      }),
    );
    return { entry: note(current, error) };
  }
}

// Promotes the next batch once it is built, and starts it when the current one runs low or old.
async function maintainBatches(context: Context): Promise<void> {
  const current = context.shared;
  if (!current) {
    return;
  }
  const campaign = await campaignFor(context, current.campaignId);
  if (!campaign) {
    return;
  }
  const next = await context.store.get<BatchPointer>(NEXT_CAMPAIGN_KEY);
  if (next) {
    const built = await campaignFor(context, next.campaignId);
    if (!built) {
      await context.store.delete(NEXT_CAMPAIGN_KEY);
    } else if (isReady(built)) {
      await context.store.put<BatchPointer>(SHARED_CAMPAIGN_KEY, next);
      await context.store.delete(NEXT_CAMPAIGN_KEY);
      context.shared = next;
    } else if (built.status === "STAGED") {
      await activateCampaign(context.client, built.id);
      context.writes += 1;
    }
    return;
  }
  if (!isReady(campaign)) {
    return;
  }
  const certifications = await certificationsFor(context, campaign.id);
  const claims = await claimedReviews(context, campaign.id);
  const free = certifications.filter(
    (item) => !item.completed && !claims.has(item.id) && !context.reserved.has(item.id),
  ).length;
  const created = current.createdAt ? Date.parse(current.createdAt) : Number.NaN;
  const old = Number.isFinite(created) && context.now.getTime() - created > BATCH_MAX_AGE_DAYS * 86_400_000;
  if (free < context.lowWater || old) {
    await ensureCampaignBatch(context.client, context.store, context.sourceId, {
      slot: "next",
      now: context.now,
      onWrite: onWrite(context),
    });
  }
}

const CAMPAIGN_FIELDS = [
  "campaignStatus",
  "campaignId",
  "certificationId",
  "certificationOwnerId",
  "reassignTaskId",
  "campaignError",
  "campaignAttempts",
] as const;

// Copies only campaign fields onto the latest copy of the account, so a deprovision answer or
// removed flag saved while this step ran is never overwritten.
function mergeCampaign(latest: ExpiryAccount, next: ExpiryAccount): ExpiryAccount {
  if (latest.removedAt || latest.campaignStatus === "closed") {
    return latest;
  }
  const merged: Record<string, unknown> = { ...latest };
  for (const field of CAMPAIGN_FIELDS) {
    delete merged[field];
    if (next[field] !== undefined) {
      merged[field] = next[field];
    }
  }
  return merged as ExpiryAccount;
}

// Reuses one AD GMSA campaign and reassigns a single certification to each Test Drive account.
// Runs from the one-minute tick, after the credentials DM has already been sent.
export async function advanceTestDriveCampaigns(
  store: SafPocStore,
  client: CampaignApi,
  options: { env?: NodeJS.ProcessEnv; maxPerTick?: number; now?: Date } = {},
): Promise<{ checked: number; advanced: number; failed: number; updated: string[] }> {
  const env = options.env ?? process.env;
  if (!machineCertEnabled(env)) {
    return { checked: 0, advanced: 0, failed: 0, updated: [] };
  }
  const documents = await store.list<ExpiryRecord>(EXPIRY_PREFIX);
  const maxWrites = options.maxPerTick ?? MAX_WRITES_PER_TICK;
  let sourceId = "";
  const context: Context = {
    client,
    store,
    sourceId: async () => {
      sourceId ||= await findSourceId(client, certSourceName(env));
      return sourceId;
    },
    shared: await store.get<BatchPointer>(SHARED_CAMPAIGN_KEY),
    reserved: reservedCertificationIds(documents),
    now: options.now ?? new Date(),
    lowWater: certLowWater(env),
    writes: 0,
    certifications: new Map(),
    campaigns: new Map(),
  };
  try {
    await maintainBatches(context);
  } catch (error) {
    console.error(
      JSON.stringify({
        timestamp: new Date().toISOString(),
        kind: "cert-batch",
        error: error instanceof Error ? error.message : "unknown_error",
      }),
    );
  }
  let checked = 0;
  let advanced = 0;
  let failed = 0;
  let polls = 0;
  const updated: string[] = [];
  for (const document of documents) {
    const record = document.value;
    if (!record || record.removedAt) {
      continue;
    }
    const patches = new Map<string, ExpiryAccount>();
    for (const entry of record.accounts) {
      if (!building(entry)) {
        continue;
      }
      // Waiting on SailPoint is cheap and never uses a write slot. Only creating, activating, and
      // reassigning count against the per-tick cap.
      const polling = entry.campaignStatus === "reassigning" && Boolean(entry.certificationId);
      if (polling ? polls >= MAX_POLLS_PER_TICK : context.writes >= maxWrites) {
        continue;
      }
      if (polling) {
        polls += 1;
      }
      checked += 1;
      const stepped = await stepAccount(context, record, entry);
      patches.set(entry.account, stepped.entry);
      if (stepped.entry.campaignStatus === "failed") {
        failed += 1;
      } else {
        advanced += 1;
      }
    }
    if (patches.size > 0) {
      await updateExpiryRecord(store, record.taskGid, (latest) => {
        if (latest.removedAt) {
          return latest;
        }
        return {
          ...latest,
          accounts: latest.accounts.map((account) => {
            const patch = patches.get(account.account);
            return patch ? mergeCampaign(account, patch) : account;
          }),
        };
      });
      updated.push(record.taskGid);
    }
  }
  return { checked, advanced, failed, updated };
}
