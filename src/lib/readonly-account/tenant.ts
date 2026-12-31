import { machineCampaignSetupStep } from "@/lib/readonly-account/certification";
import { loadSafPocConfig } from "@/lib/saf-poc/config";
import type { SafPocStore } from "@/lib/saf-poc/storage";
import {
  createSailPointClient,
  SailPointApiError,
  type SailPointSetupConfig,
} from "@/lib/saf-poc/sailpoint";

export const TESTDRIVE_SOURCE_NAME = "TestDriveUsers";
export const TESTDRIVE_TYPE = "TestDrive";
export const TESTDRIVE_STATUS = "active";
export const IDENTITYNOW_SOURCE_NAME = "IdentityNow";
export const ROLE_NAME = "ReadOnly-Admins";
// How read-only access is granted. "capability" patches the identity's auth-user
// capabilities during activation (option B). "role" uses the ReadOnly-Admins role
// and the SAF Admin entitlement. Flip back to "role" to roll back.
export const ACCESS_GRANT_MODE: "role" | "capability" = "capability";
export const SAF_READONLY_CAPABILITY = "idn:saf-read-only-admin";
export const SAF_ADMIN_ENTITLEMENT = "SAF Admin";
export const TEST_EMAIL_DOMAIN = "testmail.identitysoon.com";
export const CAMPAIGN_LOCATION = "SAF Test Drive";
export const ACTIVE_STATE = "active";

const FIRST_NAMES = [
  "maya", "liam", "nora", "owen", "zara", "ava", "leo", "ruby", "ivy", "kai",
  "mia", "noah", "sara", "theo", "luca", "jade", "omar", "rosa", "ezra", "lena",
  "milo", "nina", "cole", "dana", "evan", "hugo", "iris", "kira", "luis", "nico",
] as const;
const LAST_NAMES = [
  "chen", "patel", "garcia", "kim", "nguyen", "silva", "khan", "lopez", "reyes",
  "shah", "ward", "baker", "costa", "diaz", "ford", "grant", "hayes", "kato",
  "lane", "ortiz", "price", "rivera", "stone", "perez", "vega", "west", "cruz",
  "park", "young", "boyd",
] as const;
const DIGITS = "23456789";
const ATTEMPTS_PER_LENGTH = 10;
const SAFE_ID = /^[A-Za-z0-9-]+$/;

type Client = ReturnType<typeof readonlyAccountClient>;
type JsonRecord = Record<string, unknown>;

export type StepStatus = "found" | "created" | "updated" | "ok" | "pending" | "failed";
export type SetupStep = { label: string; status: StepStatus; detail: string };

export type SetupResult = {
  ok: boolean;
  steps: SetupStep[];
  error?: string;
};

export type TestUser = {
  id: string;
  name: string;
  givenName: string;
  familyName: string;
  email: string;
};

export type AccountSchema = {
  names: string[];
  identityAttribute: string;
  displayAttribute: string;
};

export type TenantRefs = {
  sourceId: string;
  profileId: string;
  activeStateId: string;
  identityNowSourceId: string;
  sourceName?: string;
  accountNameIsEmail?: boolean;
  schema?: AccountSchema | null;
};

export type CreateResult = {
  user: TestUser;
  attempts: number;
  taskId: string | null;
  refs: TenantRefs;
  emailRedirect: string | null;
};

export type ActivationInput = Omit<TenantRefs, "identityNowSourceId"> & {
  identityNowSourceId?: string;
  userId: string;
  taskId?: string | null;
  accountName?: string;
  redirectEmail?: string;
  sendInvite?: boolean;
  inviteEmail?: string;
  inviteSent?: boolean;
  inviteError?: string | null;
  attempt: number;
  processed: boolean;
};

export type ActivationResult = {
  done: boolean;
  phase: "account-pending" | "identity-pending" | "activating" | "complete";
    detail: string;
    identityId: string | null;
    alias: string | null;
  processed: boolean;
  lifecycleState: string | null;
  accountEnabled: boolean | null;
  roleAssigned: boolean;
  inviteSent: boolean;
  inviteError: string | null;
};

const EXPERIMENTAL_HEADER = { "X-SailPoint-Experimental": "true" };

export function readonlyAccountClient(config: SailPointSetupConfig = loadSafPocConfig()) {
  const client = createSailPointClient(config);
  return {
    ...client,
    listRecords: (path: string, extraHeaders?: Record<string, string>) =>
      client.listRecords(path, { ...EXPERIMENTAL_HEADER, ...extraHeaders }),
    request: (
      method: string,
      path: string,
      body?: unknown,
      contentType?: string,
      extraHeaders?: Record<string, string>,
    ) =>
      client.request(method, path, body, contentType, {
        ...EXPERIMENTAL_HEADER,
        ...extraHeaders,
      }),
    requestWithScope: (
      scope: string,
      method: string,
      path: string,
      body?: unknown,
      contentType?: string,
      extraHeaders?: Record<string, string>,
      credentials?: { clientId: string; clientSecret: string },
    ) =>
      client.requestWithScope(scope, method, path, body, contentType, {
        ...EXPERIMENTAL_HEADER,
        ...extraHeaders,
      }, credentials),
    passwordCredentials: client.passwordCredentials,
  };
}

function record(value: unknown): JsonRecord {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as JsonRecord)
    : {};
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

async function list(client: Client, path: string): Promise<JsonRecord[]> {
  return (await client.listRecords(path)).map(record);
}

function accountIsUser(account: JsonRecord, userId: string): boolean {
  const attributes = record(account.attributes);
  return (
    text(account.nativeIdentity) === userId ||
    text(attributes.id) === userId ||
    text(attributes["e-mail"]) === userId
  );
}

async function assertCreateTask(client: Client, taskId: string | null | undefined) {
  if (!taskId || !SAFE_ID.test(taskId)) {
    return;
  }
  const status = record(
    await client.request("GET", `/task-status/v1/${encodeURIComponent(taskId)}`).catch(() => null),
  );
  const completion = text(status.completionStatus).toUpperCase();
  if (["ERROR", "FAILED", "FAILURE", "TERMINATED"].includes(completion)) {
    throw new Error(`The ${TESTDRIVE_SOURCE_NAME} account task failed (${completion}). ${inputTaskDetail(status)}`);
  }
}

function inputTaskDetail(status: JsonRecord): string {
  const messages = Array.isArray(status.messages) ? status.messages : [];
  const textValue = messages
    .map((entry) => text(record(record(entry).localizedText).text) || text(record(entry).key))
    .find(Boolean);
  return textValue ?? "Check Task Manager for that task id.";
}

function requireSafeId(label: string, value: string): string {
  if (!SAFE_ID.test(value)) {
    throw new Error(`${label} is missing or invalid.`);
  }
  return value;
}

