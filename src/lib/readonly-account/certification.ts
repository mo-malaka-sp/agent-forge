import {
  activateCampaign,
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
  expiryKey,
  type ExpiryAccount,
  type ExpiryRecord,
} from "@/lib/readonly-account/expiry";
import type { SafPocStore } from "@/lib/saf-poc/storage";

export const CERT_SOURCE_NAME = "AD GMSA Accounts";
const SHARED_CAMPAIGN_KEY = "READONLY_CERT_CAMPAIGN";
const MAX_CAMPAIGNS_PER_TICK = 3;
const MAX_CAMPAIGN_ATTEMPTS = 8;
const SHARED_CAMPAIGN_DAYS = 90;
const HANDOFF_WAIT_ERROR = "The certification is still with its account owner.";
const TASK_FAILURE = new Set(["ERROR", "FAILED"]);

type SharedCampaign = { campaignId: string; batch: number };

export function machineCertEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.READONLY_CERT_ENABLED === "true";
}

export function certSourceName(env: NodeJS.ProcessEnv = process.env): string {
  return env.READONLY_CERT_SOURCE_NAME?.trim() || CERT_SOURCE_NAME;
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

function building(entry: ExpiryAccount): boolean {
  if (!entry.campaignStatus || entry.removedAt || !entry.identityId) {
    return false;
  }
  if (waitingOnHandoff(entry)) {
    return true;
  }
  if (!BUILDING.has(entry.campaignStatus)) {
    return false;
  }
  return entry.campaignStatus !== "failed" || (entry.campaignAttempts ?? 0) < MAX_CAMPAIGN_ATTEMPTS;
}

function resumeHandoff(entry: ExpiryAccount): ExpiryAccount {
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
  const { campaignError: _error, ...rest } = entry;
  void _error;
  return { ...rest, certificationId, campaignStatus: "active" };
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

async function rememberCampaign(store: SafPocStore, shared: SharedCampaign): Promise<void> {
  await store.put<SharedCampaign>(SHARED_CAMPAIGN_KEY, shared);
}

async function openCampaign(
  client: CampaignApi,
  store: SafPocStore,
  sourceId: string,
  batch: number,
): Promise<SharedCampaign> {
  const name = sharedCampaignName(batch);
  const existing = await findCampaignByName(client, name);
  const campaign =
    existing ??
    (await createMachineAccountCampaign(client, {
      name,
      sourceId,
      deadline: campaignDeadline(),
    }));
  const shared = { campaignId: campaign.id, batch };
  await rememberCampaign(store, shared);
  return shared;
}

async function attachSharedCampaign(
  client: CampaignApi,
  store: SafPocStore,
  entry: ExpiryAccount,
  sourceId: string,
  shared: SharedCampaign | null,
): Promise<{ entry: ExpiryAccount; shared: SharedCampaign }> {
  const current = shared ?? (await openCampaign(client, store, sourceId, 1));
  const campaign = await getCampaign(client, current.campaignId);
  const resolved = campaign ? current : await openCampaign(client, store, sourceId, current.batch);
  return {
    entry: { ...entry, campaignId: resolved.campaignId, campaignStatus: "creating" },
    shared: resolved,
  };
}

async function nextBatch(
  client: CampaignApi,
  store: SafPocStore,
  entry: ExpiryAccount,
  sourceId: string,
  shared: SharedCampaign | null,
): Promise<{ entry: ExpiryAccount; shared: SharedCampaign }> {
  const opened = await openCampaign(client, store, sourceId, (shared?.batch ?? 1) + 1);
  return {
    entry: { ...entry, campaignId: opened.campaignId, campaignStatus: "creating" },
    shared: opened,
  };
}

async function assignWhenReady(
  client: CampaignApi,
  store: SafPocStore,
  entry: ExpiryAccount,
  sourceId: string,
  shared: SharedCampaign | null,
  reserved: Set<string>,
): Promise<{ entry: ExpiryAccount; shared: SharedCampaign | null }> {
  const campaignId = entry.campaignId;
  const identityId = entry.identityId;
  if (!campaignId || !identityId) {
    return { entry, shared };
  }
  if (entry.campaignStatus === "reassigning" && entry.certificationId) {
    const certifications = await listCampaignCertifications(client, campaignId);
    const owned = certifications.find((item) => item.reviewerId === identityId);
    if (owned) {
      return { entry: withoutCampaignError(entry, owned.id), shared };
    }
    const taskId = entry.reassignTaskId;
    if (taskId) {
      const task = await getCertificationTask(client, taskId);
      if (task && (TASK_FAILURE.has(task.status) || task.error)) {
        return {
          entry: {
            ...entry,
            campaignStatus: "failed",
            campaignError: (task.error || "SailPoint could not reassign the certification.").slice(0, 200),
          },
          shared,
        };
      }
    }
    return { entry, shared };
  }
  const campaign = await getCampaign(client, campaignId);
  if (!campaign) {
    const { campaignId: _dropped, certificationId: _cert, ...rest } = entry;
    void _dropped;
    void _cert;
    if (shared?.campaignId === campaignId) {
      await store.delete(SHARED_CAMPAIGN_KEY);
    }
    return { entry: { ...rest, campaignStatus: "pending" }, shared: shared?.campaignId === campaignId ? null : shared };
  }
  if (campaign.status === "STAGED") {
    await activateCampaign(client, campaignId);
    return { entry: { ...entry, campaignStatus: "creating" }, shared };
  }
  if (campaign.status !== "ACTIVE" || campaign.totalCertifications === 0) {
    return { entry: { ...entry, campaignStatus: "creating" }, shared };
  }
  const handed = await handOffCertification(client, store, entry, sourceId, campaign, shared, reserved);
  return handed;
}

async function handOffCertification(
  client: CampaignApi,
  store: SafPocStore,
  entry: ExpiryAccount,
  sourceId: string,
  campaign: MachineCampaign,
  shared: SharedCampaign | null,
  reserved: Set<string>,
): Promise<{ entry: ExpiryAccount; shared: SharedCampaign | null }> {
  const identityId = entry.identityId;
  if (!identityId) {
    return { entry, shared };
  }
  const certifications = await listCampaignCertifications(client, campaign.id);
  const owned = certifications.find((item) => item.reviewerId === identityId);
  if (owned) {
    reserved.add(owned.id);
    return { entry: withoutCampaignError(entry, owned.id), shared };
  }
  const next = firstFreeCertification(certifications, reserved);
  if (!next) {
    if (certifications.length === 0) {
      return { entry: { ...entry, campaignStatus: "creating" }, shared };
    }
    return nextBatch(client, store, entry, sourceId, shared);
  }
  const reassignTaskId = await reassignCertification(client, {
    campaignId: campaign.id,
    certificationId: next.id,
    identityId,
  });
  reserved.add(next.id);
  return {
    entry: {
      ...entry,
      certificationId: next.id,
      campaignStatus: "reassigning",
      ...(reassignTaskId ? { reassignTaskId } : {}),
    },
    shared,
  };
}

function firstFreeCertification(
  certifications: CampaignCertification[],
  reserved: Set<string>,
): CampaignCertification | null {
  return certifications.find((item) => item.id && !reserved.has(item.id)) ?? null;
}

async function stepAccount(
  client: CampaignApi,
  store: SafPocStore,
  record: ExpiryRecord,
  entry: ExpiryAccount,
  sourceId: string,
  shared: SharedCampaign | null,
  reserved: Set<string>,
): Promise<{ entry: ExpiryAccount; shared: SharedCampaign | null }> {
  const current = resumeHandoff(entry);
  if (current.campaignStatus === "failed" && (current.campaignAttempts ?? 0) >= MAX_CAMPAIGN_ATTEMPTS) {
    return { entry: current, shared };
  }
  try {
    if (!current.campaignId || current.campaignStatus === "pending") {
      return await attachSharedCampaign(client, store, current, sourceId, shared);
    }
    return await assignWhenReady(client, store, current, sourceId, shared, reserved);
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
    return { entry: note(current, error), shared };
  }
}

// Reuses one AD GMSA campaign and reassigns a single certification to each Test Drive account.
// Runs from the one-minute tick, after the credentials DM has already been sent.
export async function advanceTestDriveCampaigns(
  store: SafPocStore,
  client: CampaignApi,
  options: { env?: NodeJS.ProcessEnv; maxPerTick?: number } = {},
): Promise<{ checked: number; advanced: number; failed: number; updated: string[] }> {
  const env = options.env ?? process.env;
  if (!machineCertEnabled(env)) {
    return { checked: 0, advanced: 0, failed: 0, updated: [] };
  }
  const documents = await store.list<ExpiryRecord>(EXPIRY_PREFIX);
  const max = options.maxPerTick ?? MAX_CAMPAIGNS_PER_TICK;
  let checked = 0;
  let advanced = 0;
  let failed = 0;
  const updated: string[] = [];
  let sourceId = "";
  let shared = await store.get<SharedCampaign>(SHARED_CAMPAIGN_KEY);
  const reserved = reservedCertificationIds(documents);
  for (const document of documents) {
    const record = document.value;
    if (!record || record.removedAt) {
      continue;
    }
    let changed = false;
    const accounts = [...record.accounts];
    for (let index = 0; index < accounts.length; index += 1) {
      const entry = accounts[index];
      if (!entry || !building(entry) || checked >= max) {
        continue;
      }
      checked += 1;
      let next: ExpiryAccount;
      try {
        if (!sourceId) {
          sourceId = await findSourceId(client, certSourceName(env));
        }
        const stepped = await stepAccount(client, store, record, entry, sourceId, shared, reserved);
        next = stepped.entry;
        shared = stepped.shared;
      } catch (error) {
        next = note(entry, error);
      }
      accounts[index] = next;
      changed = true;
      if (next.campaignStatus === "failed") {
        failed += 1;
      } else {
        advanced += 1;
      }
    }
    if (changed) {
      await store.put<ExpiryRecord>(expiryKey(record.taskGid), { ...record, accounts });
      updated.push(record.taskGid);
    }
  }
  return { checked, advanced, failed, updated };
}
