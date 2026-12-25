import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  activateTestAccount,
  asanaAccountLocation,
  asanaTaskGidFromLocation,
  createTestAccount,
  findTestAccountByName,
  generateFunTestUser,
  generateTestUser,
  NAME_LISTS,
  leadSePlusAddress,
  pickUniqueLeadSeCustomer,
  pickUniqueRequestedUser,
  pickUniqueUser,
  removeTestDriveAccount,
  roleMembership,
  rolePatch,
  schemaNamesAccountsByEmail,
  setupTenant,
} from "@/lib/readonly-account/tenant";
import { createSailPointClient, type SailPointSetupConfig } from "@/lib/saf-poc/sailpoint";

function config(overrides: Partial<SailPointSetupConfig> = {}): SailPointSetupConfig {
  return {
    tenant: "beta-25503",
    apiBase: "https://beta-25503.api.identitynow-demo.com",
    clientId: "client-id",
    clientSecret: "client-secret",
    ownerId: "",
    ownerName: "",
    triggerName: "CAEP Risk Level Change Events",
    notifyEmail: "admin@example.com",
    ...overrides,
  };
}

type Call = { method: string; path: string; body: unknown };
type Route = (call: Call) => unknown;

function fakeTenant(routes: Record<string, Route>, clientConfig = config()) {
  const calls: Call[] = [];
  const fetchImpl: typeof fetch = async (url, init) => {
    const parsed = new URL(String(url));
    if (parsed.pathname === "/oauth/token") {
      calls.push({ method: "POST", path: "/oauth/token", body: String(init?.body ?? "") });
      return Response.json({ access_token: "header.e30.signature" });
    }
    const method = init?.method ?? "GET";
    const filters = parsed.searchParams.get("filters");
    const path = `${parsed.pathname}${filters ? `?filters=${filters}` : ""}`;
    const call = { method, path, body: init?.body ? JSON.parse(String(init.body)) : undefined };
    calls.push(call);
    const route = routes[`${method} ${path}`] ?? routes[`${method} ${parsed.pathname}`];
    if (!route) {
      return new Response(`unexpected ${method} ${path}`, { status: 500 });
    }
    const body = route(call);
    if (body && typeof body === "object" && "__httpStatus" in body) {
      const status = Number((body as { __httpStatus: number }).__httpStatus);
      return new Response(JSON.stringify(body), { status });
    }
    return body === null ? new Response(null, { status: 204 }) : Response.json(body);
  };
  return { client: createSailPointClient(clientConfig, fetchImpl), calls };
}

const SOURCE_READ_ONLY_LEVEL_ID = "a3819e2b-6003-41c4-8161-56c04c08d73a";
const LEVEL_ROUTE = {
  "GET /v2026/authorization/custom-user-levels": () => [
    { id: SOURCE_READ_ONLY_LEVEL_ID, name: "Source Read Only Admin", status: "ACTIVE" },
  ],
};

const SOURCE = {
  id: "src-td",
  name: "TestDriveUsers",
  owner: { id: "owner-1", name: "Admin", type: "IDENTITY" },
};
const TESTDRIVE_SCHEMA = {
  name: "account",
  identityAttribute: "e-mail",
  displayAttribute: "e-mail",
  attributes: ["givenName", "familyName", "e-mail", "type", "status"].map((name) => ({ name })),
};
const BASE_ROUTES: Record<string, Route> = {
  "GET /v2025/password-org-config": () => ({ digitTokenEnabled: true, digitTokenLength: 6, digitTokenDurationMinutes: 4320 }),
  'GET /sources/v1?filters=name eq "TestDriveUsers"': () => [SOURCE],
  'GET /sources/v1?filters=name eq "IdentityNow"': () => [{ id: "src-idn", name: "IdentityNow" }],
  "GET /identity-profiles/v1": () => [
    { id: "profile-1", name: "Test Drive", authoritativeSource: { id: "src-td" } },
  ],
  "GET /sources/v1/src-td/schemas": () => [TESTDRIVE_SCHEMA],
  'GET /entitlements/v1?filters=name eq "SAF Admin"': () => [
    { id: "ent-other", name: "SAF Admin", source: { name: "Other" } },
    { id: "ent-saf", name: "SAF Admin", source: { id: "src-idn", name: "IdentityNow" } },
  ],
};