async function findSourceByName(client: Client, name: string): Promise<JsonRecord | null> {
  const sources = await list(client, filtered("/sources/v1", `name eq ${quoted(name)}`));
  const source = sources.find((candidate) => text(candidate.name) === name);
  if (!source || !text(source.id)) {
    return null;
  }
  return source;
}

async function findSource(client: Client, name: string): Promise<JsonRecord> {
  const source = await findSourceByName(client, name);
  if (!source) {
    throw new Error(`Source "${name}" was not found in the tenant.`);
  }
  return source;
}

async function findProfile(client: Client, sourceId: string, sourceName: string): Promise<JsonRecord> {
  const profiles = await list(client, "/identity-profiles/v1");
  const profile = profiles.find(
    (candidate) => text(record(candidate.authoritativeSource).id) === sourceId,
  );
  if (!profile || !text(profile.id)) {
    throw new Error(
      `No identity profile uses "${sourceName}" as its authoritative source.`,
    );
  }
  return profile;
}

async function findActiveState(client: Client, profileId: string): Promise<JsonRecord | null> {
  const states = await list(
    client,
    `/identity-profiles/v1/${encodeURIComponent(profileId)}/lifecycle-states`,
  );
  return states.find((state) => text(state.technicalName) === ACTIVE_STATE) ?? null;
}

// Reads the identity's IdentityNow account and returns that account's source id.
async function findIdentityNowSourceId(client: Client, identityId: string): Promise<string> {
  const accounts = await list(
    client,
    filtered("/v3/accounts", `identityId eq ${quoted(identityId)}`),
  );
  const identityNow = accounts.find(
    (account) =>
      (text(account.sourceName) || text(record(account.source).name)) === IDENTITYNOW_SOURCE_NAME,
  );
  return identityNow ? text(identityNow.sourceId) || text(record(identityNow.source).id) : "";
}

async function findSafAdminEntitlement(client: Client): Promise<JsonRecord> {
  const entitlements = await list(
    client,
    filtered("/entitlements/v1", `name eq ${quoted(SAF_ADMIN_ENTITLEMENT)}`),
  );
  const named = entitlements.filter(
    (entitlement) => text(entitlement.name) === SAF_ADMIN_ENTITLEMENT,
  );
  const entitlement =
    named.find(
      (candidate) => text(record(candidate.source).name) === IDENTITYNOW_SOURCE_NAME,
    ) ?? (named.length === 1 ? named[0] : undefined);
  if (!entitlement || !text(entitlement.id)) {
    throw new Error(
      `Entitlement "${SAF_ADMIN_ENTITLEMENT}" was not found on the ${IDENTITYNOW_SOURCE_NAME} source.`,
    );
  }
  return entitlement;
}

// IdentityNow is a built-in SailPoint source and does not appear in the sources list.
// In capability mode the id is read from the identity's own accounts during activation.
async function identityNowSourceId(client: Client): Promise<string> {
  if (ACCESS_GRANT_MODE === "capability") {
    return "";
  }
  const entitlement = await findSafAdminEntitlement(client);
  const fromList = text(record(entitlement.source).id);
  if (fromList) {
    return fromList;
  }
  const full = record(
    await client.request(
      "GET",
      `/entitlements/v1/${encodeURIComponent(text(entitlement.id))}`,
    ),
  );
  const fromDetail = text(record(full.source).id);
  if (fromDetail) {
    return fromDetail;
  }
  throw new Error(
    `The ${SAF_ADMIN_ENTITLEMENT} entitlement did not include its ${IDENTITYNOW_SOURCE_NAME} source id.`,
  );
}

export function roleMembership(sourceId: string) {
  return {
    type: "STANDARD",
    criteria: {
      operation: "OR",
      children: [
        {
          operation: "EQUALS",
          key: { type: "ACCOUNT", property: "attribute.type", sourceId },
          stringValue: TESTDRIVE_TYPE,
        },
      ],
    },
  };
}

function hasTypeCriteria(membership: unknown, sourceId: string): boolean {
  const matches = (node: unknown): boolean => {
    const criteria = record(node);
    const key = record(criteria.key);
    if (
      text(criteria.operation) === "EQUALS" &&
      text(key.property) === "attribute.type" &&
      text(key.sourceId) === sourceId &&
      text(criteria.stringValue) === TESTDRIVE_TYPE
    ) {
      return true;
    }
    return Array.isArray(criteria.children) && criteria.children.some(matches);
  };
  return matches(record(membership).criteria);
}

function membershipWithType(membership: unknown, sourceId: string) {
  if (hasTypeCriteria(membership, sourceId)) {
    return membership;
  }
  const child = roleMembership(sourceId).criteria.children[0];
  const current = record(membership);
  const criteria = record(current.criteria);
  if (text(current.type) === "STANDARD" && text(criteria.operation) === "OR" && Array.isArray(criteria.children)) {
    return {
      ...current,
      criteria: { ...criteria, children: [...criteria.children, child] },
    };
  }
  return roleMembership(sourceId);
}

export function rolePatch(role: JsonRecord, entitlementId: string, sourceId: string) {
  const operations: Array<{ op: string; path: string; value: unknown }> = [];
  if (role.enabled !== true) {
    operations.push({ op: "replace", path: "/enabled", value: true });
  }
  const entitlements = Array.isArray(role.entitlements) ? role.entitlements : [];
  if (!entitlements.some((entry) => text(record(entry).id) === entitlementId)) {
    operations.push({
      op: "add",
      path: "/entitlements/-",
      value: { type: "ENTITLEMENT", id: entitlementId },
    });
  }
  const next = membershipWithType(role.membership, sourceId);
  if (JSON.stringify(role.membership ?? null) !== JSON.stringify(next)) {
    operations.push({ op: "replace", path: "/membership", value: next });
  }
  return operations;
}

async function patch(client: Client, path: string, operations: unknown[]) {
  return client.request("PATCH", path, operations, "application/json-patch+json");
}

async function readAccountSchema(client: Client, sourceId: string): Promise<AccountSchema> {
  const schemas = await list(client, `/sources/v1/${encodeURIComponent(sourceId)}/schemas`);
  const account =
    schemas.find((schema) => text(schema.name).toLowerCase() === "account") ?? schemas[0];
  if (!account) {
    throw new Error(`SailPoint did not return an account schema for ${TESTDRIVE_SOURCE_NAME}.`);
  }
  const attributes = Array.isArray(account.attributes) ? account.attributes : [];
  const names = attributes.map((attribute) => text(record(attribute).name)).filter(Boolean);
  if (!names.some((name) => name.toLowerCase() === "type")) {
    throw new Error(
      `The ${ROLE_NAME} role cannot be granted from ${TESTDRIVE_SOURCE_NAME}. The account schema has no type attribute.`,
    );
  }
  return {
    names,
    identityAttribute: text(account.identityAttribute) || "e-mail",
    displayAttribute: text(account.displayAttribute) || "e-mail",
  };
}

