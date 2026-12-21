// SailPoint certification campaigns. These helpers create, inspect, reassign, and delete.
// They never call an approve or decision endpoint.

export type CampaignApi = {
  request: (method: string, path: string, body?: unknown) => Promise<unknown>;
  listRecords: (path: string) => Promise<unknown[]>;
};

export type MachineCampaign = {
  id: string;
  name: string;
  status: string;
  totalCertifications: number;
};

export type CampaignCertification = {
  id: string;
  reviewerId: string;
  completed: boolean;
};

// One store row per review handed to a Test Drive account. Creating it is the atomic claim.
export function certificationClaimPrefix(campaignId: string): string {
  return `READONLY_CERT_CLAIM#${campaignId}#`;
}

export function certificationClaimKey(campaignId: string, certificationId: string): string {
  return `${certificationClaimPrefix(campaignId)}${certificationId}`;
}

const CAMPAIGNS = "/v2025/campaigns";
const CERTIFICATIONS = "/v2025/certifications";

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}

function text(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

function quoted(value: string): string {
  return `"${value.replaceAll("\\", "\\\\").replaceAll('"', '\\"')}"`;
}

function filtered(path: string, filter: string): string {
  return `${path}?filters=${encodeURIComponent(filter)}`;
}

export function campaignName(taskGid: string, index: number): string {
  return `SAF Test Drive ${taskGid}-${index}`;
}

// One campaign covers the whole source. Later accounts reuse it until its certifications are taken.
export function sharedCampaignName(batch: number): string {
  return `SAF Test Drive machine accounts ${batch}`;
}

export async function findSourceId(client: CampaignApi, name: string): Promise<string> {
  const sources = await client.listRecords(filtered("/sources/v1", `name eq ${quoted(name)}`));
  const match = sources.map(record).find((source) => text(source.name) === name);
  const id = text(match?.id);
  if (!id) {
    throw new Error(`Source "${name}" was not found.`);
  }
  return id;
}

function campaignFrom(value: unknown): MachineCampaign | null {
  const body = record(value);
  const id = text(body.id);
  if (!id) {
    return null;
  }
  return {
    id,
    name: text(body.name),
    status: text(body.status),
    totalCertifications: typeof body.totalCertifications === "number" ? body.totalCertifications : 0,
  };
}

export async function findCampaignByName(client: CampaignApi, name: string): Promise<MachineCampaign | null> {
  const campaigns = await client.listRecords(filtered(CAMPAIGNS, `name eq ${quoted(name)}`));
  return campaigns.map(campaignFrom).find((campaign) => campaign?.name === name) ?? null;
}

export async function createMachineAccountCampaign(
  client: CampaignApi,
  input: { name: string; sourceId: string; deadline: string },
): Promise<MachineCampaign> {
  const created = campaignFrom(
    await client.request("POST", CAMPAIGNS, {
      name: input.name,
      description: "SAF Test Drive machine account certification",
      deadline: input.deadline,
      type: "MACHINE_ACCOUNT",
      emailNotificationEnabled: false,
      autoRevokeAllowed: false,
      machineAccountCampaignInfo: {
        sourceIds: [input.sourceId],
        reviewerType: "ACCOUNT_OWNER",
      },
    }),
  );
  if (!created) {
    throw new Error("SailPoint did not return a campaign id.");
  }
  return created;
}

export async function getCampaign(client: CampaignApi, campaignId: string): Promise<MachineCampaign | null> {
  return campaignFrom(await client.request("GET", `${CAMPAIGNS}/${encodeURIComponent(campaignId)}`));
}

export async function activateCampaign(client: CampaignApi, campaignId: string): Promise<void> {
  await client.request("POST", `${CAMPAIGNS}/${encodeURIComponent(campaignId)}/activate`, {});
}

export async function listCampaignCertifications(
  client: CampaignApi,
  campaignId: string,
): Promise<CampaignCertification[]> {
  const rows = await client.listRecords(filtered(CERTIFICATIONS, `campaign.id eq ${quoted(campaignId)}`));
  return rows.flatMap((row) => {
    const body = record(row);
    const id = text(body.id);
    const reviewerId = text(record(body.reviewer).id);
    return id ? [{ id, reviewerId, completed: body.completed === true }] : [];
  });
}

export type CertificationTask = { id: string; status: string; error: string };

function taskError(value: unknown): string {
  if (!Array.isArray(value)) {
    return "";
  }
  return value
    .map((item) => {
      if (typeof item === "string") {
        return item.trim();
      }
      const body = record(item);
      return text(body.text) || text(body.message) || text(body.detail);
    })
    .filter(Boolean)
    .join("; ");
}

// Moves one certification to the Test Drive identity. The caller must not use this to approve it.
// Returns the SailPoint task id when the response includes one.
export async function reassignCertification(
  client: CampaignApi,
  input: { campaignId: string; certificationId: string; identityId: string },
): Promise<string | null> {
  const body = record(
    await client.request("POST", `${CAMPAIGNS}/${encodeURIComponent(input.campaignId)}/reassign`, {
      certificationIds: [input.certificationId],
      reassignTo: { id: input.identityId, type: "IDENTITY" },
      reason: "SAF Test Drive onboarding",
    }),
  );
  return text(body.id) || null;
}

export async function getCertificationTask(client: CampaignApi, taskId: string): Promise<CertificationTask | null> {
  const body = record(await client.request("GET", `/v2025/certification-tasks/${encodeURIComponent(taskId)}`));
  const id = text(body.id);
  if (!id) {
    return null;
  }
  return { id, status: text(body.status), error: taskError(body.errors) };
}

export async function deleteCampaign(client: CampaignApi, campaignId: string): Promise<void> {
  await client.request("DELETE", `${CAMPAIGNS}/${encodeURIComponent(campaignId)}`);
}