describe("read-only test account generation", () => {
  it("ignores a different identity returned for a plus-address search", async () => {
    const email = "mo.malaka+rosak@sailpoint.com";
    const { client } = fakeTenant({
      [`GET /identities/v1?filters=email eq "${email}"`]: () => [
        { name: "Mo Malaka", email: "mo.malaka@sailpoint.com" },
      ],
      'GET /accounts/v1?filters=sourceId eq "src-admins" and nativeIdentity eq "rosa.kim"': () => [],
      'GET /identities/v1?filters=alias eq "rosa.kim"': () => [],
    });
    const { user } = await pickUniqueRequestedUser(
      client as never,
      "src-admins",
      "Rosa",
      "Kim",
      email,
      () => 0,
    );
    assert.equal(user.id, "rosa.kim");
    assert.equal(user.email, email);
  });

  it("keeps a random customer when a plus search returns the Lead SE", async () => {
    const lead = "matt.brands@sailpoint.com";
    const { client } = fakeTenant({
      "GET /accounts/v1": () => [],
      "GET /identities/v1": () => [{ name: "Matt Brands", email: lead, alias: "matt.brands" }],
    });
    const { user, attempts } = await pickUniqueLeadSeCustomer(client as never, "src-admins", lead, () => 0);
    assert.equal(attempts, 1);
    assert.equal(user.id, "maya.chen");
    assert.equal(user.email, "matt.brands+maya.chen@sailpoint.com");
    assert.equal(user.name, "Maya Chen");
  });

  it("picks another name when the sign-in id or plus-address is already used", async () => {
    const lead = "matt.brands+existing@sailpoint.com";
    assert.equal(leadSePlusAddress(lead, "maya.chen"), "matt.brands+maya.chen@sailpoint.com");
    const { client } = fakeTenant({
      "GET /accounts/v1": () => [],
      "GET /identities/v1": (call) =>
        call.path.includes("matt.brands+maya.chen@sailpoint.com")
          ? [{ name: "Maya Chen", alias: "other.person", email: "matt.brands+maya.chen@sailpoint.com" }]
          : [],
    });
    const { user, attempts } = await pickUniqueLeadSeCustomer(client as never, "src-admins", lead, () => 0);
    assert.equal(user.id, "maya.chen22");
    assert.equal(user.email, "matt.brands+maya.chen22@sailpoint.com");
    assert.equal(attempts, 11);
  });

  it("gives one Lead SE a different customer on the next request", async () => {
    const used = new Set<string>();
    const { client } = fakeTenant({
      "GET /accounts/v1": (call) => {
        const id = call.path.match(/nativeIdentity eq "([^"]+)"/)?.[1] ?? "";
        return used.has(id) ? [{ id }] : [];
      },
      "GET /identities/v1": () => [],
    });
    const first = await pickUniqueLeadSeCustomer(
      client as never,
      "src-admins",
      "matt.brands@sailpoint.com",
      () => 0,
    );
    used.add(first.user.id);
    const second = await pickUniqueLeadSeCustomer(
      client as never,
      "src-admins",
      "matt.brands@sailpoint.com",
      () => 0,
    );
    assert.equal(first.user.id, "maya.chen");
    assert.equal(second.user.id, "maya.chen22");
    assert.notEqual(first.user.email, second.user.email);
  });

  it("uses short names, unambiguous digits, and the test mail domain", () => {
    const user = generateTestUser(2);
    const plain = generateTestUser(0, () => 0);
    assert.equal(plain.id, "maya.chen");
    assert.match(user.id, /^[a-z]+\.[a-z]+[2-9]{2}$/);
    assert.equal(user.email, `${user.id}@testmail.identitysoon.com`);
    assert.equal(user.name, `${user.givenName} ${user.familyName}`);
    for (const name of [...NAME_LISTS.first, ...NAME_LISTS.last]) {
      assert.doesNotMatch(name, /(.)\1/, name);
    }
    assert.doesNotMatch(NAME_LISTS.digits, /[01]/);
  });

  it("regenerates when the id or email is already used", async () => {
    let accountChecks = 0;
    const { client } = fakeTenant({
      "GET /accounts/v1": () => {
        accountChecks += 1;
        return accountChecks === 1 ? [{ id: "taken" }] : [];
      },
      "GET /identities/v1": () => [],
    });
    const result = await pickUniqueUser(client, "src-admins");
    assert.equal(result.attempts, 2);
  });

  it("gives up after ten taken names with a clear error", async () => {
    const { client } = fakeTenant({
      "GET /accounts/v1": () => [],
      "GET /identities/v1": (call) => {
        const alias = call.path.match(/alias eq "([^"]+)"/)?.[1];
        return alias ? [{ id: "someone", alias }] : [{ id: "someone" }];
      },
    });
    await assert.rejects(() => pickUniqueUser(client, "src-admins"), /after 10 attempts/);
  });

  it("generates adjective.animal names with a four-digit suffix", () => {
    const user = generateFunTestUser(() => 0);
    assert.equal(user.id, "happy.panda2222");
    assert.equal(user.name, "Happy Panda");
    assert.equal(user.email, "happy.panda2222@testmail.identitysoon.com");
    for (let seed = 0; seed < 50; seed += 1) {
      let calls = 0;
      const random = () => {
        calls += 1;
        return ((seed + calls) * 7919) % 1000 / 1000;
      };
      const generated = generateFunTestUser(random);
      assert.match(generated.id, /^[a-z]+\.[a-z]+[2-9]{4}$/);
      assert.doesNotMatch(generated.id, /[01]/);
    }
  });
});