async function chooseAccountSource(client: Client): Promise<{
  source: JsonRecord;
  profile: JsonRecord;
  schema: AccountSchema;
}> {
  const source = await findSource(client, TESTDRIVE_SOURCE_NAME);
  const sourceId = text(source.id);
  return {
    source,
    profile: await findProfile(client, sourceId, TESTDRIVE_SOURCE_NAME),
    schema: await readAccountSchema(client, sourceId),
  };
}

// Helpdesk reset codes (digit tokens) are off by default and can only be enabled through the API.
// Path and values follow the Test Drive onboarding runbook (Step 1). The tenant must match all
// three values, so a tenant left at SailPoint's 5-minute default is updated, not reported as ok.
// The 72-hour duration (4320 minutes) is accepted on this tenant once the SailPoint feature flag is on.
// The setup step keeps the tenant at this value, so a later setup run does not shorten the code.
export const PASSWORD_ORG_CONFIG_PATH = "/v2025/password-org-config";
export const DIGIT_TOKEN_DURATION_MINUTES = 4320;
export const DIGIT_TOKEN_LENGTH = 6;

function digitTokenSummary(length: unknown, minutes: unknown): string {
  return `${String(length ?? "")}-digit codes, valid ${String(minutes ?? "")} min`;
}

async function ensureDigitTokenEnabled(client: Client): Promise<SetupStep> {
  const label = "Digit-token reset";
  const current = record(await client.request("GET", PASSWORD_ORG_CONFIG_PATH));
  const matches =
    current.digitTokenEnabled === true &&
    current.digitTokenLength === DIGIT_TOKEN_LENGTH &&
    current.digitTokenDurationMinutes === DIGIT_TOKEN_DURATION_MINUTES;
  if (matches) {
    return {
      label,
      status: "ok",
      detail: digitTokenSummary(current.digitTokenLength, current.digitTokenDurationMinutes),
    };
  }
  await client.request("PUT", PASSWORD_ORG_CONFIG_PATH, {
    digitTokenEnabled: true,
    digitTokenDurationMinutes: DIGIT_TOKEN_DURATION_MINUTES,
    digitTokenLength: DIGIT_TOKEN_LENGTH,
  });
  const confirmed = record(await client.request("GET", PASSWORD_ORG_CONFIG_PATH));
  if (confirmed.digitTokenEnabled !== true) {
    throw new Error("SailPoint did not keep digit-token reset on after the update.");
  }
  return {
    label,
    status: "updated",
    detail: `Was ${digitTokenSummary(current.digitTokenLength, current.digitTokenDurationMinutes)}. Now ${digitTokenSummary(DIGIT_TOKEN_LENGTH, DIGIT_TOKEN_DURATION_MINUTES)}.`,
  };
}

export async function setupTenant(
  client: Client,
  options: { store?: SafPocStore; env?: NodeJS.ProcessEnv } = {},
): Promise<SetupResult> {
  const steps: SetupStep[] = [];
  try {
    const chosen = await chooseAccountSource(client);
    const source = chosen.source;
    const sourceName = text(source.name);
    const sourceId = text(source.id);
    steps.push({ label: `${sourceName} source`, status: "found", detail: sourceId });

    const profile = chosen.profile;
    const profileId = text(profile.id);
    steps.push({
      label: "Identity profile",
      status: "found",
      detail: text(profile.name) || profileId,
    });

    const active = await findActiveState(client, profileId);
    if (!active) {
      const created = record(
        await client.request(
          "POST",
          `/identity-profiles/v1/${encodeURIComponent(profileId)}/lifecycle-states`,
          { name: "Active", technicalName: ACTIVE_STATE, enabled: true },
        ),
      );
      steps.push({ label: "Active lifecycle state", status: "created", detail: text(created.id) });
    } else if (active.enabled !== true) {
      await patch(
        client,
        `/identity-profiles/v1/${encodeURIComponent(profileId)}/lifecycle-states/${encodeURIComponent(text(active.id))}`,
        [{ op: "replace", path: "/enabled", value: true }],
      );
      steps.push({ label: "Active lifecycle state", status: "updated", detail: "Enabled" });
    } else {
      steps.push({ label: "Active lifecycle state", status: "ok", detail: text(active.id) });
    }

    steps.push(await ensureDigitTokenEnabled(client));

    // Starts the first machine account campaign before go-live. Runs in every access mode.
    if (options.store) {
      const campaign = await machineCampaignSetupStep(client, options.store, options.env);
      steps.push(campaign);
      if (campaign.status === "failed") {
        return { ok: false, steps, error: campaign.detail };
      }
    }

    if (ACCESS_GRANT_MODE === "capability") {
      steps.push({
        label: "Access grant",
        status: "ok",
        detail: `${SAF_READONLY_CAPABILITY} and the ${SOURCE_READ_ONLY_LEVEL_NAME} level are set on each identity at activation`,
      });
      return { ok: true, steps };
    }

    const entitlement = await findSafAdminEntitlement(client);
    const entitlementId = text(entitlement.id);
    steps.push({
      label: `${SAF_ADMIN_ENTITLEMENT} entitlement`,
      status: "found",
      detail: `${text(record(entitlement.source).name) || IDENTITYNOW_SOURCE_NAME} · ${entitlementId}`,
    });

    const roles = await list(client, filtered("/roles/v1", `name eq ${quoted(ROLE_NAME)}`));
    const existing = roles.find((role) => text(role.name) === ROLE_NAME);
    if (!existing) {
      const owner = record(source.owner);
      if (!text(owner.id)) {
        throw new Error(`"${sourceName}" has no owner to own the role.`);
      }
      const created = record(
        await client.request("POST", "/roles/v1", {
          name: ROLE_NAME,
          description: `Grants ${SAF_ADMIN_ENTITLEMENT} to ${TESTDRIVE_SOURCE_NAME} accounts whose type is ${TESTDRIVE_TYPE}.`,
          owner: { type: "IDENTITY", id: text(owner.id), name: text(owner.name) },
          enabled: true,
          requestable: false,
          accessProfiles: [],
          entitlements: [{ type: "ENTITLEMENT", id: entitlementId }],
          membership: roleMembership(sourceId),
        }),
      );
      steps.push({ label: `${ROLE_NAME} role`, status: "created", detail: text(created.id) });
    } else {
      const roleId = text(existing.id);
      const role = record(
        await client.request("GET", `/roles/v1/${encodeURIComponent(roleId)}`),
      );
      const operations = rolePatch(role, entitlementId, sourceId);
      if (operations.length > 0) {
        await patch(client, `/roles/v1/${encodeURIComponent(roleId)}`, operations);
        steps.push({
          label: `${ROLE_NAME} role`,
          status: "updated",
          detail: operations.map((operation) => operation.path).join(", "),
        });
      } else {
        steps.push({ label: `${ROLE_NAME} role`, status: "ok", detail: roleId });
      }
    }
    return { ok: true, steps };
  } catch (error) {
    const message = error instanceof Error ? error.message : "Tenant setup failed.";
    steps.push({ label: "Setup stopped", status: "failed", detail: message });
    return { ok: false, steps, error: message };
  }
}

