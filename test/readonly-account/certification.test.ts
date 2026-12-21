import assert from "node:assert/strict";
import { afterEach, describe, it } from "node:test";

import {
  advanceTestDriveCampaigns,
  campaignStatusText,
  CERT_LOCK_KEY,
  machineCampaignSetupStep,
  NEXT_CAMPAIGN_KEY,
  SHARED_CAMPAIGN_KEY,
} from "@/lib/readonly-account/certification";
import { certificationClaimKey } from "@/lib/saf-poc/campaigns";
import { SailPointApiError } from "@/lib/saf-poc/sailpoint";
import {
  decideTestDriveExpiry,
  expiryKey,
  recordTestDriveAccounts,
  type ExpiryRecord,
} from "@/lib/readonly-account/expiry";
import type { CampaignApi } from "@/lib/saf-poc/campaigns";
import type { SafPocStore, StoredDocument } from "@/lib/saf-poc/storage";

const CREATED = "2026-12-01T10:00:00.000Z";
const TASK = "1214567890123456";
const REQUESTER = "U0AUACHKTDF";

function rejectUndefined(value: unknown, path = "value"): void {
  if (value === undefined) {
    throw new Error(`${path} is undefined. DynamoDB rejects undefined values.`);
  }
  if (Array.isArray(value)) {
    value.forEach((item, index) => rejectUndefined(item, `${path}[${index}]`));
    return;
  }
  if (value && typeof value === "object") {
    for (const [key, item] of Object.entries(value)) {
      rejectUndefined(item, `${path}.${key}`);
    }
  }
}

function memoryStore(): SafPocStore & { rows: Map<string, unknown> } {
  const rows = new Map<string, unknown>();
  return {
    rows,
    async get<T>(key: string) {
      return (rows.get(key) as T | undefined) ?? null;
    },
    async put<T>(key: string, value: T) {
      rejectUndefined(value);
      rows.set(key, value);
    },
    async create<T>(key: string, value: T) {
      if (rows.has(key)) {
        return false;
      }
      rejectUndefined(value);
      rows.set(key, value);
      return true;
    },
    async delete(key: string) {
      rows.delete(key);
    },
    async list<T>(prefix: string) {
      return [...rows.entries()]
        .filter(([key]) => key.startsWith(prefix))
        .map(([key, value]) => ({ key, value, updatedAt: CREATED }) as StoredDocument<T>);
    },
  };
}

function stored(store: ReturnType<typeof memoryStore>): ExpiryRecord {
  return store.rows.get(expiryKey(TASK)) as ExpiryRecord;
}

type Call = { method: string; path: string; body?: unknown };