describe("read-only tenant setup", () => {
  it("creates the active state and skips the role in capability mode", async () => {
    const { client, calls } = fakeTenant({
      ...BASE_ROUTES,
      "GET /identity-profiles/v1/profile-1/lifecycle-states": () => [],
      "POST /identity-profiles/v1/profile-1/lifecycle-states": () => ({ id: "state-active" }),
    });
    const result = await setupTenant(client);
    assert.equal(result.ok, true);
    assert.deepEqual(
      result.steps.map((step) => step.status),
      ["found", "found", "created", "ok", "ok"],
    );
    assert.equal(
      calls.some((call) => call.path.startsWith("/roles/") || call.path.startsWith("/entitlements/")),
      false,
    );
    assert.equal(
      calls.some((call) => call.method === "POST" && call.path === "/roles/v1"),
      false,
    );
  });

  it("reports a missing source instead of throwing", async () => {
    const { client } = fakeTenant({
      'GET /sources/v1?filters=name eq "TestDriveUsers"': () => [],
    });
    const result = await setupTenant(client);
    assert.equal(result.ok, false);
    assert.match(result.error ?? "", /TestDriveUsers/);
  });

  it("turns digit-token reset on when it is off, then reads it back", async () => {
    let enabled = false;
    const { client, calls } = fakeTenant({
      ...BASE_ROUTES,
      "GET /identity-profiles/v1/profile-1/lifecycle-states": () => [
        { id: "state-active", technicalName: "active", enabled: true },
      ],
      "GET /v2025/password-org-config": () => ({ digitTokenEnabled: enabled, digitTokenLength: 6, digitTokenDurationMinutes: 4320 }),
      "PUT /v2025/password-org-config": () => {
        enabled = true;
        return { digitTokenEnabled: true };
      },
    });
    const result = await setupTenant(client);
    assert.equal(result.ok, true);
    const step = result.steps.find((item) => item.label === "Digit-token reset");
    assert.equal(step?.status, "updated");
    const put = calls.find((call) => call.method === "PUT" && call.path === "/v2025/password-org-config");
    assert.deepEqual(put?.body, { digitTokenEnabled: true, digitTokenDurationMinutes: 4320, digitTokenLength: 6 });
  });

  it("updates a tenant that is on but still at the 5-minute default", async () => {
    let minutes = 5;
    const { client, calls } = fakeTenant({
      ...BASE_ROUTES,
      "GET /identity-profiles/v1/profile-1/lifecycle-states": () => [
        { id: "state-active", technicalName: "active", enabled: true },
      ],
      "GET /v2025/password-org-config": () => ({ digitTokenEnabled: true, digitTokenLength: 6, digitTokenDurationMinutes: minutes }),
      "PUT /v2025/password-org-config": () => {
        minutes = 4320;
        return { digitTokenEnabled: true };
      },
    });
    const result = await setupTenant(client);
    assert.equal(result.ok, true);
    const step = result.steps.find((item) => item.label === "Digit-token reset");
    assert.equal(step?.status, "updated");
    assert.match(step?.detail ?? "", /Was 6-digit codes, valid 5 min\. Now 6-digit codes, valid 4320 min\./);
    assert.ok(calls.some((call) => call.method === "PUT" && call.path === "/v2025/password-org-config"));
  });

  it("does not write the digit-token setting when it is already on", async () => {
    const { client, calls } = fakeTenant({
      ...BASE_ROUTES,
      "GET /identity-profiles/v1/profile-1/lifecycle-states": () => [
        { id: "state-active", technicalName: "active", enabled: true },
      ],
    });
    const result = await setupTenant(client);
    assert.equal(result.ok, true);
    assert.equal(calls.some((call) => call.method === "PUT" && call.path === "/v2025/password-org-config"), false);
  });

  it("stops setup when SailPoint does not keep digit-token reset on", async () => {
    const { client } = fakeTenant({
      ...BASE_ROUTES,
      "GET /identity-profiles/v1/profile-1/lifecycle-states": () => [
        { id: "state-active", technicalName: "active", enabled: true },
      ],
      "GET /v2025/password-org-config": () => ({ digitTokenEnabled: false }),
      "PUT /v2025/password-org-config": () => ({ digitTokenEnabled: false }),
    });
    const result = await setupTenant(client);
    assert.equal(result.ok, false);
    assert.match(result.error ?? "", /did not keep digit-token reset on/);
  });
});

describe("read-only account creation", () => {
  it("finds the IdentityNow source by name and never reads the SAF Admin entitlement", async () => {
    const { client, calls } = fakeTenant({
      ...BASE_ROUTES,
      "GET /identity-profiles/v1/profile-1/lifecycle-states": () => [
        { id: "state-active", technicalName: "active", enabled: true },
      ],
      "GET /accounts/v1": () => [],
      "GET /identities/v1": () => [],
      "POST /accounts/v1": () => ({ id: "task-create" }),
    });
    const result = await createTestAccount(client, () => 0);
    const created = calls.find((call) => call.method === "POST" && call.path === "/accounts/v1");
    const attributes = (created?.body as { attributes?: Record<string, string> }).attributes;
    assert.equal(attributes?.["e-mail"], "happy.panda2222@testmail.identitysoon.com");
    assert.equal(attributes?.type, "TestDrive");
    assert.equal(attributes?.status, "active");
    assert.equal(attributes?.sourceId, "src-td");
    assert.equal(result.user.name, "Happy Panda");
    // IdentityNow is not listed as a source; its id comes from the identity during activation.
    assert.equal(result.refs.identityNowSourceId, "");
    assert.equal(result.emailRedirect, null);
    assert.equal(
      calls.some((call) => call.path.startsWith("/entitlements/")),
      false,
    );
    assert.equal(
      calls.some((call) => call.path.startsWith("/roles/")),
      false,
    );
    assert.equal(
      calls.some((call) => call.path.includes("email-test-mode")),
      false,
    );
  });

  it("redirects tenant emails before creating the account", async () => {
    const { client, calls } = fakeTenant({
      ...BASE_ROUTES,
      "GET /identity-profiles/v1/profile-1/lifecycle-states": () => [
        { id: "state-active", technicalName: "active", enabled: true },
      ],
      'GET /roles/v1?filters=name eq "ReadOnly-Admins"': () => [
        { id: "role-1", name: "ReadOnly-Admins", enabled: true },
      ],
      "PUT /beta/notification-preferences/email-test-mode": () => ({
        emailTestMode: true,
        emailTestAddress: "se@example.com",
      }),
      "GET /accounts/v1": () => [],
      "GET /identities/v1": () => [],
      "POST /accounts/v1": () => ({ id: "task-create" }),
    });
    const result = await createTestAccount(client, () => 0, "  se@example.com  ");
    assert.equal(result.emailRedirect, "se@example.com");
    const redirect = calls.find((call) => call.path.includes("email-test-mode"));
    const create = calls.find((call) => call.method === "POST" && call.path === "/accounts/v1");
    assert.deepEqual(redirect?.body, {
      emailTestMode: true,
      emailTestAddress: "se@example.com",
    });
    assert.ok(redirect && create);
    assert.ok(calls.indexOf(redirect) < calls.indexOf(create));
  });
});