function pick<T>(values: readonly T[], random: () => number): T {
  return values[Math.floor(random() * values.length) % values.length];
}

function capitalize(value: string): string {
  return value.charAt(0).toUpperCase() + value.slice(1);
}

export function generateTestUser(digits: number, random: () => number = Math.random): TestUser {
  const first = pick(FIRST_NAMES, random);
  const last = pick(LAST_NAMES, random);
  let suffix = "";
  for (let index = 0; index < digits; index += 1) {
    suffix += pick(DIGITS.split(""), random);
  }
  const id = `${first}.${last}${suffix}`;
  return {
    id,
    name: `${capitalize(first)} ${capitalize(last)}`,
    givenName: capitalize(first),
    familyName: capitalize(last),
    email: `${id}@${TEST_EMAIL_DOMAIN}`,
  };
}

export const NAME_LISTS = { first: FIRST_NAMES, last: LAST_NAMES, digits: DIGITS };

// Test Drive accounts use fun adjective.animal names with a 4-digit suffix, agreed in the
// Dec 2 feedback meeting. The suffix keeps names unique. Lead SE customers keep the older names.
const FUN_ADJECTIVES = [
  "happy", "brave", "calm", "bright", "swift", "clever", "eager", "gentle", "jolly", "lively",
  "mighty", "nimble", "proud", "quiet", "sunny", "witty", "zesty", "bold", "cosmic", "daring",
  "fuzzy", "golden", "jazzy", "keen", "lucky", "merry", "noble", "rapid", "silver", "tidy",
] as const;
const FUN_ANIMALS = [
  "panda", "otter", "falcon", "tiger", "koala", "badger", "lynx", "heron", "fox", "owl",
  "whale", "gecko", "bison", "lemur", "moose", "narwhal", "puffin", "raven", "sloth", "tapir",
  "walrus", "yak", "zebra", "ibis", "jaguar", "kiwi", "llama", "magpie", "newt", "quokka",
] as const;
export const FUN_NAME_DIGITS = 4;

export function generateFunTestUser(random: () => number = Math.random): TestUser {
  const adjective = pick(FUN_ADJECTIVES, random);
  const animal = pick(FUN_ANIMALS, random);
  let suffix = "";
  for (let index = 0; index < FUN_NAME_DIGITS; index += 1) {
    suffix += pick(DIGITS.split(""), random);
  }
  const id = `${adjective}.${animal}${suffix}`;
  return {
    id,
    name: `${capitalize(adjective)} ${capitalize(animal)}`,
    givenName: capitalize(adjective),
    familyName: capitalize(animal),
    email: `${id}@${TEST_EMAIL_DOMAIN}`,
  };
}

async function isTaken(client: Client, sourceId: string, user: TestUser): Promise<boolean> {
  const names = user.email && user.email !== user.id ? [user.id, user.email] : [user.id];
  for (const name of names) {
    const accounts = await list(
      client,
      filtered(
        "/accounts/v1",
        `sourceId eq ${quoted(sourceId)} and nativeIdentity eq ${quoted(name)}`,
      ),
    );
    if (accounts.length > 0) {
      return true;
    }
  }
  const identities = await list(
    client,
    filtered(
      "/identities/v1",
      `alias eq ${quoted(user.id)} or email eq ${quoted(user.email)}`,
    ),
  );
  return identities.some(
    (identity) =>
      text(identity.alias).toLowerCase() === user.id.toLowerCase() ||
      identityUsesEmail(identity, user.email),
  );
}

export async function pickUniqueUser(
  client: Client,
  sourceId: string,
  random: () => number = Math.random,
): Promise<{ user: TestUser; attempts: number }> {
  let attempts = 0;
  for (let index = 0; index < ATTEMPTS_PER_LENGTH; index += 1) {
    attempts += 1;
    const user = generateFunTestUser(random);
    if (!(await isTaken(client, sourceId, user))) {
      return { user, attempts };
    }
  }
  throw new Error(
    `Could not find an unused test account name after ${attempts} attempts. Try again.`,
  );
}

// The names an account can have on the source: the short id (new accounts) or the full email
// (accounts created before the change). Either one finds it.
function accountNameCandidates(name: string): string[] {
  const trimmed = name.trim();
  if (trimmed.includes("@")) {
    const local = trimmed.slice(0, trimmed.indexOf("@"));
    return local ? [trimmed, local] : [trimmed];
  }
  return [trimmed, `${trimmed}@${TEST_EMAIL_DOMAIN}`];
}

export async function findTestAccountByEmail(client: Client, email: string): Promise<CreateResult | null> {
  return findTestAccountByName(client, email);
}

export async function findTestAccountByName(client: Client, name: string): Promise<CreateResult | null> {
  const refs = await resolveRefs(client);
  let found: JsonRecord | undefined;
  let foundName = name.trim();
  for (const candidate of accountNameCandidates(name)) {
    const accounts = await list(
      client,
      filtered("/accounts/v1", `sourceId eq ${quoted(refs.sourceId)} and nativeIdentity eq ${quoted(candidate)}`),
    );
    found = accounts.find((account) => accountIsUser(account, candidate));
    if (found) {
      foundName = candidate;
      break;
    }
  }
  const account = found;
  if (!account) {
    return null;
  }
  const attributes = record(account.attributes);
  const id = text(account.nativeIdentity) || text(attributes["e-mail"]) || foundName;
  const givenName = text(attributes.givenName);
  const familyName = text(attributes.familyName);
  const fallbackEmail = foundName.includes("@") ? foundName : `${foundName}@${TEST_EMAIL_DOMAIN}`;
  return {
    user: {
      id,
      name: `${givenName} ${familyName}`.trim() || id,
      givenName,
      familyName,
      email: text(attributes["e-mail"]) || fallbackEmail,
    },
    attempts: 0,
    taskId: null,
    refs,
    emailRedirect: null,
  };
}

export type RemoveTestAccountInput = { identityId: string | null; accountName: string };
export type RemoveTestAccountOptions = {
  sleep?: (ms: number) => Promise<void>;
  checks?: number;
  intervalMs?: number;
  // When true, only check whether the account and identity are gone; do not re-send DELETE.
  checkOnly?: boolean;
};