function api(state: {
  calls: Call[];
  campaign?: { id: string; name: string; status: string; totalCertifications: number } | null;
  next?: { id: string; name: string; status: string; totalCertifications: number } | null;
  certifications?: Array<{ id: string; reviewer: { id: string }; completed?: boolean }>;
  task?: { id: string; status: string; errors?: string[] } | null;
  missingCampaign?: boolean;
  failCreate?: boolean;
  // Makes every SailPoint call yield, so overlapping ticks interleave.
  slow?: boolean;
  onReassign?: () => Promise<void> | void;
}): CampaignApi {
  const yieldTurn = async () => {
    if (state.slow) {
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
  };
  return {
    async listRecords(path: string) {
      await yieldTurn();
      state.calls.push({ method: "GET", path });
      if (path.startsWith("/sources/v1")) {
        return [{ id: "src-gmsa", name: "AD GMSA Accounts" }];
      }
      if (path.startsWith("/v2025/campaigns")) {
        return [state.campaign, state.next].filter(Boolean);
      }
      if (path.startsWith("/v2025/certifications")) {
        return state.certifications ?? [];
      }
      return [];
    },
    async request(method: string, path: string, body?: unknown) {
      await yieldTurn();
      state.calls.push({ method, path, body });
      if (method === "POST" && path === "/v2025/campaigns") {
        if (state.failCreate) {
          throw new Error("SailPoint could not create the campaign.");
        }
        const name = (body as { name?: string }).name ?? "";
        if (state.campaign) {
          state.next = { id: "camp-2", name, status: "PENDING", totalCertifications: 0 };
          return state.next;
        }
        state.campaign = { id: "camp-1", name, status: "PENDING", totalCertifications: 0 };
        return state.campaign;
      }
      if (method === "GET" && path.startsWith("/v2025/campaigns/")) {
        if (state.missingCampaign) {
          throw new SailPointApiError(404, "Campaign not found.", `GET ${path}`);
        }
        const id = path.split("/").pop();
        return [state.campaign, state.next].find((item) => item?.id === id) ?? state.campaign;
      }
      if (method === "POST" && path.endsWith("/activate")) {
        if (state.campaign) {
          state.campaign = { ...state.campaign, status: "ACTIVE" };
        }
        return {};
      }
      if (method === "GET" && path.startsWith("/v2025/certification-tasks/")) {
        return state.task ?? { id: path.split("/").pop(), status: "QUEUED", errors: [] };
      }
      if (method === "POST" && path.endsWith("/reassign")) {
        await state.onReassign?.();
        const identityId = (body as { reassignTo?: { id?: string } }).reassignTo?.id ?? "";
        const certificationId = (body as { certificationIds?: string[] }).certificationIds?.[0] ?? "cert-1";
        const existing = state.certifications ?? [];
        state.certifications = existing.some((item) => item.id === certificationId)
          ? existing.map((item) => (item.id === certificationId ? { id: item.id, reviewer: { id: identityId } } : item))
          : [...existing, { id: certificationId, reviewer: { id: identityId } }];
        return { id: "task-1", status: "QUEUED" };
      }
      if (method === "DELETE") {
        state.campaign = null;
        return null;
      }
      throw new Error(`Unexpected ${method} ${path}`);
    },
  };
}

async function recordCustomer(store: SafPocStore) {
  await recordTestDriveAccounts(store, {
    taskGid: TASK,
    slackUserId: REQUESTER,
    createdAt: CREATED,
    accountType: "external",
    accounts: [
      {
        account: "happy.panda2222",
        signInName: "happy.panda2222",
        identityId: "identity-1",
      },
    ],
  });
}

const previousFlag = process.env.READONLY_CERT_ENABLED;

afterEach(() => {
  if (previousFlag === undefined) {
    delete process.env.READONLY_CERT_ENABLED;
  } else {
    process.env.READONLY_CERT_ENABLED = previousFlag;
  }
});

describe("Machine account certification", () => {
  it("does not start a campaign unless the feature is enabled", async () => {
    delete process.env.READONLY_CERT_ENABLED;
    const store = memoryStore();
    await recordCustomer(store);
    assert.equal(stored(store).accounts[0]?.campaignStatus, undefined);
    const calls: Call[] = [];
    const result = await advanceTestDriveCampaigns(store, api({ calls }), { env: {} });
    assert.deepEqual(result, { checked: 0, advanced: 0, failed: 0, updated: [] });
    assert.equal(calls.length, 0);
  });

  it("records a pending campaign for a customer and still sends nothing to SailPoint during the DM", async () => {
    process.env.READONLY_CERT_ENABLED = "true";
    const store = memoryStore();
    await recordCustomer(store);
    assert.equal(stored(store).accounts[0]?.campaignStatus, "pending");
    assert.equal(stored(store).accounts[0]?.campaignId, undefined);
  });

  it("records a pending campaign for an internal account", async () => {
    process.env.READONLY_CERT_ENABLED = "true";
    const store = memoryStore();
    await recordTestDriveAccounts(store, {
      taskGid: TASK,
      slackUserId: REQUESTER,
      createdAt: CREATED,
      accountType: "internal",
      accounts: [{ account: "ada", signInName: "ada", identityId: "identity-1" }],
    });
    assert.equal(stored(store).accounts[0]?.campaignStatus, "pending");
    const calls: Call[] = [];
    const created = await advanceTestDriveCampaigns(store, api({ calls }), { env: { READONLY_CERT_ENABLED: "true" } });
    assert.equal(created.advanced, 1);
    assert.equal(stored(store).accounts[0]?.campaignStatus, "creating");
  });

  it("creates one campaign and does not reassign until a certification exists", async () => {
    process.env.READONLY_CERT_ENABLED = "true";
    const store = memoryStore();
    await recordCustomer(store);
    const calls: Call[] = [];
    const state = { calls };
    const created = await advanceTestDriveCampaigns(store, api(state), { env: { READONLY_CERT_ENABLED: "true" } });
    assert.equal(created.advanced, 1);
    assert.equal(stored(store).accounts[0]?.campaignStatus, "creating");
    assert.equal(stored(store).accounts[0]?.campaignId, "camp-1");
    assert.equal(calls.some((call) => call.method === "POST" && call.path.endsWith("/reassign")), false);
    const again = await advanceTestDriveCampaigns(store, api(state), { env: { READONLY_CERT_ENABLED: "true" } });
    assert.equal(again.advanced, 1);
    assert.equal(calls.filter((call) => call.method === "POST" && call.path === "/v2025/campaigns").length, 1);
  });

  it("reassigns the certification once the campaign is active, then marks it ready", async () => {
    const store = memoryStore();
    await recordCustomer(store);
    const calls: Call[] = [];
    const state = {
      calls,
      campaign: {
        id: "camp-1",
        name: `SAF Test Drive ${TASK}-0`,
        status: "ACTIVE",
        totalCertifications: 1,
      },
      certifications: [{ id: "cert-1", reviewer: { id: "owner-1" } }],
    };
    store.rows.set(expiryKey(TASK), {
      ...stored(store),
      accounts: [{ ...stored(store).accounts[0], campaignStatus: "creating", campaignId: "camp-1" }],
    });
    const reassigned = await advanceTestDriveCampaigns(store, api(state), { env: { READONLY_CERT_ENABLED: "true" } });
    assert.equal(reassigned.advanced, 1);
    assert.equal(stored(store).accounts[0]?.campaignStatus, "reassigning");
    assert.equal(calls.some((call) => call.path.endsWith("/reassign")), true);
    calls.length = 0;
    const ready = await advanceTestDriveCampaigns(store, api(state), { env: { READONLY_CERT_ENABLED: "true" } });
    assert.equal(ready.advanced, 1);
    assert.equal(stored(store).accounts[0]?.campaignStatus, "active");
    assert.equal(calls.some((call) => call.path.endsWith("/reassign")), false);
    assert.match(campaignStatusText(stored(store)), /1 machine account certification ready/);
  });

  it("keeps the credentials path moving when campaign creation fails", async () => {
    process.env.READONLY_CERT_ENABLED = "true";
    const store = memoryStore();
    await recordCustomer(store);
    const calls: Call[] = [];
    const result = await advanceTestDriveCampaigns(store, api({ calls, failCreate: true }), {
      env: { READONLY_CERT_ENABLED: "true" },
    });
    assert.equal(result.failed, 0);
    assert.equal(result.advanced, 1);
    assert.equal(stored(store).accounts[0]?.campaignStatus, "pending");
    assert.equal(stored(store).accounts[0]?.campaignAttempts, 1);
    assert.match(stored(store).accounts[0]?.campaignError ?? "", /could not create/i);
  });

  it("gives two accounts the same campaign", async () => {
    process.env.READONLY_CERT_ENABLED = "true";
    const store = memoryStore();
    await recordTestDriveAccounts(store, {
      taskGid: TASK,
      slackUserId: REQUESTER,
      createdAt: CREATED,
      accountType: "external",
      accounts: [
        { account: "ada", signInName: "ada", identityId: "identity-1" },
        { account: "bea", signInName: "bea", identityId: "identity-2" },
      ],
    });
    const calls: Call[] = [];
    const created = await advanceTestDriveCampaigns(store, api({ calls }), { env: { READONLY_CERT_ENABLED: "true" } });
    assert.equal(created.advanced, 2);
    assert.equal(calls.filter((call) => call.method === "POST" && call.path === "/v2025/campaigns").length, 1);
    assert.equal(stored(store).accounts[0]?.campaignId, "camp-1");
    assert.equal(stored(store).accounts[1]?.campaignId, "camp-1");
  });

  it("keeps waiting when the certification is still with its owner", async () => {
    const store = memoryStore();
    await recordCustomer(store);
    const calls: Call[] = [];
    const state = {
      calls,
      campaign: { id: "camp-1", name: "SAF Test Drive machine accounts 1", status: "ACTIVE", totalCertifications: 1 },
      certifications: [{ id: "cert-1", reviewer: { id: "owner-1" } }],
    };
    store.rows.set(expiryKey(TASK), {
      ...stored(store),
      accounts: [{
        ...stored(store).accounts[0],
        campaignStatus: "reassigning",
        campaignId: "camp-1",
        certificationId: "cert-1",
        reassignTaskId: "task-1",
      }],
    });
    for (let attempt = 0; attempt < 8; attempt += 1) {
      await advanceTestDriveCampaigns(store, api(state), { env: { READONLY_CERT_ENABLED: "true" } });
    }
    assert.equal(stored(store).accounts[0]?.campaignStatus, "reassigning");
    assert.equal(stored(store).accounts[0]?.campaignAttempts, undefined);
    assert.equal(calls.some((call) => call.path.endsWith("/reassign")), false);
  });

  it("fails the handoff when SailPoint reports the reassignment failed", async () => {
    const store = memoryStore();
    await recordCustomer(store);
    const calls: Call[] = [];
    store.rows.set(expiryKey(TASK), {
      ...stored(store),
      accounts: [{
        ...stored(store).accounts[0],
        campaignStatus: "reassigning",
        campaignId: "camp-1",
        certificationId: "cert-1",
        reassignTaskId: "task-1",
      }],
    });
    await advanceTestDriveCampaigns(store, api({
      calls,
      campaign: { id: "camp-1", name: "SAF Test Drive machine accounts 1", status: "ACTIVE", totalCertifications: 1 },
      certifications: [{ id: "cert-1", reviewer: { id: "owner-1" } }],
      task: { id: "task-1", status: "ERROR", errors: ["The certification could not be reassigned."] },
    }), { env: { READONLY_CERT_ENABLED: "true" } });
    assert.equal(stored(store).accounts[0]?.campaignStatus, "failed");
    assert.match(stored(store).accounts[0]?.campaignError ?? "", /could not be reassigned/);
  });

  it("resumes a handoff that was marked failed while the review was still moving", async () => {
    const store = memoryStore();
    await recordCustomer(store);
    store.rows.set(expiryKey(TASK), {
      ...stored(store),
      accounts: [{
        ...stored(store).accounts[0],
        campaignStatus: "failed",
        campaignId: "camp-1",
        certificationId: "cert-1",
        campaignAttempts: 8,
        campaignError: "The certification is still with its account owner.",
      }],
    });
    const state = {
      calls: [] as Call[],
      campaign: { id: "camp-1", name: "SAF Test Drive machine accounts 1", status: "ACTIVE", totalCertifications: 1 },
      certifications: [{ id: "cert-1", reviewer: { id: "identity-1" } }],
    };
    const resumed = await advanceTestDriveCampaigns(store, api(state), { env: { READONLY_CERT_ENABLED: "true" } });
    assert.equal(resumed.advanced, 1);
    assert.equal(stored(store).accounts[0]?.campaignStatus, "active");
  });

  it("starts a new campaign when the saved one was deleted", async () => {
    process.env.READONLY_CERT_ENABLED = "true";
    const store = memoryStore();
    await recordCustomer(store);
    await store.put(SHARED_CAMPAIGN_KEY, { campaignId: "deleted-campaign", batch: 1 });
    store.rows.set(expiryKey(TASK), {
      ...stored(store),
      accounts: [{
        ...stored(store).accounts[0],
        campaignStatus: "failed",
        campaignAttempts: 8,
        campaignError: "SailPoint API returned HTTP 404 for GET /v2025/campaigns/deleted-campaign.",
      }],
    });
    const calls: Call[] = [];
    const created = await advanceTestDriveCampaigns(store, api({ calls, missingCampaign: true }), {
      env: { READONLY_CERT_ENABLED: "true" },
    });
    assert.equal(created.advanced, 1);
    assert.equal(calls.filter((call) => call.method === "POST" && call.path === "/v2025/campaigns").length, 1);
    assert.equal(stored(store).accounts[0]?.campaignStatus, "creating");
    assert.equal(stored(store).accounts[0]?.campaignId, "camp-1");
  });

  it("closes the campaign record on deprovision without calling SailPoint", async () => {
    process.env.READONLY_CERT_ENABLED = "true";
    const store = memoryStore();
    await recordCustomer(store);
    const account = stored(store).accounts[0]!;
    store.rows.set(expiryKey(TASK), {
      ...stored(store),
      accounts: [{ ...account, campaignStatus: "creating", campaignId: "camp-1" }],
    });
    await decideTestDriveExpiry(
      store,
      { taskGid: TASK, userId: REQUESTER, action: "deprovision" },
      { deprovision: async () => "removed" },
    );
    assert.equal(stored(store).accounts[0]?.campaignStatus, "closed");
  });
});

const SECOND_TASK = "1214567890123999";
const ENV = { READONLY_CERT_ENABLED: "true", READONLY_CERT_LOW_WATER: "1" };
const NOW = new Date("2026-12-21T12:00:00.000Z");
const ACTIVE = { id: "camp-1", name: "SAF Test Drive machine accounts 1", status: "ACTIVE", totalCertifications: 3 };

function storedTask(store: ReturnType<typeof memoryStore>, taskGid: string): ExpiryRecord {
  return store.rows.get(expiryKey(taskGid)) as ExpiryRecord;
}

async function recordTwo(store: SafPocStore) {
  process.env.READONLY_CERT_ENABLED = "true";
  for (const [taskGid, account, identityId] of [
    [TASK, "ada", "identity-1"],
    [SECOND_TASK, "bea", "identity-2"],
  ] as const) {
    await recordTestDriveAccounts(store, {
      taskGid,
      slackUserId: REQUESTER,
      createdAt: CREATED,
      accountType: "external",
      accounts: [{ account, signInName: account, identityId }],
    });
  }
}

async function attachBoth(store: ReturnType<typeof memoryStore>) {
  for (const taskGid of [TASK, SECOND_TASK]) {
    store.rows.set(expiryKey(taskGid), {
      ...storedTask(store, taskGid),
      accounts: [{ ...storedTask(store, taskGid).accounts[0]!, campaignStatus: "creating", campaignId: "camp-1" }],
    });
  }
  await store.put(SHARED_CAMPAIGN_KEY, { campaignId: "camp-1", batch: 1, createdAt: NOW.toISOString() });
}

describe("Machine account certification under load", () => {
  it("creates one campaign when two ticks overlap", async () => {
    const store = memoryStore();
    await recordTwo(store);
    const calls: Call[] = [];
    const state = { calls, slow: true };
    await Promise.all([
      advanceTestDriveCampaigns(store, api(state), { env: ENV, now: NOW }),
      advanceTestDriveCampaigns(store, api(state), { env: ENV, now: NOW }),
    ]);
    assert.equal(calls.filter((call) => call.method === "POST" && call.path === "/v2025/campaigns").length, 1);
    assert.equal(store.rows.has(CERT_LOCK_KEY), false);
    await advanceTestDriveCampaigns(store, api(state), { env: ENV, now: NOW });
    assert.equal(storedTask(store, TASK).accounts[0]?.campaignId, "camp-1");
    assert.equal(storedTask(store, SECOND_TASK).accounts[0]?.campaignId, "camp-1");
    assert.equal(calls.filter((call) => call.method === "POST" && call.path === "/v2025/campaigns").length, 1);
  });

  it("gives overlapping ticks different reviews", async () => {
    const store = memoryStore();
    await recordTwo(store);
    await attachBoth(store);
    const calls: Call[] = [];
    const state = {
      calls,
      slow: true,
      campaign: ACTIVE,
      certifications: [
        { id: "cert-1", reviewer: { id: "owner-1" } },
        { id: "cert-2", reviewer: { id: "owner-2" } },
        { id: "cert-3", reviewer: { id: "owner-3" } },
      ],
    };
    await Promise.all([
      advanceTestDriveCampaigns(store, api(state), { env: ENV, now: NOW }),
      advanceTestDriveCampaigns(store, api(state), { env: ENV, now: NOW }),
    ]);
    const first = storedTask(store, TASK).accounts[0]?.certificationId;
    const second = storedTask(store, SECOND_TASK).accounts[0]?.certificationId;
    assert.ok(first && second);
    assert.notEqual(first, second);
    assert.equal(calls.filter((call) => call.path.endsWith("/reassign")).length, 2);
  });

  it("skips completed reviews and claims the one it takes", async () => {
    const store = memoryStore();
    await recordCustomer(store);
    store.rows.set(expiryKey(TASK), {
      ...stored(store),
      accounts: [{ ...stored(store).accounts[0]!, campaignStatus: "creating", campaignId: "camp-1" }],
    });
    await store.put(SHARED_CAMPAIGN_KEY, { campaignId: "camp-1", batch: 1, createdAt: NOW.toISOString() });
    await advanceTestDriveCampaigns(
      store,
      api({
        calls: [],
        campaign: ACTIVE,
        certifications: [
          { id: "cert-1", reviewer: { id: "owner-1" }, completed: true },
          { id: "cert-2", reviewer: { id: "owner-2" } },
        ],
      }),
      { env: ENV, now: NOW },
    );
    assert.equal(stored(store).accounts[0]?.certificationId, "cert-2");
    assert.equal(stored(store).accounts[0]?.certificationOwnerId, "owner-2");
    assert.deepEqual(store.rows.get(certificationClaimKey("camp-1", "cert-2")) && "claimed", "claimed");
  });

  it("picks another review when someone else took the one it claimed", async () => {
    const store = memoryStore();
    await recordCustomer(store);
    store.rows.set(expiryKey(TASK), {
      ...stored(store),
      accounts: [{
        ...stored(store).accounts[0]!,
        campaignStatus: "reassigning",
        campaignId: "camp-1",
        certificationId: "cert-1",
        certificationOwnerId: "owner-1",
      }],
    });
    await store.put(certificationClaimKey("camp-1", "cert-1"), { identityId: "identity-1" });
    await advanceTestDriveCampaigns(
      store,
      api({
        calls: [],
        campaign: ACTIVE,
        certifications: [{ id: "cert-1", reviewer: { id: "someone-else" } }],
      }),
      { env: ENV, now: NOW },
    );
    assert.equal(stored(store).accounts[0]?.campaignStatus, "creating");
    assert.equal(stored(store).accounts[0]?.certificationId, undefined);
    assert.equal(store.rows.has(certificationClaimKey("camp-1", "cert-1")), false);
  });

  it("waits while the lock is fresh and takes over a stale one", async () => {
    process.env.READONLY_CERT_ENABLED = "true";
    const store = memoryStore();
    await recordCustomer(store);
    const calls: Call[] = [];
    await store.put(CERT_LOCK_KEY, { lockedAt: NOW.toISOString() });
    await advanceTestDriveCampaigns(store, api({ calls }), { env: ENV, now: NOW });
    assert.equal(calls.filter((call) => call.method === "POST").length, 0);
    assert.equal(stored(store).accounts[0]?.campaignStatus, "pending");
    assert.equal(stored(store).accounts[0]?.campaignAttempts, undefined);

    await store.put(CERT_LOCK_KEY, { lockedAt: new Date(NOW.getTime() - 5 * 60_000).toISOString() });
    await advanceTestDriveCampaigns(store, api({ calls }), { env: ENV, now: NOW });
    assert.equal(calls.filter((call) => call.method === "POST" && call.path === "/v2025/campaigns").length, 1);
    assert.equal(stored(store).accounts[0]?.campaignStatus, "creating");
    assert.equal(store.rows.has(CERT_LOCK_KEY), false);
  });

  it("keeps a deprovision answer saved while a campaign step runs", async () => {
    const store = memoryStore();
    await recordCustomer(store);
    store.rows.set(expiryKey(TASK), {
      ...stored(store),
      accounts: [{ ...stored(store).accounts[0]!, campaignStatus: "creating", campaignId: "camp-1" }],
    });
    await store.put(SHARED_CAMPAIGN_KEY, { campaignId: "camp-1", batch: 1, createdAt: NOW.toISOString() });
    await advanceTestDriveCampaigns(
      store,
      api({
        calls: [],
        campaign: ACTIVE,
        certifications: [{ id: "cert-1", reviewer: { id: "owner-1" } }],
        onReassign: () => {
          store.rows.set(expiryKey(TASK), {
            ...stored(store),
            answer: { action: "deprovision", requestedAt: CREATED },
          });
        },
      }),
      { env: ENV, now: NOW },
    );
    assert.equal(stored(store).answer?.action, "deprovision");
    assert.equal(stored(store).accounts[0]?.campaignStatus, "reassigning");
  });

  it("builds the next batch once when free reviews run low, then promotes it", async () => {
    const store = memoryStore();
    await store.put(SHARED_CAMPAIGN_KEY, { campaignId: "camp-1", batch: 1, createdAt: NOW.toISOString() });
    const calls: Call[] = [];
    const state: Parameters<typeof api>[0] = {
      calls,
      campaign: ACTIVE,
      certifications: [{ id: "cert-1", reviewer: { id: "owner-1" } }],
    };
    const env = { READONLY_CERT_ENABLED: "true" };
    await advanceTestDriveCampaigns(store, api(state), { env, now: NOW });
    await advanceTestDriveCampaigns(store, api(state), { env, now: NOW });
    const creates = () => calls.filter((call) => call.method === "POST" && call.path === "/v2025/campaigns");
    assert.equal(creates().length, 1);
    assert.equal((creates()[0]?.body as { name: string }).name, "SAF Test Drive machine accounts 2");
    assert.ok(store.rows.has(NEXT_CAMPAIGN_KEY));
    assert.equal((store.rows.get(SHARED_CAMPAIGN_KEY) as { batch: number }).batch, 1);

    state.next = { id: "camp-2", name: "SAF Test Drive machine accounts 2", status: "ACTIVE", totalCertifications: 250 };
    await advanceTestDriveCampaigns(store, api(state), { env, now: NOW });
    assert.equal((store.rows.get(SHARED_CAMPAIGN_KEY) as { batch: number }).batch, 2);
    assert.equal(store.rows.has(NEXT_CAMPAIGN_KEY), false);
    assert.equal(creates().length, 1);
  });

  it("builds the next batch when the current one is older than 60 days", async () => {
    const store = memoryStore();
    const created = new Date(NOW.getTime() - 61 * 86_400_000).toISOString();
    await store.put(SHARED_CAMPAIGN_KEY, { campaignId: "camp-1", batch: 1, createdAt: created });
    const calls: Call[] = [];
    const certifications = Array.from({ length: 100 }, (_, index) => ({ id: `c-${index}`, reviewer: { id: `o-${index}` } }));
    await advanceTestDriveCampaigns(store, api({ calls, campaign: ACTIVE, certifications }), {
      env: { READONLY_CERT_ENABLED: "true" },
      now: NOW,
    });
    assert.equal(calls.filter((call) => call.method === "POST" && call.path === "/v2025/campaigns").length, 1);
  });

  it("reports the setup step as created, pending, then ok, without a second campaign", async () => {
    const store = memoryStore();
    const calls: Call[] = [];
    const state: Parameters<typeof api>[0] = { calls };
    const creates = () => calls.filter((call) => call.method === "POST" && call.path === "/v2025/campaigns").length;
    const first = await machineCampaignSetupStep(api(state), store, { READONLY_CERT_ENABLED: "true" });
    assert.equal(first.status, "created");
    const second = await machineCampaignSetupStep(api(state), store, { READONLY_CERT_ENABLED: "true" });
    assert.equal(second.status, "pending");
    state.campaign = { ...state.campaign!, status: "ACTIVE", totalCertifications: 250 };
    await store.put(certificationClaimKey("camp-1", "cert-1"), { identityId: "identity-1" });
    const third = await machineCampaignSetupStep(api(state), store, { READONLY_CERT_ENABLED: "true" });
    assert.equal(third.status, "ok");
    assert.match(third.detail, /250 reviews, 1 taken/);
    assert.equal(creates(), 1);
    const off = await machineCampaignSetupStep(api(state), store, {});
    assert.equal(off.status, "ok");
    assert.match(off.detail, /Off/);
  });
});