describe("read-only account activation", () => {
  const input = {
    userId: "maya.chen42",
    sourceId: "src-admins",
    profileId: "profile-1",
    activeStateId: "state-active",
    identityNowSourceId: "src-idn",
    attempt: 0,
    processed: false,
  };

  it("finds the TestDriveUsers account by its email", async () => {
    const email = "nina.nguyen@testmail.identitysoon.com";
    const { client, calls } = fakeTenant({
      [`GET /accounts/v1?filters=sourceId eq "src-td" and nativeIdentity eq "${email}"`]: () => [
        {
          id: "acct-1",
          nativeIdentity: email,
          identityId: null,
          attributes: { "e-mail": email },
        },
      ],
    });
    const result = await activateTestAccount(client, {
      ...input,
      userId: "nina.nguyen",
      sourceId: "src-td",
      sourceName: "TestDriveUsers",
      accountName: email,
    });
    assert.equal(result.phase, "identity-pending");
    assert.match(result.detail, /Waiting for the identity/);
    assert.equal(
      calls.some((call) => call.path.includes(`nativeIdentity eq "${email}"`)),
      true,
    );
  });

  it("does not treat an existing ISC Admins account as the new user", async () => {
    const { client, calls } = fakeTenant({
      "GET /accounts/v1": () => [
        { id: "acct-existing", nativeIdentity: "mo.malaka", identityId: "ident-existing" },
      ],
    });
    const result = await activateTestAccount(client, input);
    assert.equal(result.done, false);
    assert.equal(result.phase, "account-pending");
    assert.equal(calls.some((call) => call.path.includes("ident-existing")), false);
  });

  it("waits while the account has no identity yet", async () => {
    const { client } = fakeTenant({
      "GET /accounts/v1": () => [{ id: "acct-1", nativeIdentity: "maya.chen42", identityId: null }],
    });
    const result = await activateTestAccount(client, input);
    assert.equal(result.phase, "identity-pending");
    assert.equal(result.done, false);
  });

  it("reads the IdentityNow source id from the identity's own accounts", async () => {
    const { client, calls } = fakeTenant({
      "POST /identities/v1/process": () => ({ id: "task-1" }),
      'GET /accounts/v1?filters=sourceId eq "src-admins" and nativeIdentity eq "maya.chen42"':
        () => [{ id: "acct-1", nativeIdentity: "maya.chen42", identityId: "ident-1" }],
      'GET /v3/accounts?filters=identityId eq "ident-1"': () => [
        { id: "td-1", sourceId: "src-td", sourceName: "TestDriveUsers" },
        { id: "idn-1", sourceId: "src-idn", sourceName: "IdentityNow" },
      ],
      'GET /accounts/v1?filters=identityId eq "ident-1" and sourceId eq "src-idn"': () => [
        { id: "idn-1", disabled: false },
      ],
      "GET /identities/v1/ident-1": () => ({
        id: "ident-1",
        alias: "maya.chen42",
        lifecycleState: { stateName: "active" },
      }),
      ...LEVEL_ROUTE,
      "GET /auth-users/v1/ident-1": () => ({
        id: "ident-1",
        capabilities: ["idn:saf-read-only-admin", SOURCE_READ_ONLY_LEVEL_ID],
      }),
    });
    const result = await activateTestAccount(client, { ...input, identityNowSourceId: "" });
    assert.equal(result.done, true);
    assert.equal(result.accountEnabled, true);
    assert.equal(
      calls.some((call) => call.path.includes('sourceId eq "src-idn"')),
      true,
    );
  });

  it("waits, without failing, when the identity has no IdentityNow account yet", async () => {
    const { client } = fakeTenant({
      "POST /identities/v1/process": () => ({ id: "task-1" }),
      'GET /accounts/v1?filters=sourceId eq "src-admins" and nativeIdentity eq "maya.chen42"':
        () => [{ id: "acct-1", nativeIdentity: "maya.chen42", identityId: "ident-1" }],
      'GET /v3/accounts?filters=identityId eq "ident-1"': () => [
        { id: "td-1", sourceId: "src-td", sourceName: "TestDriveUsers" },
      ],
      "GET /identities/v1/ident-1": () => ({
        id: "ident-1",
        alias: "maya.chen42",
        lifecycleState: { stateName: "active" },
      }),
      ...LEVEL_ROUTE,
      "GET /auth-users/v1/ident-1": () => ({
        id: "ident-1",
        capabilities: ["idn:saf-read-only-admin", SOURCE_READ_ONLY_LEVEL_ID],
      }),
    });
    const result = await activateTestAccount(client, { ...input, identityNowSourceId: "" });
    assert.equal(result.done, false);
    assert.equal(result.accountEnabled, null);
  });

  it("patches the read-only capability once, keeps existing capabilities, then finishes", async () => {
    const { client, calls } = fakeTenant({
      "POST /identities/v1/process": () => ({ id: "task-1" }),
      'GET /accounts/v1?filters=sourceId eq "src-admins" and nativeIdentity eq "maya.chen42"':
        () => [{ id: "acct-1", nativeIdentity: "maya.chen42", identityId: "ident-1" }],
      'GET /accounts/v1?filters=identityId eq "ident-1" and sourceId eq "src-idn"': () => [
        { id: "idn-1", disabled: false },
      ],
      "GET /identities/v1/ident-1": () => ({
        id: "ident-1",
        alias: "maya.chen42",
        lifecycleState: { stateName: "active" },
      }),
      ...LEVEL_ROUTE,
      "GET /auth-users/v1/ident-1": () => ({ id: "ident-1", capabilities: ["HELPDESK"] }),
      "PATCH /auth-users/v1/ident-1": () => ({}),
    });
    const result = await activateTestAccount(client, input);
    assert.equal(result.done, true);
    assert.equal(result.roleAssigned, true);
    const patches = calls.filter((call) => call.method === "PATCH");
    assert.equal(patches.length, 1);
    assert.deepEqual(patches[0].body, [
      { op: "replace", path: "/capabilities", value: ["HELPDESK", "idn:saf-read-only-admin", SOURCE_READ_ONLY_LEVEL_ID] },
    ]);
  });

  it("stops with a clear error when the Source Read Only Admin level is not active in the tenant", async () => {
    const { client, calls } = fakeTenant({
      "POST /identities/v1/process": () => ({ id: "task-1" }),
      'GET /accounts/v1?filters=sourceId eq "src-admins" and nativeIdentity eq "maya.chen42"':
        () => [{ id: "acct-1", nativeIdentity: "maya.chen42", identityId: "ident-1" }],
      'GET /accounts/v1?filters=identityId eq "ident-1" and sourceId eq "src-idn"': () => [
        { id: "idn-1", disabled: false },
      ],
      "GET /identities/v1/ident-1": () => ({
        id: "ident-1",
        alias: "maya.chen42",
        lifecycleState: { stateName: "active" },
      }),
      "GET /v2026/authorization/custom-user-levels": () => [
        { id: "draft-1", name: "Source Read Only Admin", status: "DRAFT" },
      ],
      "GET /auth-users/v1/ident-1": () => ({ id: "ident-1", capabilities: ["HELPDESK"] }),
      "PATCH /auth-users/v1/ident-1": () => ({}),
    });
    await assert.rejects(activateTestAccount(client, input), /Source Read Only Admin" User Level is missing or not active/);
    assert.equal(calls.some((call) => call.method === "PATCH"), false);
  });

  it("skips the capability patch when the identity already has it", async () => {
    const { client, calls } = fakeTenant({
      "POST /identities/v1/process": () => ({ id: "task-1" }),
      'GET /accounts/v1?filters=sourceId eq "src-admins" and nativeIdentity eq "maya.chen42"':
        () => [{ id: "acct-1", nativeIdentity: "maya.chen42", identityId: "ident-1" }],
      'GET /accounts/v1?filters=identityId eq "ident-1" and sourceId eq "src-idn"': () => [
        { id: "idn-1", disabled: false },
      ],
      "GET /identities/v1/ident-1": () => ({
        id: "ident-1",
        alias: "maya.chen42",
        lifecycleState: { stateName: "active" },
      }),
      ...LEVEL_ROUTE,
      "GET /auth-users/v1/ident-1": () => ({
        id: "ident-1",
        capabilities: ["idn:saf-read-only-admin", SOURCE_READ_ONLY_LEVEL_ID],
      }),
    });
    const result = await activateTestAccount(client, input);
    assert.equal(result.done, true);
    assert.equal(calls.some((call) => call.method === "PATCH"), false);
  });

  it("waits, without patching, while the auth-user does not exist yet", async () => {
    const { client, calls } = fakeTenant({
      "POST /identities/v1/process": () => ({ id: "task-1" }),
      'GET /accounts/v1?filters=sourceId eq "src-admins" and nativeIdentity eq "maya.chen42"':
        () => [{ id: "acct-1", nativeIdentity: "maya.chen42", identityId: "ident-1" }],
      'GET /accounts/v1?filters=identityId eq "ident-1" and sourceId eq "src-idn"': () => [
        { id: "idn-1", disabled: false },
      ],
      "GET /identities/v1/ident-1": () => ({
        id: "ident-1",
        alias: "maya.chen42",
        lifecycleState: { stateName: "active" },
      }),
      ...LEVEL_ROUTE,
      "GET /auth-users/v1/ident-1": () => ({ __httpStatus: 404, message: "not found" }),
    });
    const result = await activateTestAccount(client, input);
    assert.equal(result.done, false);
    assert.equal(result.roleAssigned, false);
    assert.equal(calls.some((call) => call.method === "PATCH"), false);
    assert.match(result.detail, /capability/);
  });

  it("processes, activates, and enables the identity until the read-only access is granted", async () => {
    const { client, calls } = fakeTenant({
      'GET /accounts/v1?filters=sourceId eq "src-admins" and nativeIdentity eq "maya.chen42"':
        () => [{ id: "acct-1", nativeIdentity: "maya.chen42", identityId: "ident-1" }],
      'GET /accounts/v1?filters=identityId eq "ident-1" and sourceId eq "src-idn"': () => [
        { id: "idn-1", disabled: true },
      ],
      "POST /identities/v1/process": () => ({ id: "task-1" }),
      "GET /identities/v1/ident-1": () => ({
        id: "ident-1",
        alias: "maya.chen42",
        lifecycleState: { stateName: "inactive" },
      }),
      "POST /identities/v1/ident-1/set-lifecycle-state": () => ({}),
      "POST /identities-accounts/v1/ident-1/enable": () => ({ id: "task-2" }),
      ...LEVEL_ROUTE,
      "GET /auth-users/v1/ident-1": () => ({ id: "ident-1", capabilities: [] }),
      "PATCH /auth-users/v1/ident-1": () => ({}),
    });
    const result = await activateTestAccount(client, input);
    assert.equal(result.done, true);
    assert.equal(result.lifecycleState, "active");
    assert.equal(result.accountEnabled, true);
    const process = calls.find((call) => call.path === "/identities/v1/process");
    assert.deepEqual(process?.body, { identityIds: ["ident-1"] });
    const lifecycle = calls.find((call) => call.path.endsWith("/set-lifecycle-state"));
    assert.deepEqual(lifecycle?.body, { lifecycleStateId: "state-active" });
    assert.equal(calls.some((call) => call.path === "/beta/identities/invite"), false);
  });

  it("invites the identity when tenant email is redirected", async () => {
    const { client, calls } = fakeTenant({
      'GET /accounts/v1?filters=sourceId eq "src-admins" and nativeIdentity eq "maya.chen42"':
        () => [{ id: "acct-1", nativeIdentity: "maya.chen42", identityId: "ident-1" }],
      'GET /accounts/v1?filters=identityId eq "ident-1" and sourceId eq "src-idn"': () => [
        { id: "idn-1", disabled: false },
      ],
      "POST /identities/v1/process": () => ({ id: "task-1" }),
      "GET /identities/v1/ident-1": () => ({
        id: "ident-1",
        alias: "Maya Chen",
        lifecycleState: { stateName: "active" },
      }),
      ...LEVEL_ROUTE,
      "GET /auth-users/v1/ident-1": () => ({ id: "ident-1", capabilities: [] }),
      "PATCH /auth-users/v1/ident-1": () => ({}),
      "POST /beta/identities/invite": () => ({ id: "invite-task" }),
    });
    const result = await activateTestAccount(client, {
      ...input,
      redirectEmail: "se@example.com",
    });
    assert.equal(result.done, true);
    assert.equal(result.inviteSent, true);
    const invite = calls.find((call) => call.path === "/beta/identities/invite");
    assert.deepEqual(invite?.body, { ids: ["ident-1"], uninvited: false });
    assert.match(result.detail, /se@example.com/);
  });

  it("invites the requester without redirecting tenant email", async () => {
    const { client, calls } = fakeTenant({
      'GET /accounts/v1?filters=sourceId eq "src-admins" and nativeIdentity eq "maya.chen42"':
        () => [{ id: "acct-1", nativeIdentity: "maya.chen42", identityId: "ident-1" }],
      'GET /accounts/v1?filters=identityId eq "ident-1" and sourceId eq "src-idn"': () => [
        { id: "idn-1", disabled: false },
      ],
      "POST /identities/v1/process": () => ({ id: "task-1" }),
      "GET /identities/v1/ident-1": () => ({
        id: "ident-1",
        alias: "maya.chen",
        lifecycleState: { stateName: "active" },
      }),
      ...LEVEL_ROUTE,
      "GET /auth-users/v1/ident-1": () => ({ id: "ident-1", capabilities: [] }),
      "PATCH /auth-users/v1/ident-1": () => ({}),
      "POST /beta/identities/invite": () => ({ id: "invite-task" }),
    });
    const result = await activateTestAccount(client, {
      ...input,
      sendInvite: true,
      inviteEmail: "maya.chen@example.com",
    });
    assert.equal(result.inviteSent, true);
    assert.equal(calls.some((call) => call.path.includes("email-test-mode")), false);
    assert.match(result.detail, /Invitation sent to maya.chen@example.com/);
    assert.match(result.detail, /expires in 7 days/);
  });
});

const READY_ACCOUNT = {
  'GET /accounts/v1?filters=sourceId eq "src-admins" and nativeIdentity eq "maya.chen42"': () => [
    { id: "acct-1", nativeIdentity: "maya.chen42", identityId: "ident-1" },
  ],
  "POST /identities/v1/process": () => ({ id: "task-1" }),
  "GET /identities/v1/ident-1": () => ({
    id: "ident-1",
    alias: "Maya Chen",
    lifecycleState: { stateName: "active" },
  }),
  ...LEVEL_ROUTE,
  "GET /auth-users/v1/ident-1": () => ({ id: "ident-1", capabilities: ["idn:saf-read-only-admin", SOURCE_READ_ONLY_LEVEL_ID] }),
  "POST /beta/identities/invite": () => ({ id: "invite-task" }),
};

describe("TestDriveUsers accounts", () => {
  const routes = {
    ...BASE_ROUTES,
    "GET /identity-profiles/v1/profile-1/lifecycle-states": () => [
      { id: "state-active", technicalName: "active", enabled: true },
    ],
    'GET /roles/v1?filters=name eq "ReadOnly-Admins"': () => [
      { id: "role-1", name: "ReadOnly-Admins", enabled: true },
    ],
    "GET /accounts/v1": () => [],
    "GET /identities/v1": () => [],
    "POST /accounts/v1": () => ({ id: "task-create" }),
  };

  it("creates the account only on TestDriveUsers with type TestDrive", async () => {
    const { client, calls } = fakeTenant(routes);
    const result = await createTestAccount(client, () => 0);
    const created = calls.filter((call) => call.method === "POST" && call.path === "/accounts/v1");
    assert.equal(created.length, 1);
    assert.deepEqual((created[0]?.body as { attributes: Record<string, string> }).attributes, {
      sourceId: "src-td",
      givenName: "Happy",
      familyName: "Panda",
      "e-mail": "happy.panda2222@testmail.identitysoon.com",
      type: "TestDrive",
      status: "active",
    });
    assert.equal(result.refs.accountNameIsEmail, true);
    assert.equal(result.refs.sourceId, "src-td");
  });

  const ID_SCHEMA = {
    name: "account",
    identityAttribute: "id",
    displayAttribute: "name",
    attributes: ["id", "name", "givenName", "familyName", "e-mail", "type", "status"].map((name) => ({ name })),
  };

  it("names a new account with the short username when the source's account name is the id", async () => {
    const { client, calls } = fakeTenant({ ...routes, "GET /sources/v1/src-td/schemas": () => [ID_SCHEMA] });
    const result = await createTestAccount(client, () => 0);
    const created = calls.find((call) => call.method === "POST" && call.path === "/accounts/v1");
    const attributes = (created?.body as { attributes: Record<string, string> }).attributes;
    assert.equal(attributes.id, "happy.panda2222");
    assert.equal(attributes["e-mail"], "happy.panda2222@testmail.identitysoon.com");
    assert.equal(result.refs.accountNameIsEmail, false);
  });

  it("finds an account by its short username, its email, or either form of an older name", async () => {
    const accountNamed = (nativeIdentity: string) => () => [
      {
        id: "acct-1",
        nativeIdentity,
        identityId: "ident-1",
        attributes: { "e-mail": "bold.quokka7344@testmail.identitysoon.com", givenName: "Bold", familyName: "Quokka" },
      },
    ];
    const query = (name: string) => `GET /accounts/v1?filters=sourceId eq "src-td" and nativeIdentity eq "${name}"`;
    const short = "bold.quokka7344";
    const email = "bold.quokka7344@testmail.identitysoon.com";
    const withRoutes = (extra: Record<string, Route>) => fakeTenant({ ...routes, ...extra }).client;

    const byShort = await findTestAccountByName(withRoutes({ [query(short)]: accountNamed(short) }), short);
    assert.equal(byShort?.user.id, short);
    assert.equal(byShort?.user.email, email);

    // The saved value is the email, but the account is named with the short username.
    const emailToShort = await findTestAccountByName(withRoutes({ [query(short)]: accountNamed(short) }), email);
    assert.equal(emailToShort?.user.id, short);

    // The saved value is the short username, but the account is named with the email.
    const shortToEmail = await findTestAccountByName(withRoutes({ [query(email)]: accountNamed(email) }), short);
    assert.equal(shortToEmail?.user.id, email);
    assert.equal(shortToEmail?.user.email, email);

    assert.equal(await findTestAccountByName(withRoutes({}), short), null);
  });

  it("names accounts by email only when the source's identity attribute is the email", () => {
    const TD_SCHEMA_SHAPE = { names: ["id", "e-mail"], identityAttribute: "id", displayAttribute: "name" };
    assert.equal(schemaNamesAccountsByEmail({ ...TD_SCHEMA_SHAPE, identityAttribute: "e-mail" }), true);
    assert.equal(schemaNamesAccountsByEmail({ ...TD_SCHEMA_SHAPE, identityAttribute: "id" }), false);
    assert.equal(schemaNamesAccountsByEmail({ ...TD_SCHEMA_SHAPE, identityAttribute: "uid", names: ["e-mail"] }), true);
  });

  it("stops when TestDriveUsers has no authoritative identity profile", async () => {
    const { client, calls } = fakeTenant({
      ...routes,
      "GET /identity-profiles/v1": () => [
        { id: "profile-1", name: "Admins", authoritativeSource: { id: "src-admins" } },
      ],
    });
    await assert.rejects(
      () => createTestAccount(client, () => 0),
      /No identity profile uses "TestDriveUsers" as its authoritative source/,
    );
    assert.equal(calls.filter((call) => call.method === "POST" && call.path === "/accounts/v1").length, 0);
  });

  it("stops setup when the TestDriveUsers schema has no type attribute", async () => {
    const { client } = fakeTenant({
      ...routes,
      "GET /sources/v1/src-td/schemas": () => [
        {
          ...TESTDRIVE_SCHEMA,
          attributes: TESTDRIVE_SCHEMA.attributes.filter((attribute) => attribute.name !== "type"),
        },
      ],
    });
    const result = await setupTenant(client);
    assert.equal(result.ok, false);
    assert.match(result.error ?? "", /cannot be granted from TestDriveUsers/);
  });

  it("adds the TestDrive type rule beside an existing groups rule (role mode helper)", () => {
    // Role mode is off by default (option B). This keeps the rollback helper covered.
    const groupsRule = {
      operation: "CONTAINS",
      key: { type: "ACCOUNT", property: "attribute.groups", sourceId: "src-admins" },
      stringValue: "ReadOnly-Admins",
    };
    const operations = rolePatch(
      {
        id: "role-1",
        enabled: true,
        entitlements: [{ id: "ent-saf" }],
        membership: { type: "STANDARD", criteria: { operation: "OR", children: [groupsRule] } },
      },
      "ent-saf",
      "src-td",
    );
    assert.deepEqual(operations, [
      {
        op: "replace",
        path: "/membership",
        value: {
          type: "STANDARD",
          criteria: {
            operation: "OR",
            children: [groupsRule, roleMembership("src-td").criteria.children[0]],
          },
        },
      },
    ]);
  });
});

describe("IdentityNow password", () => {
  const input = {
    userId: "maya.chen42",
    sourceId: "src-admins",
    profileId: "profile-1",
    activeStateId: "state-active",
    identityNowSourceId: "src-idn",
    attempt: 0,
    processed: false,
    sendInvite: true,
    inviteEmail: "maya.chen42@example.com",
  };

  it("activates, grants access, and invites without touching any password endpoint", async () => {
    const { client, calls } = fakeTenant({
      ...READY_ACCOUNT,
      'GET /accounts/v1?filters=identityId eq "ident-1" and sourceId eq "src-idn"': () => [
        { id: "idn-1", nativeIdentity: "maya.chen42", disabled: false },
      ],
    });
    const result = await activateTestAccount(client, input);
    assert.equal(result.done, true);
    assert.equal(result.roleAssigned, true);
    assert.equal(result.inviteSent, true);
    assert.equal(
      calls.some((call) => /set-password|query-password-info/.test(call.path)),
      false,
    );
    assert.equal(
      calls.some((call) => call.path === "/oauth/token" && String(call.body).includes("scope=")),
      false,
    );
  });
});


describe("removing a test drive account", () => {
  const LIST = (filter: string) => `GET /accounts/v1?filters=sourceId eq "src-td" and ${filter}`;
  const input = { identityId: "ident-1", accountName: "happy.falcon8754" };
  const noWait = { sleep: async () => undefined, intervalMs: 0 };
  const account = { id: "acct-1", nativeIdentity: "happy.falcon8754", identityId: "ident-1", attributes: {} };

  function removalRoutes(state: { accountGone: boolean; identityGone: boolean }, extra: Record<string, Route> = {}) {
    return {
      'GET /sources/v1?filters=name eq "TestDriveUsers"': () => [SOURCE],
      [LIST('identityId eq "ident-1"')]: () => (state.accountGone ? [] : [account]),
      [LIST('nativeIdentity eq "happy.falcon8754"')]: () => (state.accountGone ? [] : [account]),
      [LIST('nativeIdentity eq "happy.falcon8754@testmail.identitysoon.com"')]: () => [],
      "GET /identities/v1/ident-1": () => (state.identityGone ? { __httpStatus: 404 } : { id: "ident-1" }),
      "DELETE /v3/identities/ident-1": () => {
        state.identityGone = true;
        return {};
      },
      ...extra,
    } as Record<string, Route>;
  }

  it("deletes the TestDriveUsers account as well as the identity, and confirms both are gone", async () => {
    const state = { accountGone: false, identityGone: false };
    const { client, calls } = fakeTenant(
      removalRoutes(state, {
        "DELETE /accounts/v1/acct-1": () => {
          state.accountGone = true;
          return { id: "task-1" };
        },
      }),
    );
    await removeTestDriveAccount(client, input, noWait);
    const sequence = calls.filter((call) => call.method === "DELETE").map((call) => call.path);
    assert.deepEqual(sequence, ["/accounts/v1/acct-1", "/v3/identities/ident-1"]);
  });

  it("falls back to the asynchronous remove when the source will not delete accounts", async () => {
    const state = { accountGone: false, identityGone: false };
    const { client, calls } = fakeTenant(
      removalRoutes(state, {
        "DELETE /accounts/v1/acct-1": () => ({ __httpStatus: 400 }),
        "POST /accounts/v1/acct-1/remove": () => {
          state.accountGone = true;
          return { id: "task-2" };
        },
      }),
    );
    await removeTestDriveAccount(client, input, noWait);
    assert.ok(calls.some((call) => call.method === "POST" && call.path === "/accounts/v1/acct-1/remove"));
  });

  it("waits for the delete to finish before it confirms", async () => {
    const state = { accountGone: false, identityGone: false };
    let lookups = 0;
    const { client } = fakeTenant(
      removalRoutes(state, {
        "DELETE /accounts/v1/acct-1": () => ({ id: "task-1" }),
        [LIST('identityId eq "ident-1"')]: () => {
          lookups += 1;
          return lookups > 3 ? [] : [account];
        },
        [LIST('nativeIdentity eq "happy.falcon8754"')]: () => (lookups > 3 ? [] : [account]),
      }),
    );
    assert.equal(await removeTestDriveAccount(client, input, { ...noWait, checks: 4 }), "removed");
    assert.ok(lookups > 3);
  });

  it("reports pending instead of failing when the account is still there", async () => {
    const state = { accountGone: false, identityGone: false };
    const { client } = fakeTenant(removalRoutes(state, { "DELETE /accounts/v1/acct-1": () => ({ id: "task-1" }) }));
    assert.equal(await removeTestDriveAccount(client, input, { ...noWait, checks: 2 }), "pending");
  });

  it("checks existence without re-sending DELETE when checkOnly is true", async () => {
    const state = { accountGone: false, identityGone: false };
    const { client, calls } = fakeTenant(removalRoutes(state));
    assert.equal(await removeTestDriveAccount(client, input, { ...noWait, checkOnly: true }), "pending");
    assert.equal(calls.filter((call) => call.method === "DELETE").length, 0);
    state.accountGone = true;
    state.identityGone = true;
    assert.equal(await removeTestDriveAccount(client, input, { ...noWait, checkOnly: true }), "removed");
    assert.equal(calls.filter((call) => call.method === "DELETE").length, 0);

    state.accountGone = true;
    state.identityGone = false;
    assert.equal(await removeTestDriveAccount(client, input, { ...noWait, checkOnly: true }), "removed");
    assert.ok(calls.some((call) => call.method === "DELETE" && call.path === "/v3/identities/ident-1"));
  });

  it("surfaces SailPoint's refusal to remove the account", async () => {
    const state = { accountGone: false, identityGone: false };
    const { client } = fakeTenant(removalRoutes(state, { "DELETE /accounts/v1/acct-1": () => ({ __httpStatus: 500 }) }));
    await assert.rejects(() => removeTestDriveAccount(client, input, noWait), /500/);
  });

  it("reports not-found, and removes nothing, when neither the account nor the identity exists", async () => {
    const { client, calls } = fakeTenant(removalRoutes({ accountGone: true, identityGone: true }));
    assert.equal(await removeTestDriveAccount(client, input, noWait), "not-found");
    assert.equal(calls.filter((call) => call.method === "DELETE").length, 0);
  });

  it("reports removed only after the account and identity are confirmed gone", async () => {
    const state = { accountGone: false, identityGone: false };
    const { client } = fakeTenant(
      removalRoutes(state, {
        "DELETE /accounts/v1/acct-1": () => {
          state.accountGone = true;
          return { id: "task-1" };
        },
      }),
    );
    assert.equal(await removeTestDriveAccount(client, input, noWait), "removed");
  });

  it("still removes the identity when its account is already gone", async () => {
    const state = { accountGone: true, identityGone: false };
    const { client, calls } = fakeTenant(removalRoutes(state));
    assert.equal(await removeTestDriveAccount(client, input, noWait), "removed");
    assert.ok(calls.some((call) => call.method === "DELETE" && call.path === "/v3/identities/ident-1"));
  });

  it("finds an account by its sign-in name when the identity id was not saved", async () => {
    const state = { accountGone: false, identityGone: true };
    const { client, calls } = fakeTenant(
      removalRoutes(state, {
        "DELETE /accounts/v1/acct-1": () => {
          state.accountGone = true;
          return { id: "task-1" };
        },
      }),
    );
    await removeTestDriveAccount(client, { identityId: null, accountName: "happy.falcon8754" }, noWait);
    assert.ok(calls.some((call) => call.method === "DELETE" && call.path === "/accounts/v1/acct-1"));
    assert.equal(calls.filter((call) => call.path === "/v3/identities/ident-1").length, 0);
  });
});

describe("Asana task id in the account location", () => {
  it("round-trips the task id and stores no link", () => {
    const location = asanaAccountLocation("1208123456789012");
    assert.equal(location, "SAF Test Drive 1208123456789012");
    assert.equal(asanaTaskGidFromLocation(location), "1208123456789012");
    assert.doesNotMatch(location, /asana:|https?:\/\//);
  });

  it("returns an empty id for locations without a task id", () => {
    assert.equal(asanaTaskGidFromLocation("SAF Test Drive"), "");
    assert.equal(asanaTaskGidFromLocation("SAF Test Drive asana:1208123456789012"), "");
    assert.equal(asanaTaskGidFromLocation("Lead SE 1208123456789012"), "");
  });
});