// The TestDriveUsers account(s) for one test user: the ones correlated to the identity, plus any
// found by sign-in name (an account that never correlated, or an identity id we do not have).
async function testDriveSourceAccounts(
  client: Client,
  sourceId: string,
  input: RemoveTestAccountInput,
): Promise<JsonRecord[]> {
  const found = new Map<string, JsonRecord>();
  if (input.identityId) {
    const correlated = await list(
      client,
      filtered("/accounts/v1", `sourceId eq ${quoted(sourceId)} and identityId eq ${quoted(input.identityId)}`),
    );
    for (const account of correlated) {
      found.set(text(account.id), account);
    }
  }
  for (const candidate of accountNameCandidates(input.accountName)) {
    const named = await list(
      client,
      filtered("/accounts/v1", `sourceId eq ${quoted(sourceId)} and nativeIdentity eq ${quoted(candidate)}`),
    );
    for (const account of named) {
      if (accountIsUser(account, candidate)) {
        found.set(text(account.id), account);
      }
    }
  }
  return [...found.values()].filter((account) => text(account.id));
}

// Deleting the identity alone leaves its TestDriveUsers account behind, and the authoritative source
// brings the identity back. So the account goes first. A source that refuses a delete gets SailPoint's
// asynchronous remove instead. Both are tasks, so the caller confirms the result afterwards.
async function deleteSourceAccount(client: Client, accountId: string): Promise<void> {
  const path = `/accounts/v1/${encodeURIComponent(accountId)}`;
  try {
    await client.request("DELETE", path);
    return;
  } catch (error) {
    if (!(error instanceof SailPointApiError)) {
      throw error;
    }
    if (error.status === 404) {
      return;
    }
    if (![400, 403, 405].includes(error.status)) {
      throw error;
    }
  }
  try {
    await client.request("POST", `${path}/remove`);
  } catch (error) {
    if (!(error instanceof SailPointApiError && error.status === 404)) {
      throw error;
    }
  }
}

async function identityStillExists(client: Client, identityId: string): Promise<boolean> {
  try {
    await client.request("GET", `/identities/v1/${encodeURIComponent(identityId)}`);
    return true;
  } catch (error) {
    if (error instanceof SailPointApiError && error.status === 404) {
      return false;
    }
    throw error;
  }
}

export type RemoveTestAccountOutcome = "removed" | "not-found" | "pending";

// Removes a Test Drive user from the tenant and confirms it is gone. Returns "not-found" when neither
// the account nor the identity exists, "removed" when confirmed gone, or "pending" when SailPoint
// accepted the delete but has not finished yet (so a later tick can re-check with checkOnly: true).
// Throws only when SailPoint rejects a delete or lookup.
export async function removeTestDriveAccount(
  client: Client,
  input: RemoveTestAccountInput,
  options: RemoveTestAccountOptions = {},
): Promise<RemoveTestAccountOutcome> {
  const sleep = options.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  // Bounded per-tick wait: 2 checks, 3 seconds apart (~3s) on the first pass, or 1 check on follow-ups.
  const checks = options.checks ?? (options.checkOnly ? 1 : 2);
  const intervalMs = options.intervalMs ?? 3000;
  const sourceId = text((await findSource(client, TESTDRIVE_SOURCE_NAME)).id);

  if (!options.checkOnly) {
    const accounts = await testDriveSourceAccounts(client, sourceId, input);
    const identityFound = input.identityId ? await identityStillExists(client, input.identityId) : false;
    if (accounts.length === 0 && !identityFound) {
      return "not-found";
    }
    for (const account of accounts) {
      await deleteSourceAccount(client, text(account.id));
    }
    // Best effort: removing the authoritative account usually removes the identity too. The checks
    // below decide whether it worked.
    if (input.identityId && identityFound) {
      try {
        await client.request("DELETE", `/v3/identities/${encodeURIComponent(input.identityId)}`);
      } catch (error) {
        if (!(error instanceof SailPointApiError && error.status === 404)) {
          console.warn(
            JSON.stringify({
              kind: "test-drive-deprovision-identity-delete",
              account: input.accountName,
              error: error instanceof Error ? error.message : "unknown error",
            }),
          );
        }
      }
    }
  }

  for (let check = 1; check <= checks; check += 1) {
    const accountsLeft = (await testDriveSourceAccounts(client, sourceId, input)).length;
    const identityLeft = input.identityId ? await identityStillExists(client, input.identityId) : false;
    if (accountsLeft === 0) {
      if (identityLeft && input.identityId) {
        try {
          await client.request("DELETE", `/v3/identities/${encodeURIComponent(input.identityId)}`);
        } catch (error) {
          if (!(error instanceof SailPointApiError && error.status === 404)) {
            console.warn(
              JSON.stringify({
                kind: "test-drive-deprovision-identity-delete",
                account: input.accountName,
                pass: "confirm",
                error: error instanceof Error ? error.message : "unknown error",
              }),
            );
          }
        }
      }
      console.info(
        JSON.stringify({
          kind: "test-drive-deprovision",
          account: input.accountName,
          checks: check,
          checkOnly: Boolean(options.checkOnly),
          outcome: "removed",
          ...(identityLeft ? { identityLingering: true } : {}),
        }),
      );
      return "removed";
    }
    if (check < checks) {
      await sleep(intervalMs);
    }
  }
  return "pending";
}

async function resolveRefs(client: Client): Promise<TenantRefs> {
  const chosen = await chooseAccountSource(client);
  const sourceId = text(chosen.source.id);
  const profileId = text(chosen.profile.id);
  const active = await findActiveState(client, profileId);
  if (!active || active.enabled !== true) {
    throw new Error("The active lifecycle state is not ready. Run Set up tenant first.");
  }
  if (ACCESS_GRANT_MODE === "role") {
    const roles = await list(client, filtered("/roles/v1", `name eq ${quoted(ROLE_NAME)}`));
    if (!roles.some((role) => text(role.name) === ROLE_NAME && role.enabled === true)) {
      throw new Error(`The ${ROLE_NAME} role is not ready. Run Set up tenant first.`);
    }
  }
  return {
    sourceId,
    sourceName: text(chosen.source.name),
    profileId,
    activeStateId: text(active.id),
    identityNowSourceId: await identityNowSourceId(client),
    // New accounts are named with the short id (bold.quokka7344), which is what the requester
    // types as the username. Accounts created before this change are named with the full email;
    // they are found by their saved account name, so they keep working. A source whose identity
    // attribute is the email can only be named with the email.
    accountNameIsEmail: schemaNamesAccountsByEmail(chosen.schema),
    schema: chosen.schema,
  };
}

const EMAIL_TEST_MODE_PATH = "/beta/notification-preferences/email-test-mode";

export function normalizeRedirectEmail(value: string): string {
  const email = value.trim();
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || email.length > 254) {
    throw new Error("Enter a valid email address for tenant email redirection.");
  }
  return email;
}

