import {
  activateCampaign,
  campaignName,
  createMachineAccountCampaign,
  deleteCampaign,
  findCampaignByName,
  findSourceId,
  getCampaign,
  listCampaignCertifications,
  reassignCertification,
  type CampaignApi,
} from "@/lib/saf-poc/campaigns";
import { SailPointApiError } from "@/lib/saf-poc/sailpoint";
import {
  EXPIRY_PREFIX,
  expiryKey,
  type ExpiryAccount,
  type ExpiryRecord,
} from "@/lib/readonly-account/expiry";
import type { SafPocStore } from "@/lib/saf-poc/storage";

export const CERT_SOURCE_NAME = "AD GMSA Accounts";
const MAX_CAMPAIGNS_PER_TICK = 3;
const MAX_CAMPAIGN_ATTEMPTS = 8;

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

function building(entry: ExpiryAccount): boolean {
  if (!entry.campaignStatus || !BUILDING.has(entry.campaignStatus) || entry.removedAt || !entry.identityId) {
    return false;
  }
  return entry.campaignStatus !== "failed" || (entry.campaignAttempts ?? 0) < MAX_CAMPAIGN_ATTEMPTS;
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

async function ensureCampaign(
  client: CampaignApi,
  record: ExpiryRecord,
  index: number,
  entry: ExpiryAccount,
  sourceId: string,
): Promise<ExpiryAccount> {
  const name = campaignName(record.taskGid, index);
  const existing = entry.campaignId ? await getCampaign(client, entry.campaignId) : await findCampaignByName(client, name);
  const campaign =
    existing ??
    (await createMachineAccountCampaign(client, {
      name,
      sourceId,
      deadline: entry.expiresAt,
    }));
  return { ...entry, campaignId: campaign.id, campaignStatus: "creating" };
}

async function assignWhenReady(
  client: CampaignApi,
  entry: ExpiryAccount,
): Promise<ExpiryAccount> {
  const campaignId = entry.campaignId;
  const identityId = entry.identityId;
  if (!campaignId || !identityId) {
    return entry;
  }
  if (entry.campaignStatus === "reassigning" && entry.certificationId) {
    const certifications = await listCampaignCertifications(client, campaignId);
    const owned = certifications.find((item) => item.reviewerId === identityId);
    if (!owned) {
      return entry;
    }
    const { campaignError: _error, ...rest } = entry;
    void _error;
    return { ...rest, certificationId: owned.id, campaignStatus: "active" };
  }
  const campaign = await getCampaign(client, campaignId);
  if (!campaign) {
    const { campaignId: _dropped, ...rest } = entry;
    void _dropped;
    return { ...rest, campaignStatus: "pending" };
  }
  if (campaign.status === "STAGED") {
    await activateCampaign(client, campaignId);
    return { ...entry, campaignStatus: "creating" };
  }
  if (campaign.status !== "ACTIVE" && campaign.totalCertifications === 0) {
    return { ...entry, campaignStatus: "creating" };
  }
  const certifications = await listCampaignCertifications(client, campaignId);
  const owned = certifications.find((item) => item.reviewerId === identityId);
  if (owned) {
    return { ...entry, certificationId: owned.id, campaignStatus: "active" };
  }
  const next = certifications[0];
  if (!next) {
    return { ...entry, campaignStatus: "creating" };
  }
  await reassignCertification(client, {
    campaignId,
    certificationId: next.id,
    identityId,
  });
  return { ...entry, certificationId: next.id, campaignStatus: "reassigning" };
}

async function stepAccount(
  client: CampaignApi,
  record: ExpiryRecord,
  index: number,
  entry: ExpiryAccount,
  sourceId: string,
): Promise<ExpiryAccount> {
  if ((entry.campaignAttempts ?? 0) >= MAX_CAMPAIGN_ATTEMPTS) {
    return { ...entry, campaignStatus: "failed" };
  }
  try {
    if (!entry.campaignId || entry.campaignStatus === "pending") {
      return await ensureCampaign(client, record, index, entry, sourceId);
    }
    return await assignWhenReady(client, entry);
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
    return note(entry, error);
  }
}

// Creates one AD GMSA campaign per customer account and reassigns its certification.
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
  for (const document of documents) {
    const record = document.value;
    if (!record || record.accountType === "internal" || record.removedAt) {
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
        next = await stepAccount(client, record, index, entry, sourceId);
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

// Stops a campaign that has not been handed to the customer yet. A finished review is left alone.
export async function stopMachineCampaign(client: CampaignApi, entry: ExpiryAccount): Promise<void> {
  if (!entry.campaignId || entry.campaignStatus === "active" || entry.campaignStatus === "closed") {
    return;
  }
  try {
    await deleteCampaign(client, entry.campaignId);
  } catch (error) {
    if (error instanceof SailPointApiError && (error.status === 404 || error.status === 400 || error.status === 409)) {
      return;
    }
    throw error;
  }
}