export async function setTenantEmailRedirect(client: Client, email: string): Promise<string> {
  const address = normalizeRedirectEmail(email);
  await client.request("PUT", EMAIL_TEST_MODE_PATH, {
    emailTestMode: true,
    emailTestAddress: address,
  });
  return address;
}

export function leadSePlusAddress(leadEmail: string, id: string): string {
  const trimmed = leadEmail.trim();
  const at = trimmed.lastIndexOf("@");
  const local = at > 0 ? trimmed.slice(0, at).split("+")[0] : "";
  const domain = at > 0 ? trimmed.slice(at + 1) : "";
  if (!local || !domain || domain.includes("@") || !/^[a-z0-9.]+$/i.test(id)) {
    throw new Error("The Lead SE email is not valid.");
  }
  return `${local}+${id}@${domain}`;
}

export async function pickUniqueLeadSeCustomer(
  client: Client,
  sourceId: string,
  leadEmail: string,
  random: () => number = Math.random,
): Promise<{ user: TestUser; attempts: number }> {
  let attempts = 0;
  for (const digits of [0, 2, 3]) {
    for (let index = 0; index < ATTEMPTS_PER_LENGTH; index += 1) {
      attempts += 1;
      const generated = generateTestUser(digits, random);
      const user: TestUser = {
        ...generated,
        email: leadSePlusAddress(leadEmail, generated.id),
      };
      if (!(await isTaken(client, sourceId, user))) {
        return { user, attempts };
      }
    }
  }
  throw new Error(
    `Could not find an unused test account name after ${attempts} attempts. Try again.`,
  );
}

export function requestedUser(
  givenName: string,
  familyName: string,
  email: string,
  digits = 0,
  random: () => number = Math.random,
): TestUser {
  let suffix = "";
  for (let index = 0; index < digits; index += 1) {
    suffix += pick(DIGITS.split(""), random);
  }
  const first = givenName.trim().toLowerCase();
  const last = familyName.trim().toLowerCase();
  const id = `${first}.${last}${suffix}`;
  return {
    id,
    name: `${capitalize(first)} ${capitalize(last)}`,
    givenName: capitalize(first),
    familyName: capitalize(last),
    email: email.trim(),
  };
}

// The account's location is "SAF Test Drive <taskGid>". It holds only the Asana task id, never a link.
export function asanaAccountLocation(taskGid: string): string {
  return `${CAMPAIGN_LOCATION} ${taskGid}`;
}

// The task id from an account location, or "" when the location has no task id.
export function asanaTaskGidFromLocation(location: string): string {
  const trimmed = location.trim();
  const exact = trimmed.match(/^SAF Test Drive (\d{5,20})$/);
  if (exact?.[1]) {
    return exact[1];
  }
  return trimmed.match(/SAF Test Drive\s+(\d{5,20})/)?.[1] ?? "";
}

function accountCreatedDate(raw: unknown): string | null {
  const value = text(raw).trim();
  if (!value) {
    return null;
  }
  if (/^\d{4}-\d{2}-\d{2}/.test(value)) {
    return value.slice(0, 10);
  }
  const epoch = Date.parse(value);
  if (Number.isFinite(epoch)) {
    return new Date(epoch).toISOString().slice(0, 10);
  }
  return null;
}

function identityUsesEmail(identity: JsonRecord, email: string): boolean {
  const wanted = email.trim().toLowerCase();
  const attributes = record(identity.attributes);
  return [identity.email, identity.workEmail, attributes.email, attributes["e-mail"]].some(
    (value) => text(value).toLowerCase() === wanted,
  );
}

export async function pickUniqueRequestedUser(
  client: Client,
  sourceId: string,
  givenName: string,
  familyName: string,
  email: string,
  random: () => number = Math.random,
): Promise<{ user: TestUser; attempts: number }> {
  const identities = await list(
    client,
    filtered("/identities/v1", `email eq ${quoted(email.trim())}`),
  );
  const matches = identities.filter((identity) => identityUsesEmail(identity, email));
  if (matches.length > 0) {
    const name = text(matches[0]?.name) || text(matches[0]?.alias) || "an existing identity";
    throw new Error(`${email.trim()} is already used by ${name}.`);
  }
  let attempts = 0;
  for (const digits of [0, 2, 3]) {
    for (let index = 0; index < ATTEMPTS_PER_LENGTH; index += 1) {
      attempts += 1;
      const user = requestedUser(givenName, familyName, email, digits, random);
      const accounts = await list(
        client,
        filtered(
          "/accounts/v1",
          `sourceId eq ${quoted(sourceId)} and nativeIdentity eq ${quoted(user.id)}`,
        ),
      );
      const aliases = await list(
        client,
        filtered("/identities/v1", `alias eq ${quoted(user.id)}`),
      );
      if (accounts.length === 0 && aliases.length === 0) {
        return { user, attempts };
      }
    }
  }
  throw new Error(`Could not find an unused sign-in id after ${attempts} attempts. Try again.`);
}

function schemaKey(schema: AccountSchema, ...candidates: string[]): string | null {
  const names = new Map(schema.names.map((name) => [name.toLowerCase(), name]));
  for (const candidate of candidates) {
    const found = names.get(candidate.toLowerCase());
    if (found) {
      return found;
    }
  }
  return null;
}

// The account name is the value of the source's identity attribute. When that attribute is the
// email, the account can only be named with the email.
export function schemaNamesAccountsByEmail(schema: AccountSchema): boolean {
  const key = schemaKey(schema, schema.identityAttribute, "e-mail");
  return key === null || ["e-mail", "email", "mail"].includes(key.toLowerCase());
}

export function accountAttributes(
  user: TestUser,
  location: string,
  refs: TenantRefs,
): Record<string, string> {
  if (!refs.schema) {
    throw new Error(`SailPoint did not return an account schema for ${TESTDRIVE_SOURCE_NAME}.`);
  }
  const attributes: Record<string, string> = { sourceId: refs.sourceId };
  const assign = (key: string | null, value: string) => {
    if (key && value) {
      attributes[key] = value;
    }
  };
  // The identity attribute is the account name, and the sign-in username comes from it. The email
  // stays in the e-mail attribute below.
  assign(schemaKey(refs.schema, refs.schema.identityAttribute, "e-mail"), accountLookupName(user, refs));
  assign(schemaKey(refs.schema, refs.schema.displayAttribute), user.email);
  assign(schemaKey(refs.schema, "givenName", "firstName", "firstname"), user.givenName);
  assign(schemaKey(refs.schema, "familyName", "lastName", "lastname"), user.familyName);
  assign(schemaKey(refs.schema, "e-mail", "email", "mail"), user.email);
  assign(schemaKey(refs.schema, "type"), TESTDRIVE_TYPE);
  assign(schemaKey(refs.schema, "status"), TESTDRIVE_STATUS);
  assign(schemaKey(refs.schema, "location"), location);
  return attributes;
}

export function accountLookupName(user: TestUser, refs: TenantRefs): string {
  return refs.accountNameIsEmail ? user.email : user.id;
}

export async function createRequestedAccount(
  client: Client,
  user: TestUser,
  location: string,
  refs: TenantRefs,
): Promise<CreateResult> {
  const response = record(
    await client.request("POST", "/accounts/v1", {
      attributes: accountAttributes(user, location, refs),
    }),
  );
  return { user, attempts: 1, taskId: text(response.id) || null, refs, emailRedirect: null };
}

export async function findAsanaDriveAccounts(client: Client): Promise<
  Array<{ taskGid: string; user: TestUser; refs: TenantRefs; accountCreatedAt: string | null }>
> {
  const refs = await resolveRefs(client);
  const accounts = await list(client, filtered("/accounts/v1", `sourceId eq ${quoted(refs.sourceId)}`));
  const found: Array<{
    taskGid: string;
    user: TestUser;
    refs: TenantRefs;
    accountCreatedAt: string | null;
  }> = [];
  for (const account of accounts) {
    const attributes = record(account.attributes);
    const taskGid = asanaTaskGidFromLocation(text(attributes.location));
    const id = text(account.nativeIdentity) || text(attributes["e-mail"]) || text(attributes.id);
    if (!id) {
      continue;
    }
    const createdAt = accountCreatedDate(account.created) ?? accountCreatedDate(account.createdAt);
    found.push({
      taskGid: taskGid || "",
      refs,
      accountCreatedAt: createdAt,
      user: {
        id,
        name: `${text(attributes.givenName)} ${text(attributes.familyName)}`.trim() || id,
        givenName: text(attributes.givenName),
        familyName: text(attributes.familyName),
        email: text(attributes["e-mail"]),
      },
    });
  }
  return found;
}

export async function findAccountByLocation(
  client: Client,
  sourceId: string,
  location: string,
): Promise<JsonRecord | null> {
  const accounts = await list(
    client,
    filtered("/accounts/v1", `sourceId eq ${quoted(sourceId)}`),
  );
  return (
    accounts.find((account) => text(record(account.attributes).location) === location) ?? null
  );
}

export async function openLeadSeAccount(
  client: Client,
  input: { leadEmail: string; location: string },
  random: () => number = Math.random,
): Promise<{ created: boolean; result: CreateResult }> {
  const refs = await resolveRefs(client);
  const existing = await findAccountByLocation(client, refs.sourceId, input.location);
  if (existing) {
    const attributes = record(existing.attributes);
    const id = text(existing.nativeIdentity) || text(attributes["e-mail"]) || text(attributes.id);
    const givenName = text(attributes.givenName);
    const familyName = text(attributes.familyName);
    return {
      created: false,
      result: {
        user: {
          id,
          name: `${givenName} ${familyName}`.trim() || id,
          givenName,
          familyName,
          email: text(attributes["e-mail"]) || leadSePlusAddress(input.leadEmail, id),
        },
        attempts: 0,
        taskId: null,
        refs,
        emailRedirect: null,
      },
    };
  }
  const { user, attempts } = await pickUniqueLeadSeCustomer(
    client,
    refs.sourceId,
    input.leadEmail,
    random,
  );
  const result = await createRequestedAccount(client, user, input.location, refs);
  return { created: true, result: { ...result, attempts } };
}

export async function openRequestedAccount(
  client: Client,
  input: { givenName: string; familyName: string; email: string; location: string },
  random: () => number = Math.random,
): Promise<{ created: boolean; result: CreateResult }> {
  const refs = await resolveRefs(client);
  const existing = await findAccountByLocation(client, refs.sourceId, input.location);
  if (existing) {
    const attributes = record(existing.attributes);
    const id = text(existing.nativeIdentity) || text(attributes["e-mail"]) || text(attributes.id);
    return {
      created: false,
      result: {
        user: {
          id,
          name: `${capitalize(input.givenName.trim().toLowerCase())} ${capitalize(input.familyName.trim().toLowerCase())}`,
          givenName: text(attributes.givenName) || capitalize(input.givenName),
          familyName: text(attributes.familyName) || capitalize(input.familyName),
          email: text(attributes["e-mail"]) || input.email,
        },
        attempts: 0,
        taskId: null,
        refs,
        emailRedirect: null,
      },
    };
  }
  const { user, attempts } = await pickUniqueRequestedUser(
    client,
    refs.sourceId,
    input.givenName,
    input.familyName,
    input.email,
    random,
  );
  const result = await createRequestedAccount(client, user, input.location, refs);
  return { created: true, result: { ...result, attempts } };
}

export async function createTestAccount(
  client: Client,
  random: () => number = Math.random,
  redirectEmail = "",
): Promise<CreateResult> {
  const emailRedirect = redirectEmail.trim()
    ? await setTenantEmailRedirect(client, redirectEmail)
    : null;
  const refs = await resolveRefs(client);
  const { user, attempts } = await pickUniqueUser(client, refs.sourceId, random);
  const response = record(
    await client.request("POST", "/accounts/v1", {
      attributes: accountAttributes(user, CAMPAIGN_LOCATION, refs),
    }),
  );
  return { user, attempts, taskId: text(response.id) || null, refs, emailRedirect };
}

const PROFILE_PROCESS_ATTEMPT = 5;

export const SOURCE_READ_ONLY_LEVEL_NAME = "Source Read Only Admin";

// The Source Read Only Admin User Level is created in the tenant, and its id is the capability
// value the UI writes to the auth-user. The id differs per tenant, so it is looked up by name.
async function sourceReadOnlyLevelId(client: Client): Promise<string> {
  const levels = await client.request("GET", "/v2026/authorization/custom-user-levels", undefined, "application/json", {
    "X-SailPoint-Experimental": "true",
  });
  const match = (Array.isArray(levels) ? levels : [])
    .map((level) => record(level))
    .find((level) => text(level.name) === SOURCE_READ_ONLY_LEVEL_NAME && text(level.status) === "ACTIVE");
  const id = text(match?.id);
  if (!id) {
    throw new Error(
      `The "${SOURCE_READ_ONLY_LEVEL_NAME}" User Level is missing or not active in this tenant. Create and publish it, then try again.`,
    );
  }
  return id;
}

// Option B: make sure the identity's auth-user has the read-only capability and the Source Read Only
// Admin level id. Returns false while the auth-user does not exist yet, so activation waits.
async function ensureReadonlyCapability(client: Client, identityId: string): Promise<boolean> {
  const path = `/auth-users/v1/${encodeURIComponent(identityId)}`;
  const authUser = await client.request("GET", path).then(
    (value) => record(value),
    (error: unknown) => {
      if (error instanceof SailPointApiError && error.status === 404) {
        return null;
      }
      throw error;
    },
  );
  if (!authUser) {
    return false;
  }
  const current = Array.isArray(authUser.capabilities)
    ? authUser.capabilities.map((value) => text(value)).filter(Boolean)
    : [];
  const levelId = await sourceReadOnlyLevelId(client);
  const wanted = [SAF_READONLY_CAPABILITY, levelId];
  const missing = wanted.filter((capability) => !current.includes(capability));
  if (missing.length === 0) {
    return true;
  }
  await patch(client, path, [{ op: "replace", path: "/capabilities", value: [...current, ...missing] }]);
  return true;
}

export async function activateTestAccount(
  client: Client,
  input: ActivationInput,
): Promise<ActivationResult> {
  const sourceId = requireSafeId("Source id", input.sourceId);
  const profileId = requireSafeId("Identity profile id", input.profileId);
  const activeStateId = requireSafeId("Lifecycle state id", input.activeStateId);
  const suppliedIdentityNowSourceId = input.identityNowSourceId?.trim()
    ? requireSafeId("IdentityNow source id", input.identityNowSourceId.trim())
    : "";
  const pending = (
    phase: ActivationResult["phase"],
    detail: string,
    processed = input.processed,
  ): ActivationResult => ({
    done: false,
    phase,
    detail,
    identityId: null,
    alias: null,
    processed,
    lifecycleState: null,
    accountEnabled: null,
    roleAssigned: false,
    inviteSent: input.inviteSent === true,
    inviteError: input.inviteError ?? null,
  });

  const accountKey = input.accountName?.trim() || input.userId;
  const sourceLabel = input.sourceName?.trim() || TESTDRIVE_SOURCE_NAME;
  const accounts = await list(
    client,
    filtered(
      "/accounts/v1",
      `sourceId eq ${quoted(sourceId)} and nativeIdentity eq ${quoted(accountKey)}`,
    ),
  );
  const account = accounts.find((candidate) => accountIsUser(candidate, accountKey));
  if (!account) {
    await assertCreateTask(client, input.taskId);
    return pending("account-pending", `Waiting for ${sourceLabel} to show ${accountKey}.`);
  }

  const identityId = text(account.identityId);
  if (!identityId) {
    let processed = input.processed;
    if (!processed && input.attempt >= PROFILE_PROCESS_ATTEMPT) {
      await client.request(
        "POST",
        `/identity-profiles/v1/${encodeURIComponent(profileId)}/process-identities`,
      );
      processed = true;
    }
    return pending(
      "identity-pending",
      processed
        ? "Identity profile processing started. Waiting for the identity."
        : "Account created. Waiting for the identity.",
      processed,
    );
  }

  let processed = input.processed;
  if (!processed) {
    await client.request("POST", "/identities/v1/process", { identityIds: [identityId] });
    processed = true;
  }

  const identity = record(
    await client.request("GET", `/identities/v1/${encodeURIComponent(identityId)}`),
  );
  const alias = text(identity.alias) || text(identity.name) || null;
  let lifecycleState = text(record(identity.lifecycleState).stateName) || null;
  if (lifecycleState !== ACTIVE_STATE) {
    await client.request(
      "POST",
      `/identities/v1/${encodeURIComponent(identityId)}/set-lifecycle-state`,
      { lifecycleStateId: activeStateId },
    );
    lifecycleState = ACTIVE_STATE;
  }

  const identityNowSourceId =
    suppliedIdentityNowSourceId || (await findIdentityNowSourceId(client, identityId));
  const identityNowAccounts = identityNowSourceId
    ? await list(
        client,
        filtered(
          "/accounts/v1",
          `identityId eq ${quoted(identityId)} and sourceId eq ${quoted(identityNowSourceId)}`,
        ),
      )
    : [];
  let accountEnabled: boolean | null = identityNowAccounts.length
    ? identityNowAccounts[0].disabled !== true
    : null;
  if (accountEnabled === false) {
    try {
      await client.request(
        "POST",
        `/identities-accounts/v1/${encodeURIComponent(identityId)}/enable`,
      );
      accountEnabled = true;
    } catch (error) {
      if (!(error instanceof SailPointApiError) || error.status !== 400) {
        throw error;
      }
    }
  }

  // Passwords are never set here. The back desk issues a one-time reset code instead.
  let accessGranted: boolean;
  if (ACCESS_GRANT_MODE === "role") {
    const assignments = await client
      .request("GET", `/identities/v1/${encodeURIComponent(identityId)}/role-assignments`)
      .catch(() => []);
    accessGranted = (Array.isArray(assignments) ? assignments : []).some(
      (assignment) => text(record(record(assignment).role).name) === ROLE_NAME,
    );
  } else {
    accessGranted = await ensureReadonlyCapability(client, identityId);
  }

  const ready =
    accessGranted && accountEnabled === true && lifecycleState === ACTIVE_STATE;
  let inviteSent = input.inviteSent === true;
  let inviteError = input.inviteError ?? null;
  const redirectEmail = input.redirectEmail?.trim() ?? "";
  const wantsInvite = Boolean(redirectEmail || input.sendInvite);
  if (ready && wantsInvite && !inviteSent && !inviteError) {
    try {
      await client.request("POST", "/beta/identities/invite", {
        ids: [identityId],
        uninvited: false,
      });
      inviteSent = true;
    } catch (error) {
      if (!(error instanceof SailPointApiError)) {
        throw error;
      }
      inviteError = `SailPoint did not send the invitation (${error.status}).`;
    }
  }

  const accessLabel = ACCESS_GRANT_MODE === "role" ? `the ${ROLE_NAME} role` : "read-only access";
  const done =
    ready && (!wantsInvite || inviteSent || Boolean(inviteError));
  const invitationInbox = redirectEmail || input.inviteEmail?.trim() || "the requester";
  const invitation = `Invitation sent to ${invitationInbox}. The link expires in 7 days.`;
  const detail = done
    ? inviteSent
      ? invitation
      : inviteError
        ? `The identity is active and has ${accessLabel}. ${inviteError}`
        : `The identity is active and has ${accessLabel}. Sign in as ${alias ?? input.userId}.`
    : accessGranted
      ? "Access granted. Waiting for the IdentityNow account."
      : ACCESS_GRANT_MODE === "role"
        ? `Waiting for the ${ROLE_NAME} role to assign.`
        : "Waiting for the identity's read-only capability to appear.";
  return {
    done,
    phase: done ? "complete" : "activating",
    detail,
    identityId,
    alias,
    processed,
    lifecycleState,
    accountEnabled,
    // Field name kept for the activation panel; it now reports the access grant in either mode.
    roleAssigned: accessGranted,
    inviteSent,
    inviteError,
  };
}
