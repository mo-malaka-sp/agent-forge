import assert from "node:assert/strict";
import fs from "node:fs";
import { describe, it } from "node:test";

import {
  asanaDeskPublic,
  defaultAsanaDesk,
  deskStorage,
  loadAsanaDesk,
  saveAsanaDesk,
  tenantLink,
} from "@/lib/readonly-account/asana-desk";
import { createFileStore, type SafPocStore } from "@/lib/saf-poc/storage";
import {
  acceptAsanaTask,
  describeTaskStatus,
  fieldByName,
  finishPendingAsanaAccounts,
  leadSeFromAsanaTask,
  contactEmailsFromNotes,
  customerEmailMapFromNotes,
  loadExpiryTaskContext,
  customerEmailsFor,
  customerNameFromNotes,
  intakeFromNotes,
  MNDA_NOT_SIGNED_REASON,
  withCustomerEmailBlock,
  notifyDeclinedTask,
  resetAsanaDiscovery,
  TOO_MANY_EMAILS_REASON,
  resendAsanaDm,
  resumeAsanaTask,
  statusField,
  tickAsanaAccounts,
  writeTaskErrorNotes,
  type AsanaAccountJob,
  type AsanaCustomField,
} from "@/lib/readonly-account/asana";
import { workerAuthorized } from "@/lib/saf-poc/agent-condition";
import { createSailPointClient, SailPointApiError, type SailPointSetupConfig } from "@/lib/saf-poc/sailpoint";

const TASK_GID = "1234567890123";

function config(): SailPointSetupConfig {
  return {
    tenant: "beta-25503",
    apiBase: "https://beta-25503.api.identitynow-demo.com",
    clientId: "client-id",
    clientSecret: "client-secret",
    ownerId: "",
    ownerName: "",
    triggerName: "CAEP Risk Level Change Events",
    notifyEmail: "admin@example.com",
  };
}

type Call = { method: string; path: string; body: unknown };

const SOURCE_READ_ONLY_LEVEL_ID = "a3819e2b-6003-41c4-8161-56c04c08d73a";
const LEVEL_ROUTE = {
  "GET /v2026/authorization/custom-user-levels": () => [
    { id: SOURCE_READ_ONLY_LEVEL_ID, name: "Source Read Only Admin", status: "ACTIVE" },
  ],
};

function fakeTenant(routes: Record<string, (call: Call) => unknown>) {
  const calls: Call[] = [];
  const fetchImpl: typeof fetch = async (url, init) => {
    const parsed = new URL(String(url));
    if (parsed.pathname === "/oauth/token") {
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
  return { client: createSailPointClient(config(), fetchImpl), calls };
}

const WAITING_ACCOUNT = {
  'GET /accounts/v1?filters=sourceId eq "src-admins" and nativeIdentity eq "luis.stone"': () => [
    {
      id: "acct-1",
      nativeIdentity: "luis.stone",
      identityId: "ident-1",
      attributes: { id: "luis.stone", location: `SAF Test Drive ${TASK_GID}` },
    },
  ],
};

function waitingJob(): AsanaAccountJob {
  return {
    asanaTaskGid: TASK_GID,
    user: {
      id: "luis.stone",
      name: "Luis Stone",
      givenName: "Luis",
      familyName: "Stone",
      email: "luis.stone@example.com",
    },
    refs: {
      sourceId: "src-admins",
      profileId: "profile-1",
      activeStateId: "state-active",
      identityNowSourceId: "src-idn",
    },
    sailPointTaskId: "task-create",
    processed: false,
    inviteSent: false,
    inviteError: null,
    attempt: 0,
    commented: false,
    detail: "Account requested.",
    createdAt: "2026-10-22T00:00:00.000Z",
  };
}

// The intake form writes this line into the task description.
const SLACK_NOTES = "Slack User ID: U0AUACHKTDF";
// The same task with the submission thread link that the Workflow Builder writes. Declines are posted
// in this thread, so the decline tests use it.
const SLACK_NOTES_IN_THREAD = `${SLACK_NOTES}\nSlack Thread TS: https://sailpoint.slack.com/archives/C0CFXQTLT6Y/p1796929610958219`;

type SlackCall = { method: string; body: Record<string, unknown> };

// A fake Slack Web API. Each reply can be overridden to simulate Slack errors.
function slackFetch(replies: { open?: unknown; post?: unknown } = {}) {
  const calls: SlackCall[] = [];
  const fetchImpl: typeof fetch = async (url, init) => {
    const target = String(url);
    const method = target.split("/").pop() ?? "";
    calls.push({ method, body: JSON.parse(String(init?.body)) });
    const reply =
      method === "conversations.open"
        ? (replies.open ?? { ok: true, channel: { id: "D0001" } })
        : (replies.post ?? { ok: true, channel: "D0001" });
    return Response.json(reply);
  };
  return {
    calls,
    options: { token: "xoxb-test-token", fetchImpl, sleep: async () => {} },
  };
}

function memoryStore(seed: AsanaAccountJob[] = []) {
  const jobs = new Map(seed.map((job) => [job.asanaTaskGid, job]));
  return {
    load: async () => [...jobs.values()],
    put: async (job: AsanaAccountJob) => {
      jobs.set(job.asanaTaskGid, job);
    },
    remove: async (taskGid: string) => {
      jobs.delete(taskGid);
    },
  };
}

const LEAD_TASK = {
  name: "State Farm Mutual - Upgrade to Agentic Biz +",
  custom_fields: [
    {
      name: "Lead SE",
      type: "people",
      people_value: [{ gid: "user-matt", name: "Matt Brands", email: "matt.brands@sailpoint.com" }],
    },
  ],
};

const FIELD_SETTINGS = [
  {
    custom_field: {
      gid: "field-status",
      name: "Request status",
      resource_subtype: "enum",
      enum_options: [
        { gid: "opt-new", name: "New request" },
        { gid: "opt-eval", name: "Evaluation" },
        { gid: "opt-implemented", name: "Implemented" },
        { gid: "opt-declined", name: "Declined" },
        { gid: "opt-other", name: "Needs information" },
      ],
    },
  },
  { custom_field: { gid: "field-account", name: "Sandbox account", resource_subtype: "text" } },
  { custom_field: { gid: "field-code", name: "Initial password", resource_subtype: "text" } },
  { custom_field: { gid: "field-link", name: "Tenant link", resource_subtype: "text" } },
  {
    custom_field: {
      gid: "field-drive",
      name: "Test Drive Status",
      resource_subtype: "enum",
      enum_options: [
        { gid: "opt-td", name: "New" },
        { gid: "opt-done", name: "Done" },
      ],
    },
  },
];

// The SailPoint tenant now comes from the tenant bound to Test Drive. These tests use the env
// fallback for that binding, so the tenant link resolves to beta-25503.
process.env.SAF_TENANT = "beta-25503";
process.env.SAF_CLIENT_ID = "desk-client";
process.env.SAF_CLIENT_SECRET = "desk-secret";

function restoreEnv(name: string, value: string | undefined) {
  if (value === undefined) {
    delete process.env[name];
  } else {
    process.env[name] = value;
  }
}

function testDesk() {
  return {
    ...defaultAsanaDesk(),
    asanaToken: "asana-token",
    tenantLinkField: "Tenant link",
  };
}

function asanaFetch(
  stories: unknown[],
  options: {
    task?: Record<string, unknown>;
    users?: Record<string, { email?: string; name?: string }>;
    failMove?: boolean;
    failUpdate?: boolean;
    inAssigned?: boolean;
    sectionName?: string;
    taskType?: string;
    accountEmail?: string;
    notes?: string;
    fields?: unknown[];
    sections?: Array<{ gid: string; name: string }>;
    moves?: unknown[];
    updates?: unknown[];
    urls?: string[];
  } = {},
) {
  const moves = options.moves ?? [];
  const updates = options.updates ?? [];
  const urls = options.urls ?? [];
  const sections = options.sections ?? [
    { gid: "section-ready", name: "Ready for TES" },
    { gid: "section-assigned", name: "Assigned" },
  ];
  const fetchImpl: typeof fetch = async (url, init) => {
    const target = String(url);
    urls.push(target);
    const method = init?.method ?? "GET";
    if (target.includes("custom_field_settings")) {
      return Response.json({ data: options.fields ?? FIELD_SETTINGS });
    }
    if (method === "PUT" && target.includes("/tasks/")) {
      if (options.failUpdate) {
        return new Response("no", { status: 500 });
      }
      updates.push(JSON.parse(String(init?.body)));
      return Response.json({ data: { gid: TASK_GID } });
    }
    if (target.includes("/stories")) {
      if (method === "GET") {
        return Response.json({ data: [] });
      }
      stories.push(JSON.parse(String(init?.body)));
      return Response.json({ data: { gid: "story-1" } });
    }
    if (target.includes("/addTask")) {
      if (options.failMove) {
        return new Response("no", { status: 500 });
      }
      moves.push(JSON.parse(String(init?.body)));
      return Response.json({ data: { gid: "membership-1" } });
    }
    if (target.includes("/projects/") && target.includes("/sections")) {
      return Response.json({ data: sections });
    }
    if (target.includes("/projects/") && target.includes("/tasks?")) {
      return Response.json({ data: [] });
    }
    if (target.includes("/custom_types")) {
      return Response.json({
        data: [
          {
            gid: "type-1",
            status_options: [
              { gid: "s-new", name: "New request", enabled: true },
              { gid: "s-eval", name: "Evaluation", enabled: true },
              { gid: "s-implemented", name: "Implemented", enabled: true },
              { gid: "s-declined", name: "Declined", enabled: true },
              { gid: "s-approved", name: "Approved", enabled: true },
              { gid: "s-old", name: "Approved", enabled: false },
            ],
          },
        ],
      });
    }
    if (method === "GET" && options.taskType && target.includes(`/tasks/${TASK_GID}?`)) {
      return Response.json({
        data: {
          name: "SAF Test Drive Request - Customer004",
          custom_type: { gid: "type-1", name: "Work request" },
          custom_type_status_option: { gid: "s-current", name: options.taskType },
          custom_fields: options.accountEmail
            ? [{ gid: "field-account", display_value: options.accountEmail, text_value: options.accountEmail }]
            : [],
          notes: options.notes,
          memberships: [{ project: { gid: "project-1" }, section: { gid: "sec", name: "New Requests" } }],
        },
      });
    }
    if (target.includes("memberships.section")) {
      const section = options.inAssigned
        ? { gid: "section-assigned", name: options.sectionName ?? "Assigned" }
        : options.sectionName
          ? { gid: "section-new", name: options.sectionName }
          : null;
      return Response.json({
        data: {
          notes: options.notes,
          memberships: section ? [{ project: { gid: "project-1" }, section }] : [],
        },
      });
    }
    if (target.includes("/users/")) {
      const gid = target.match(/\/users\/([^?]+)/)?.[1] ?? "";
      const user = options.users?.[gid];
      if (!user) {
        return new Response("missing user", { status: 404 });
      }
      return Response.json({ data: user });
    }
    const task = { ...(options.task ?? LEAD_TASK) };
    if (options.notes !== undefined) {
      task.notes = options.notes;
    }
    return Response.json({ data: task });
  };
  return fetchImpl;
}

const READY_ROUTES = {
  'GET /sources/v1?filters=name eq "TestDriveUsers"': () => [
    { id: "src-td", name: "TestDriveUsers", owner: { id: "owner-1", name: "Admin", type: "IDENTITY" } },
  ],
  "GET /identity-profiles/v1": () => [
    { id: "profile-1", name: "Test Drive", authoritativeSource: { id: "src-td" } },
  ],
  "GET /sources/v1/src-td/schemas": () => [
    {
      name: "account",
      // The account name is the id attribute, like the real TestDriveUsers source.
      identityAttribute: "id",
      displayAttribute: "name",
      attributes: ["id", "name", "givenName", "familyName", "e-mail", "type", "status"].map((name) => ({ name })),
    },
  ],
  "GET /identity-profiles/v1/profile-1/lifecycle-states": () => [
    { id: "state-active", technicalName: "active", enabled: true },
  ],
  'GET /roles/v1?filters=name eq "ReadOnly-Admins"': () => [
    { id: "role-1", name: "ReadOnly-Admins", enabled: true },
  ],
  'GET /entitlements/v1?filters=name eq "SAF Admin"': () => [
    { id: "ent-saf", name: "SAF Admin", source: { id: "src-idn", name: "IdentityNow" } },
  ],
  'GET /sources/v1?filters=name eq "IdentityNow"': () => [{ id: "src-idn", name: "IdentityNow" }],
  // The identity's own accounts include its IdentityNow account, which gives the source id.
  "GET /v3/accounts": () => [
    { id: "idn-acct", sourceId: "src-idn", sourceName: "IdentityNow" },
  ],
  "POST /v2025/generate-password-reset-token/digit": () => ({
    digitToken: "261856",
    requestId: "req-1",
  }),
  'GET /identities/v1?filters=email eq "luis.stone@example.com"': () => [],
  'GET /identities/v1?filters=alias eq "luis.stone"': () => [],
  "POST /identities/v1/process": () => ({ id: "task-process" }),
  "GET /identities/v1/ident-1": () => ({
    id: "ident-1",
    alias: "luis.stone",
    lifecycleState: { stateName: "active" },
  }),
  'GET /accounts/v1?filters=identityId eq "ident-1" and sourceId eq "src-idn"': () => [
    { id: "idn-1", disabled: false },
  ],
  ...LEVEL_ROUTE,
  "GET /auth-users/v1/ident-1": () => ({
    id: "ident-1",
    capabilities: ["idn:saf-read-only-admin", SOURCE_READ_ONLY_LEVEL_ID],
  }),
  "POST /beta/identities/invite": () => ({ id: "invite-task" }),
};

function rememberedAccounts() {
  const accounts: Record<string, unknown>[] = [];
  // Each created account gets its own identity, and the identity's username is the account name.
  const identityRoutes: Record<string, () => unknown> = {};
  for (const n of [1, 2, 3]) {
    const id = `ident-${n}`;
    identityRoutes[`GET /identities/v1/${id}`] = () => ({
      id,
      alias: accounts[n - 1]?.nativeIdentity ?? "luis.stone",
      lifecycleState: { stateName: "active" },
    });
    identityRoutes[`GET /accounts/v1?filters=identityId eq "${id}" and sourceId eq "src-idn"`] = () => [
      { id: `idn-${n}`, disabled: false },
    ];
    identityRoutes[`GET /auth-users/v1/${id}`] = () => ({
      id,
      capabilities: ["idn:saf-read-only-admin", SOURCE_READ_ONLY_LEVEL_ID],
    });
  }
  return {
    accounts,
    routes: {
      ...identityRoutes,
      ...LEVEL_ROUTE,
      "GET /accounts/v1": (call: Call) => {
        const nativeIdentity = call.path.match(/nativeIdentity eq "([^"]+)"/)?.[1];
        if (nativeIdentity) {
          return accounts.filter((row) => row.nativeIdentity === nativeIdentity);
        }
        if (call.path.includes("identityId")) {
          return [];
        }
        return accounts;
      },
      "GET /identities/v1": (call: Call) => {
        const email = call.path.match(/email eq "([^"]+)"/)?.[1];
        const alias = call.path.match(/alias eq "([^"]+)"/)?.[1];
        return accounts
          .filter((row) => {
            const attributes = row.attributes as { "e-mail"?: string };
            return (
              (email && attributes["e-mail"] === email) ||
              (alias && row.nativeIdentity === alias)
            );
          })
          .map((row) => ({
            name: row.nativeIdentity,
            alias: row.nativeIdentity,
            email: (row.attributes as { "e-mail": string })["e-mail"],
          }));
      },
      "POST /accounts/v1": (call: Call) => {
        const attributes = (call.body as { attributes: Record<string, string> }).attributes;
        accounts.push({
          id: `acct-${accounts.length + 1}`,
          // The source names the account with its id attribute, which is the short username.
          nativeIdentity: attributes.id || attributes["e-mail"],
          identityId: `ident-${accounts.length + 1}`,
          attributes,
        });
        return { id: "task-create" };
      },
    },
  };
}

describe("Asana test-drive requests", () => {
  it("reads the Lead SE from the people field and ignores the task title", () => {
    const lead = leadSeFromAsanaTask({
      name: "State Farm Mutual - Upgrade to Agentic Biz +",
      custom_fields: [
        { name: "Lead SE Manager", type: "people", people_value: [{ name: "Devan D'Silva" }] },
        {
          name: "Lead SE",
          type: "people",
          people_value: [{ gid: "user-matt", name: "Matt Brands", email: "matt.brands@sailpoint.com" }],
        },
      ],
    });
    assert.deepEqual(lead, {
      gid: "user-matt",
      name: "Matt Brands",
      email: "matt.brands@sailpoint.com",
    });
    assert.throws(
      () => leadSeFromAsanaTask({ name: "State Farm Mutual", custom_fields: [] }),
      /The task needs a Lead SE\./,
    );
  });

  it("posts one thread reply that links to the requester's DM, after the DM is accepted", async () => {
    const stories: unknown[] = [];
    const updates: unknown[] = [];
    const { routes } = rememberedAccounts();
    const { client } = fakeTenant({ ...READY_ROUTES, ...routes });
    const slack = slackFetch();
    const notes = `${SLACK_NOTES}\nSlack Thread TS: https://sailpoint.slack.com/archives/C0CFXQTLT6Y/p1796929610958219`;
    const first = await acceptAsanaTask(TASK_GID, {
      token: "asana-token",
      client,
      store: memoryStore(),
      projectGid: "project-1",
      desk: testDesk(),
      fetchImpl: asanaFetch(stories, { updates, notes }) as typeof fetch,
      random: () => 0,
      slack: slack.options,
    });
    assert.equal(first.dmSent, true);
    assert.equal(
      slack.calls.map((call) => call.method).join(","),
      "conversations.open,chat.postMessage,chat.postMessage",
    );
    const thread = slack.calls[2]?.body;
    assert.equal(thread?.channel, "C0CFXQTLT6Y");
    assert.equal(thread?.thread_ts, "1796929610.958219");
    assert.match(String(thread?.text), /<@U0AUACHKTDF> .*<https:\/\/sailpoint\.slack\.com\/archives\/D0001\|Open your DM>/);
    assert.doesNotMatch(String(thread?.text), /happy\.panda|261856|testmail/);
  });

  it("creates a testmail account, writes the fields, and sets Approved", async () => {
    const stories: unknown[] = [];
    const updates: unknown[] = [];
    const { accounts, routes } = rememberedAccounts();
    const { client, calls } = fakeTenant({ ...READY_ROUTES, ...routes });
    const store = memoryStore();
    const slack = slackFetch();
    const options = {
      token: "asana-token",
      client,
      store,
      projectGid: "project-1",
      desk: testDesk(),
      fetchImpl: asanaFetch(stories, { updates, notes: SLACK_NOTES }) as typeof fetch,
      random: () => 0,
      slack: slack.options,
    };
    const first = await acceptAsanaTask(TASK_GID, options);
    assert.equal(first.userId, "happy.panda2222");
    assert.equal(first.email, "happy.panda2222@testmail.identitysoon.com");
    assert.equal(first.done, true);
    const created = calls.find((call) => call.method === "POST" && call.path === "/accounts/v1");
    assert.equal(
      (created?.body as { attributes: Record<string, string> }).attributes["e-mail"],
      "happy.panda2222@testmail.identitysoon.com",
    );
    assert.equal(calls.filter((call) => call.path.includes("email-test-mode")).length, 0);
    assert.deepEqual(updates[0], {
      data: { custom_fields: { "field-account": "happy.panda2222" } },
    });
    assert.deepEqual(updates[1], { data: { custom_fields: { "field-status": "opt-eval" } } });
    assert.deepEqual(
      (updates[2] as { data: { custom_fields: Record<string, string> } }).data.custom_fields,
      {
        "field-account": "happy.panda2222",
        "field-code": "261856",
        "field-link": "https://beta-25503.identitynow-demo.com",
        "field-drive": "opt-done",
      },
    );
    assert.deepEqual(updates[3], { data: { custom_fields: { "field-status": "opt-implemented" } } });
    assert.equal(
      (updates[2] as { data: { notes?: string } }).data.notes,
      `Slack User ID: U0AUACHKTDF
--- FULFILLMENT DETAILS ---
STATUS: APPROVED
TENANT_LINK: https://beta-25503.identitynow-demo.com
SANDBOX_ACCOUNT: happy.panda2222
INITIAL_PASSWORD: 261856
--- END FULFILLMENT DETAILS ---
--- CUSTOMER EMAILS ---
CUSTOMER_EMAIL: none (SANDBOX_ACCOUNT: happy.panda2222)
--- END CUSTOMER EMAILS ---
`,
    );
    assert.equal(first.dmSent, true);
    assert.equal(slack.calls.map((call) => call.method).join(","), "conversations.open,chat.postMessage");
    assert.deepEqual(slack.calls[0]?.body, { users: "U0AUACHKTDF" });
    assert.match(String(slack.calls[1]?.body.text), /`261856`/);
    assert.ok(Array.isArray(slack.calls[1]?.body.blocks));
    assert.equal(stories.length, 1);
    assert.match(JSON.stringify(stories[0]), /sent to the requester by Slack DM/);

    const second = await acceptAsanaTask(TASK_GID, options);
    assert.equal(slack.calls.length, 2);
    assert.equal(second.userId, "happy.panda2222");
    assert.equal(calls.filter((call) => call.method === "POST" && call.path === "/accounts/v1").length, 1);
    assert.equal(updates.length, 4);
    assert.equal(accounts.length, 1);
  });

  it("loads the Lead SE email from the Asana user when the task omits it", async () => {
    const stories: unknown[] = [];
    const { routes } = rememberedAccounts();
    const { client } = fakeTenant({ ...READY_ROUTES, ...routes });
    const status = await acceptAsanaTask(TASK_GID, {
      token: "asana-token",
      client,
      store: memoryStore(),
      projectGid: "project-1",
      desk: testDesk(),
      random: () => 0,
      fetchImpl: asanaFetch(stories, {
        task: {
          name: "State Farm Mutual - Upgrade to Agentic Biz +",
          custom_fields: [
            { name: "Lead SE", type: "people", people_value: [{ gid: "user-matt", name: "Matt Brands" }] },
          ],
        },
        users: { "user-matt": { name: "Matt Brands", email: "matt.brands@sailpoint.com" } },
      }) as typeof fetch,
    });
    assert.equal(status.email, "happy.panda2222@testmail.identitysoon.com");
    assert.equal(status.done, true);
  });

  it("creates an account when the task has no Lead SE", async () => {
    const { routes } = rememberedAccounts();
    const { client, calls } = fakeTenant({ ...READY_ROUTES, ...routes });
    const status = await acceptAsanaTask(TASK_GID, {
      token: "asana-token",
      client,
      store: memoryStore(),
      projectGid: "project-1",
      desk: testDesk(),
      random: () => 0,
      fetchImpl: asanaFetch([], { task: { name: "State Farm Mutual", custom_fields: [] } }) as typeof fetch,
    });
    assert.equal(status.email, "happy.panda2222@testmail.identitysoon.com");
    assert.equal(calls.filter((call) => call.method === "POST" && call.path === "/accounts/v1").length, 1);
  });

  it("gives the same Lead SE a second customer with a different name", async () => {
    const stories: unknown[] = [];
    const { routes } = rememberedAccounts();
    const { client } = fakeTenant({ ...READY_ROUTES, ...routes });
    const options = {
      token: "asana-token",
      client,
      store: memoryStore(),
      projectGid: "project-1",
      desk: testDesk(),
      fetchImpl: asanaFetch(stories) as typeof fetch,
      random: () => 0,
    };
    const first = await acceptAsanaTask(TASK_GID, options);
    // A different random source gives the second customer a different name.
    const second = await acceptAsanaTask("1234567890124", { ...options, random: () => 0.5 });
    assert.equal(first.userId, "happy.panda2222");
    assert.equal(first.email, "happy.panda2222@testmail.identitysoon.com");
    assert.notEqual(second.userId, first.userId);
    assert.match(second.email, /^[a-z]+\.[a-z]+[2-9]{4}@testmail\.identitysoon\.com$/);
  });

  it("finishes a waiting account when the tick runs", async () => {
    const stories: unknown[] = [];
    const { client } = fakeTenant({ ...READY_ROUTES, ...WAITING_ACCOUNT });
    const store = memoryStore([waitingJob()]);
    const slack = slackFetch();
    const [status] = await tickAsanaAccounts({
      token: "asana-token",
      client,
      store,
      projectGid: "project-1",
      desk: testDesk(),
      fetchImpl: asanaFetch(stories, { notes: SLACK_NOTES }) as typeof fetch,
      slack: slack.options,
    });
    assert.equal(status?.done, true);
    assert.equal(status?.userId, "luis.stone");
    assert.equal(status?.dmSent, true);
    assert.equal(slack.calls.length, 2);
    assert.equal(stories.length, 1);
  });

  it("gives a job that has not been tried yet a turn, even when five older jobs are queued", async () => {
    const stories: unknown[] = [];
    const { client } = fakeTenant({ ...READY_ROUTES, ...WAITING_ACCOUNT });
    const older = [1, 2, 3, 4, 5].map((index) => ({
      ...waitingJob(),
      asanaTaskGid: `120000000000${index}`,
      attempt: 5,
    }));
    const fresh = { ...waitingJob(), asanaTaskGid: "1200000000009", attempt: 0 };
    const store = memoryStore([...older, fresh]);
    const statuses = await tickAsanaAccounts({
      token: "asana-token",
      client,
      store,
      projectGid: "project-1",
      desk: testDesk(),
      fetchImpl: asanaFetch(stories, { notes: SLACK_NOTES }) as typeof fetch,
      slack: slackFetch().options,
    });
    assert.equal(statuses.length, 5);
    assert.ok(statuses.some((status) => status.asanaTaskGid === "1200000000009"));
  });

  it("leaves the task in Ready for TES until the invitation is sent", async () => {
    const stories: unknown[] = [];
    const moves: unknown[] = [];
    const { client } = fakeTenant({
      ...READY_ROUTES,
      ...WAITING_ACCOUNT,
      ...LEVEL_ROUTE,
      "GET /auth-users/v1/ident-1": () => ({ id: "ident-1", capabilities: [] }),
      "PATCH /auth-users/v1/ident-1": () => ({}),
      'GET /accounts/v1?filters=identityId eq "ident-1" and sourceId eq "src-idn"': () => [],
    });
    const [status] = await tickAsanaAccounts({
      token: "asana-token",
      client,
      store: memoryStore([waitingJob()]),
      projectGid: "project-1",
      desk: testDesk(),
      fetchImpl: asanaFetch(stories, { moves }) as typeof fetch,
    });
    assert.equal(status?.done, false);
    assert.equal(moves.length, 0);
    assert.equal(stories.length, 0);
  });

  it("declines the task when Asana rejects the update and does not create another account", async () => {
    const stories: unknown[] = [];
    const { client, calls } = fakeTenant({ ...READY_ROUTES, ...WAITING_ACCOUNT });
    const store = memoryStore([waitingJob()]);
    const [status] = await tickAsanaAccounts({
      token: "asana-token",
      client,
      store,
      projectGid: "project-1",
      desk: testDesk(),
      fetchImpl: asanaFetch(stories, { failUpdate: true }) as typeof fetch,
    });
    assert.equal(status?.done, true);
    assert.equal(status?.failed, true);
    assert.match(status?.detail ?? "", /did not update the task/);
    assert.match(JSON.stringify(stories[0]), /did not update the task/);
    assert.equal(calls.filter((call) => call.method === "POST" && call.path === "/accounts/v1").length, 0);
  });

  it("skips the section move when the task is already in Assigned", async () => {
    const moves: unknown[] = [];
    const { client } = fakeTenant({ ...READY_ROUTES, ...WAITING_ACCOUNT });
    const [status] = await tickAsanaAccounts({
      token: "asana-token",
      client,
      store: memoryStore([waitingJob()]),
      projectGid: "project-1",
      desk: testDesk(),
      fetchImpl: asanaFetch([], { moves, inAssigned: true }) as typeof fetch,
    });
    assert.equal(status?.done, true);
    assert.equal(moves.length, 0);
  });

  it("rejects a caller that does not have the worker secret", () => {
    const previous = process.env.SAF_POC_WORKER_TOKEN;
    process.env.SAF_POC_WORKER_TOKEN = "worker-secret";
    try {
      assert.equal(workerAuthorized("worker-secret"), true);
      assert.equal(workerAuthorized("wrong"), false);
    } finally {
      if (previous === undefined) delete process.env.SAF_POC_WORKER_TOKEN;
      else process.env.SAF_POC_WORKER_TOKEN = previous;
    }
  });

  it("finishes an Asana account that already exists and sends the invitation", async () => {
    const stories: unknown[] = [];
    const { client, calls } = fakeTenant({
      ...READY_ROUTES,
      'GET /accounts/v1?filters=sourceId eq "src-td"': () => [
        {
          id: "acct-rosa",
          nativeIdentity: "rosa.stone",
          identityId: "ident-rosa",
          attributes: {
            givenName: "Rosa",
            familyName: "Stone",
            "e-mail": "mo.malaka+rosa@sailpoint.com",
            type: "TestDrive",
            status: "active",
            location: `SAF Test Drive ${TASK_GID}`,
          },
        },
      ],
      'GET /accounts/v1?filters=sourceId eq "src-td" and nativeIdentity eq "rosa.stone"':
        () => [
          {
            id: "acct-rosa",
            nativeIdentity: "rosa.stone",
            identityId: "ident-rosa",
            attributes: { id: "rosa.stone", "e-mail": "mo.malaka+rosa@sailpoint.com" },
          },
        ],
      "GET /identities/v1/ident-rosa": () => ({
        id: "ident-rosa",
        alias: "rosa.stone",
        lifecycleState: null,
      }),
      "POST /identities/v1/ident-rosa/set-lifecycle-state": () => ({}),
      'GET /accounts/v1?filters=identityId eq "ident-rosa" and sourceId eq "src-idn"': () => [
        { id: "idn-rosa", disabled: false },
      ],
      ...LEVEL_ROUTE,
      "GET /auth-users/v1/ident-rosa": () => ({
        id: "ident-rosa",
        capabilities: ["idn:saf-read-only-admin", SOURCE_READ_ONLY_LEVEL_ID],
      }),
    });
    const statuses = await finishPendingAsanaAccounts({
      token: "asana-token",
      client,
      store: memoryStore(),
      projectGid: "project-1",
      desk: testDesk(),
      discoveryIntervalMs: 0,
      fetchImpl: asanaFetch(stories) as typeof fetch,
    });
    assert.equal(statuses[0]?.done, true);
    assert.equal(statuses[0]?.userId, "rosa.stone");
    assert.match(statuses[0]?.detail ?? "", /Invitation sent to mo.malaka\+rosa@sailpoint.com/);
    assert.ok(calls.some((call) => call.method === "POST" && call.path.includes("set-lifecycle-state")));
    assert.ok(calls.some((call) => call.path === "/beta/identities/invite"));
  });

  it("creates the Lead SE only on TestDriveUsers and comments the password", async () => {
    const stories: unknown[] = [];
    const { routes } = rememberedAccounts();
    const { client, calls } = fakeTenant({
      ...READY_ROUTES,
      ...routes,
    });
    const slack = slackFetch();
    const status = await acceptAsanaTask(TASK_GID, {
      token: "asana-token",
      client,
      store: memoryStore(),
      projectGid: "project-1",
      desk: testDesk(),
      random: () => 0,
      fetchImpl: asanaFetch(stories, { notes: SLACK_NOTES }) as typeof fetch,
      slack: slack.options,
    });
    const created = calls.filter((call) => call.method === "POST" && call.path === "/accounts/v1");
    assert.equal(created.length, 1);
    const attributes = (created[0]?.body as { attributes: Record<string, string> }).attributes;
    assert.equal(attributes.sourceId, "src-td");
    assert.equal(attributes["e-mail"], "happy.panda2222@testmail.identitysoon.com");
    assert.equal(attributes.type, "TestDrive");
    assert.equal(attributes.status, "active");
    assert.equal(attributes.groups, undefined);
    assert.equal(status.done, true);
    assert.equal(status.dmSent, true);
    assert.equal(stories.length, 1);
    assert.ok(calls.some((call) => call.path === "/beta/identities/invite"));
  });

  it("writes the reset code, invites, and never sets a password", async () => {
    const updates: unknown[] = [];
    const { client, calls } = fakeTenant({
      ...READY_ROUTES,
      ...WAITING_ACCOUNT,
    });
    const job = waitingJob();
    const [status] = await tickAsanaAccounts({
      token: "asana-token",
      client,
      store: memoryStore([job]),
      projectGid: "project-1",
      desk: testDesk(),
      fetchImpl: asanaFetch([], { updates }) as typeof fetch,
    });
    assert.equal(status?.done, true);
    assert.equal(
      calls.some((call) => /set-password|query-password-info/.test(call.path)),
      false,
    );
    assert.ok(calls.some((call) => call.path === "/auth-users/v1/ident-1"));
    const fields = (updates[0] as { data: { custom_fields: Record<string, string> } }).data.custom_fields;
    assert.equal(fields["field-code"], "261856");
    assert.equal(fields["field-account"], "luis.stone");
    assert.equal(fields["field-drive"], "opt-done");
    assert.equal(fields["field-status"], undefined);
    assert.deepEqual(updates[1], { data: { custom_fields: { "field-status": "opt-implemented" } } });
    assert.ok(calls.some((call) => call.path === "/beta/identities/invite"));
  });

  it("tries the other names when SailPoint rejects the identity's reported username", async () => {
    const updates: unknown[] = [];
    const tokenUsers: string[] = [];
    const { client } = fakeTenant({
      ...READY_ROUTES,
      ...WAITING_ACCOUNT,
      // The identity reports its email as the name, but the real username is the short id.
      "GET /identities/v1/ident-1": () => ({
        id: "ident-1",
        alias: "",
        name: "luis.stone@example.com",
        lifecycleState: { stateName: "active" },
      }),
      "POST /v2025/generate-password-reset-token/digit": (call: Call) => {
        const userId = String((call.body as { userId: string }).userId);
        tokenUsers.push(userId);
        return userId === "luis.stone"
          ? { digitToken: "261856" }
          : { __httpStatus: 400, message: `Identity "${userId}" is invalid or disabled.` };
      },
    });
    const job = waitingJob();
    const [status] = await tickAsanaAccounts({
      token: "asana-token",
      client,
      store: memoryStore([job]),
      projectGid: "project-1",
      desk: testDesk(),
      fetchImpl: asanaFetch([], { updates }) as typeof fetch,
    });
    assert.equal(status?.done, true);
    assert.deepEqual(tokenUsers, ["luis.stone@example.com", "luis.stone"]);
    const fields = (updates[0] as { data: { custom_fields: Record<string, string> } }).data.custom_fields;
    assert.equal(fields["field-code"], "261856");
    assert.equal(fields["field-account"], "luis.stone");
  });

  it("stops at the first reset code error that is not a rejected username", async () => {
    const tokenUsers: string[] = [];
    const { client } = fakeTenant({
      ...READY_ROUTES,
      ...WAITING_ACCOUNT,
      "POST /v2025/generate-password-reset-token/digit": (call: Call) => {
        tokenUsers.push(String((call.body as { userId: string }).userId));
        return { __httpStatus: 403, message: "Digit token password reset is disabled." };
      },
    });
    await tickAsanaAccounts({
      token: "asana-token",
      client,
      store: memoryStore([waitingJob()]),
      projectGid: "project-1",
      desk: testDesk(),
      fetchImpl: asanaFetch([], {}) as typeof fetch,
    });
    assert.equal(tokenUsers.length, 1);
  });

  it("declines the task and comments when the reset code is refused", async () => {
    const updates: unknown[] = [];
    const stories: unknown[] = [];
    const { client, calls } = fakeTenant({
      ...READY_ROUTES,
      ...WAITING_ACCOUNT,
      "POST /v2025/generate-password-reset-token/digit": () => ({
        __httpStatus: 403,
        message: "Digit token password reset is disabled.",
      }),
    });
    const job = waitingJob();
    const existing = `Slack User ID: U0AUACHKTDF
--- FULFILLMENT DETAILS ---
TENANT_LINK: https://beta-25503.identitynow-demo.com
SANDBOX_ACCOUNT: luis.stone@example.com
INITIAL_PASSWORD: 261856
Slack Thread TS: https://sailpoint.slack.com/archives/C0CFXQTLT6Y/p1796929610958219`;
    const slack = slackFetch();
    const [status] = await tickAsanaAccounts({
      token: "asana-token",
      client,
      store: memoryStore([job]),
      projectGid: "project-1",
      desk: testDesk(),
      fetchImpl: asanaFetch(stories, { updates, notes: existing }) as typeof fetch,
      slack: slack.options,
    });
    assert.equal(slack.calls.map((call) => call.method).join(","), "chat.postMessage");
    assert.equal(slack.calls[0]?.body.channel, "C0CFXQTLT6Y");
    assert.equal(slack.calls[0]?.body.thread_ts, "1796929610.958219");
    assert.match(String(slack.calls[0]?.body.text), /Status: DECLINED/);
    assert.match(String(slack.calls[0]?.body.text), /Reason: Reset code was not issued/);
    assert.match(status?.dmDetail ?? "", /^Decline notice: Slack thread message posted\./);
    assert.equal(status?.failed, true);
    assert.match(status?.detail ?? "", /Reset code was not issued/);
    assert.match(JSON.stringify(stories[0]), /Reset code was not issued/);
    const notesUpdate = updates.find((update) =>
      Boolean((update as { data?: { notes?: string } }).data?.notes),
    ) as { data: { notes: string } };
    assert.equal(
      notesUpdate.data.notes,
      `Slack User ID: U0AUACHKTDF
--- FULFILLMENT DETAILS ---
STATUS: DECLINED
REASON: Reset code was not issued. SailPoint API returned HTTP 403 for POST /v2025/generate-password-reset-token/digit. {"__httpStatus":403,"message":"Digit token password reset is disabled."}
--- END FULFILLMENT DETAILS ---
`,
    );
    assert.ok(updates.indexOf(notesUpdate) < updates.length - 1);
    assert.deepEqual(updates.at(-1), { data: { custom_fields: { "field-status": "opt-declined" } } });
    assert.ok(calls.some((call) => call.path === "/beta/identities/invite"));
  });

  it("replaces an earlier error block instead of adding a second one", async () => {
    const updates: unknown[] = [];
    const existing = `Slack User ID: U0AUACHKTDF
--- FULFILLMENT DETAILS ---
STATUS: DECLINED
REASON: SailPoint is down.
`;
    await writeTaskErrorNotes(TASK_GID, "SailPoint API returned HTTP 503 for POST /accounts/v1. Tenant unavailable.", {
      token: "asana-token",
      projectGid: "project-1",
      desk: testDesk(),
      fetchImpl: asanaFetch([], { updates, notes: existing }) as typeof fetch,
    });
    assert.equal(
      (updates[0] as { data: { notes: string } }).data.notes,
      `Slack User ID: U0AUACHKTDF
--- FULFILLMENT DETAILS ---
STATUS: DECLINED
REASON: SailPoint API returned HTTP 503 for POST /accounts/v1. Tenant unavailable.
--- END FULFILLMENT DETAILS ---
`,
    );
    assert.equal(
      (updates[0] as { data: { notes: string } }).data.notes.split("--- FULFILLMENT DETAILS ---").length,
      2,
    );
  });

  it("keeps text written after the end marker and moves the block to the bottom", async () => {
    const updates: unknown[] = [];
    const existing = `Slack User ID: U0AUACHKTDF
--- FULFILLMENT DETAILS ---
STATUS: DECLINED
REASON: SailPoint is down.
--- END FULFILLMENT DETAILS ---
Retried by the team.`;
    await writeTaskErrorNotes(TASK_GID, "Tenant unavailable.", {
      token: "asana-token",
      projectGid: "project-1",
      desk: testDesk(),
      fetchImpl: asanaFetch([], { updates, notes: existing }) as typeof fetch,
    });
    assert.equal(
      (updates[0] as { data: { notes: string } }).data.notes,
      `Slack User ID: U0AUACHKTDF
Retried by the team.
--- FULFILLMENT DETAILS ---
STATUS: DECLINED
REASON: Tenant unavailable.
--- END FULFILLMENT DETAILS ---
`,
    );
  });

  it("uses the board column when no custom field has New request, Evaluation, and Approved", async () => {
    const updates: unknown[] = [];
    const moves: unknown[] = [];
    const urls: string[] = [];
    const { routes } = rememberedAccounts();
    const { client } = fakeTenant({ ...READY_ROUTES, ...routes });
    const columnFields = [
      {
        custom_field: {
          gid: "field-drive",
          name: "Test Drive Status",
          resource_subtype: "enum",
          enum_options: [
            { gid: "opt-td", name: "New" },
            { gid: "opt-done", name: "Done" },
          ],
        },
      },
      {
        custom_field: {
          gid: "field-extension",
          name: "New or extension",
          resource_subtype: "enum",
          enum_options: [
            { gid: "opt-nr", name: "New request" },
            { gid: "opt-ex", name: "Extension" },
          ],
        },
      },
      { custom_field: { gid: "field-account", name: "Sandbox account", resource_subtype: "text" } },
      { custom_field: { gid: "field-code", name: "Initial password", resource_subtype: "text" } },
      { custom_field: { gid: "field-link", name: "Tenant link", resource_subtype: "text" } },
    ];
    const fetchImpl = asanaFetch([], {
      updates,
      moves,
      urls,
      fields: columnFields,
      sections: [
        { gid: "section-new", name: "New request" },
        { gid: "section-eval", name: "Evaluation" },
        { gid: "section-approved", name: "Approved" },
        { gid: "section-implemented", name: "Implemented" },
        { gid: "section-declined", name: "Declined" },
      ],
    }) as typeof fetch;
    const seen = await describeTaskStatus(TASK_GID, {
      token: "asana-token",
      projectGid: "project-1",
      desk: testDesk(),
      fetchImpl: asanaFetch([], { fields: columnFields, sectionName: "New request" }) as typeof fetch,
    });
    assert.equal(seen, "New request");
    const status = await acceptAsanaTask(TASK_GID, {
      token: "asana-token",
      client,
      store: memoryStore(),
      projectGid: "project-1",
      desk: testDesk(),
      random: () => 0,
      fetchImpl,
    });
    assert.equal(status.done, true);
    assert.equal(status.email, "happy.panda2222@testmail.identitysoon.com");
    assert.ok(urls.some((url) => url.includes("/sections/section-eval/addTask")));
    assert.ok(urls.some((url) => url.includes("/sections/section-implemented/addTask")));
    assert.equal(moves.length, 2);
    const saved = updates.find((update) => {
      const fields = (update as { data?: { custom_fields?: Record<string, string> } }).data?.custom_fields;
      return Boolean(fields?.["field-code"]);
    }) as { data: { custom_fields: Record<string, string> } };
    assert.equal(saved.data.custom_fields["field-account"], "happy.panda2222");
    assert.equal(saved.data.custom_fields["field-code"], "261856");
    assert.equal(saved.data.custom_fields["field-status"], undefined);
  });

  it("reads and sets the task status when the task has a task type", async () => {
    const updates: unknown[] = [];
    const { routes } = rememberedAccounts();
    const { client } = fakeTenant({ ...READY_ROUTES, ...routes });
    const seen = await describeTaskStatus(TASK_GID, {
      token: "asana-token",
      projectGid: "project-1",
      desk: testDesk(),
      fetchImpl: asanaFetch([], { taskType: "New request" }) as typeof fetch,
    });
    assert.equal(seen, "New request");
    const status = await acceptAsanaTask(TASK_GID, {
      token: "asana-token",
      client,
      store: memoryStore(),
      projectGid: "project-1",
      desk: testDesk(),
      random: () => 0,
      fetchImpl: asanaFetch([], { taskType: "New request", updates }) as typeof fetch,
    });
    assert.equal(status.done, true);
    assert.deepEqual(updates[0], {
      data: { custom_fields: { "field-account": "happy.panda2222" } },
    });
    assert.deepEqual(updates[1], {
      data: { resource_subtype: "custom", custom_type_status_option: "s-eval" },
    });
    const fields = (updates[2] as { data: { custom_fields: Record<string, string> } }).data.custom_fields;
    assert.equal(fields["field-account"], "happy.panda2222");
    assert.equal(fields["field-code"], "261856");
    assert.equal(fields["field-status"], undefined);
    assert.deepEqual(updates[3], {
      data: { resource_subtype: "custom", custom_type_status_option: "s-implemented" },
    });
    assert.equal(fields["field-drive"], "opt-done");
  });

  it("finishes an Evaluation task from the saved account email when this server has no job", async () => {
    const email = "happy.panda2222@testmail.identitysoon.com";
    const { accounts, routes } = rememberedAccounts();
    accounts.push({
      id: "acct-1",
      nativeIdentity: email,
      identityId: "ident-1",
      attributes: { "e-mail": email, givenName: "Maya", familyName: "Chen" },
    });
    const { client } = fakeTenant({ ...READY_ROUTES, ...routes });
    const status = await resumeAsanaTask(TASK_GID, {
      token: "asana-token",
      client,
      store: memoryStore(),
      projectGid: "project-1",
      desk: testDesk(),
      fetchImpl: asanaFetch([], { taskType: "Evaluation", accountEmail: email }) as typeof fetch,
    });
    assert.equal(status?.done, true);
    assert.equal(status?.email, email);
  });

  it("recovers every account of a multi-account task when this server has no job", async () => {
    const first = "happy.panda2222@testmail.identitysoon.com";
    const second = "brave.otter3333@testmail.identitysoon.com";
    const { accounts, routes } = rememberedAccounts();
    for (const [index, email] of [first, second].entries()) {
      accounts.push({
        id: `acct-${index + 1}`,
        nativeIdentity: email,
        identityId: `ident-${index + 1}`,
        attributes: { "e-mail": email, givenName: "Test", familyName: "Drive" },
      });
    }
    const secondIdentity = {
      "GET /identities/v1/ident-2": () => ({
        id: "ident-2",
        alias: "brave.otter3333",
        lifecycleState: { stateName: "active" },
      }),
      'GET /accounts/v1?filters=identityId eq "ident-2" and sourceId eq "src-idn"': () => [
        { id: "idn-2", disabled: false },
      ],
      ...LEVEL_ROUTE,
      "GET /auth-users/v1/ident-2": () => ({ id: "ident-2", capabilities: ["idn:saf-read-only-admin", SOURCE_READ_ONLY_LEVEL_ID] }),
    };
    const { client } = fakeTenant({ ...READY_ROUTES, ...secondIdentity, ...routes });
    const store = memoryStore();
    const status = await resumeAsanaTask(TASK_GID, {
      token: "asana-token",
      client,
      store,
      projectGid: "project-1",
      desk: testDesk(),
      fetchImpl: asanaFetch([], {
        taskType: "Evaluation",
        accountEmail: `${first}, ${second}`,
      }) as typeof fetch,
    });
    assert.equal(status?.done, true);
    const job = (await store.load())[0];
    assert.equal(job?.user.email, first);
    assert.deepEqual(job?.companions?.map((slot) => slot.user.email), [second]);
    assert.equal(job?.companions?.[0]?.activated, true);
  });

  it("recovers new short-named accounts, and old email-named ones beside them", async () => {
    const newName = "happy.panda2222";
    const oldEmail = "brave.otter3333@testmail.identitysoon.com";
    const { accounts, routes } = rememberedAccounts();
    accounts.push({
      id: "acct-1",
      nativeIdentity: newName,
      identityId: "ident-1",
      attributes: { id: newName, "e-mail": `${newName}@testmail.identitysoon.com`, givenName: "Test", familyName: "Drive" },
    });
    accounts.push({
      id: "acct-2",
      nativeIdentity: oldEmail,
      identityId: "ident-2",
      attributes: { "e-mail": oldEmail, givenName: "Test", familyName: "Drive" },
    });
    const { client } = fakeTenant({ ...READY_ROUTES, ...routes });
    const store = memoryStore();
    const status = await resumeAsanaTask(TASK_GID, {
      token: "asana-token",
      client,
      store,
      projectGid: "project-1",
      desk: testDesk(),
      fetchImpl: asanaFetch([], {
        taskType: "Evaluation",
        accountEmail: `${newName}, ${oldEmail}`,
      }) as typeof fetch,
    });
    assert.equal(status?.done, true);
    const job = (await store.load())[0];
    assert.equal(job?.user.id, newName);
    assert.equal(job?.user.email, `${newName}@testmail.identitysoon.com`);
    assert.equal(job?.username, newName);
    assert.equal(job?.companions?.[0]?.user.id, oldEmail);
    // The older account is named with its email, so that is what it signs in with.
    assert.equal(job?.companions?.[0]?.username, oldEmail);
  });

  it("moves every account forward on each pass and says how many are ready", async () => {
    const first = "happy.panda2222@testmail.identitysoon.com";
    const second = "brave.otter3333@testmail.identitysoon.com";
    const { accounts, routes } = rememberedAccounts();
    accounts.push({
      id: "acct-1",
      nativeIdentity: first,
      identityId: "ident-1",
      attributes: { "e-mail": first, givenName: "Test", familyName: "Drive" },
    });
    // The second identity has not been created yet.
    accounts.push({
      id: "acct-2",
      nativeIdentity: second,
      identityId: null,
      attributes: { "e-mail": second, givenName: "Test", familyName: "Drive" },
    });
    const { client } = fakeTenant({ ...READY_ROUTES, ...routes });
    const store = memoryStore();
    const status = await resumeAsanaTask(TASK_GID, {
      token: "asana-token",
      client,
      store,
      projectGid: "project-1",
      desk: testDesk(),
      fetchImpl: asanaFetch([], {
        taskType: "Evaluation",
        accountEmail: `${first}, ${second}`,
      }) as typeof fetch,
    });
    assert.equal(status?.done, false);
    assert.match(status?.detail ?? "", /1 of 2 accounts ready\./);
    const job = (await store.load())[0];
    assert.equal(job?.activated, true);
    assert.equal(job?.companions?.[0]?.activated, undefined);
    assert.equal(job?.resetCode, undefined);
  });

  it("chooses the status field that contains New request, Evaluation, and Approved", () => {
    const fields = FIELD_SETTINGS.map((setting) => setting.custom_field) as AsanaCustomField[];
    assert.equal(statusField(fields, testDesk())?.gid, "field-status");
    assert.equal(fieldByName(fields, "Sandbox account")?.gid, "field-account");
  });

  it("hides the Asana token and SailPoint secret", async () => {
    const file = `${process.cwd()}/data/asana-desk-test-${process.pid}.json`;
    const saved = await saveAsanaDesk(
      { ...testDesk(), clientId: "desk-client", asanaToken: "asana-secret", clientSecret: "sail-secret" },
      file,
    );
    const view = asanaDeskPublic(saved);
    assert.equal(view.asanaTokenSet, true);
    assert.equal("asanaToken" in view, false);
    assert.equal("clientSecret" in view, false);
    assert.equal("tenant" in view, false);
    assert.equal(tenantLink(saved), "https://beta-25503.identitynow-demo.com");
    fs.unlinkSync(file);
  });

  it("refuses to save the back desk when the tenant link field is blank", async () => {
    const file = `${process.cwd()}/data/asana-desk-missing-${process.pid}.json`;
    await assert.rejects(
      () =>
        saveAsanaDesk(
          {
            ...testDesk(),
            clientId: "desk-client",
            tenantLinkField: "",
            asanaToken: "asana-secret",
            clientSecret: "sail-secret",
          },
          file,
        ),
      /Tenant link field/,
    );
    assert.equal(fs.existsSync(file), false);
  });

  it("refuses to save the back desk on a deployed server without the table", async () => {
    const file = `${process.cwd()}/data/asana-desk-deployed-${process.pid}.json`;
    const savedRuntime = process.env.AWS_EXECUTION_ENV;
    const savedTable = process.env.SAF_POC_TABLE_NAME;
    process.env.AWS_EXECUTION_ENV = "AWS_Lambda_nodejs20.x";
    delete process.env.SAF_POC_TABLE_NAME;
    try {
      await assert.rejects(
        () =>
          saveAsanaDesk({
            ...testDesk(),
            asanaToken: "asana-secret",
            clientSecret: "sail-secret",
          }, file),
        /SAF_POC_TABLE_NAME/,
      );
      assert.equal(fs.existsSync(file), false);
      assert.deepEqual(deskStorage(), { storage: "local", storedAt: "" });
    } finally {
      restoreEnv("AWS_EXECUTION_ENV", savedRuntime);
      restoreEnv("SAF_POC_TABLE_NAME", savedTable);
    }
  });

  it("surfaces a DynamoDB read error instead of returning a blank desk", async () => {
    const file = `${process.cwd()}/data/asana-desk-read-error-${process.pid}.json`;
    const failing: SafPocStore = {
      get: async () => {
        throw new Error("AccessDeniedException: not authorized to perform dynamodb:GetItem");
      },
      put: async () => undefined,
      create: async () => true,
      delete: async () => undefined,
      list: async () => [],
    };
    await assert.rejects(() => loadAsanaDesk(file, failing), /AccessDeniedException/);
  });

  it("reports local storage when no table is configured", () => {
    const savedTable = process.env.SAF_POC_TABLE_NAME;
    delete process.env.SAF_POC_TABLE_NAME;
    try {
      assert.deepEqual(deskStorage(), { storage: "local", storedAt: "" });
    } finally {
      restoreEnv("SAF_POC_TABLE_NAME", savedTable);
    }
  });

  it("reads a saved back desk from the shared store when this server has no file", async () => {
    const local = `${process.cwd()}/data/asana-desk-local-${process.pid}.json`;
    const sharedFile = `${process.cwd()}/data/asana-desk-shared-${process.pid}.json`;
    const shared = createFileStore(sharedFile);
    const saved = await saveAsanaDesk(
      { ...testDesk(), asanaToken: "asana-secret", clientSecret: "sail-secret" },
      local,
      shared,
    );
    fs.unlinkSync(local);
    const loaded = await loadAsanaDesk(local, shared);
    assert.equal(loaded.asanaToken, saved.asanaToken);
    assert.equal(loaded.tenantLinkField, "Tenant link");
    assert.equal("tenant" in loaded, false);
    assert.equal(fs.existsSync(local), false);
    fs.unlinkSync(sharedFile);
  });

  it("appends the account to the existing task description", async () => {
    const updates: unknown[] = [];
    const { routes } = rememberedAccounts();
    const { client } = fakeTenant({ ...READY_ROUTES, ...routes });
    const existing = "sailpoint.enterprise.slack.com/archives/C0\nSlack User ID: U0AUACHKTDF";
    await acceptAsanaTask(TASK_GID, {
      token: "asana-token",
      client,
      store: memoryStore(),
      projectGid: "project-1",
      desk: testDesk(),
      random: () => 0,
      fetchImpl: asanaFetch([], { updates, notes: existing }) as typeof fetch,
    });
    const saved = updates.find((update) => {
      const notes = (update as { data?: { notes?: string } }).data?.notes ?? "";
      return notes.includes("FULFILLMENT DETAILS");
    }) as { data: { notes: string } };
    assert.equal(
      saved.data.notes,
      `${existing}
--- FULFILLMENT DETAILS ---
STATUS: APPROVED
TENANT_LINK: https://beta-25503.identitynow-demo.com
SANDBOX_ACCOUNT: happy.panda2222
INITIAL_PASSWORD: 261856
--- END FULFILLMENT DETAILS ---
--- CUSTOMER EMAILS ---
CUSTOMER_EMAIL: none (SANDBOX_ACCOUNT: happy.panda2222)
--- END CUSTOMER EMAILS ---
`,
    );
    assert.equal(saved.data.notes.split("--- FULFILLMENT DETAILS ---").length, 2);
  });

  it("replaces an existing fulfillment block instead of appending a second one", async () => {
    const updates: unknown[] = [];
    const { client } = fakeTenant({
      ...READY_ROUTES,
      ...WAITING_ACCOUNT,
    });
    const job = waitingJob();
    const existing = `Slack User ID: U0AUACHKTDF
--- FULFILLMENT DETAILS ---
TENANT_LINK: https://old.example
SANDBOX_ACCOUNT: old@testmail.identitysoon.com
INITIAL_PASSWORD: 000000
`;
    const [status] = await tickAsanaAccounts({
      token: "asana-token",
      client,
      store: memoryStore([job]),
      projectGid: "project-1",
      desk: testDesk(),
      fetchImpl: asanaFetch([], { updates, notes: existing }) as typeof fetch,
    });
    assert.equal(status?.done, true);
    const notes = (updates[0] as { data: { notes: string } }).data.notes;
    assert.equal(
      notes,
      `Slack User ID: U0AUACHKTDF
--- FULFILLMENT DETAILS ---
STATUS: APPROVED
TENANT_LINK: https://beta-25503.identitynow-demo.com
SANDBOX_ACCOUNT: luis.stone
INITIAL_PASSWORD: 261856
--- END FULFILLMENT DETAILS ---
--- CUSTOMER EMAILS ---
CUSTOMER_EMAIL: none (SANDBOX_ACCOUNT: luis.stone)
--- END CUSTOMER EMAILS ---
`,
    );
    assert.equal(notes.split("--- FULFILLMENT DETAILS ---").length, 2);
  });

  it("looks up every tenant account only now and then, not on each poll", async () => {
    resetAsanaDiscovery();
    const { client, calls } = fakeTenant(READY_ROUTES);
    const options = {
      token: "asana-token",
      client,
      store: memoryStore(),
      projectGid: "project-1",
      desk: testDesk(),
      fetchImpl: asanaFetch([]) as typeof fetch,
    };
    await finishPendingAsanaAccounts(options);
    const afterFirst = calls.length;
    assert.ok(afterFirst > 0);
    await finishPendingAsanaAccounts(options);
    await finishPendingAsanaAccounts(options);
    assert.equal(calls.length, afterFirst);
    resetAsanaDiscovery();
  });

  it("explains a Cloudflare block instead of pasting its web page", () => {
    const page = `<!DOCTYPE html>
<!--[if lt IE 7]> <html class="no-js ie6 oldie" lang="en-US"> <![endif]-->
<head>
<title>Attention Required! | Cloudflare</title>
<meta charset="UTF-8" />
<h1><span data-translate="error">Error</span> <span class="cf-error-code">1020</span></h1>
<div class="cf-footer-item">Ray ID: <code>8d1f2a3b4c5d6e7f</code></div>`;
    const error = new SailPointApiError(403, page, "POST /accounts/v1");
    assert.match(error.message, /HTTP 403 for POST \/accounts\/v1/);
    assert.match(error.message, /Cloudflare blocked the request \("Attention Required! \| Cloudflare"\) \(error 1020, Ray ID 8d1f2a3b4c5d6e7f\)/);
    assert.equal(error.message.includes("<!DOCTYPE"), false);
    assert.equal(error.message.includes("<html"), false);
    const plain = new SailPointApiError(403, '{"message":"no valid identityId"}');
    assert.match(plain.message, /no valid identityId/);
  });

  it("does not create an account or comment when the tenant link field is blank", async () => {
    const stories: unknown[] = [];
    const { client, calls } = fakeTenant(READY_ROUTES);
    const status = await acceptAsanaTask(TASK_GID, {
      token: "asana-token",
      client,
      store: memoryStore(),
      projectGid: "project-1",
      desk: { ...testDesk(), tenantLinkField: "" },
      fetchImpl: asanaFetch(stories) as typeof fetch,
    });
    assert.equal(status.done, false);
    assert.equal(status.failed, false);
    assert.match(status.detail, /Tenant link field/);
    assert.equal(stories.length, 0);
    assert.equal(calls.filter((call) => call.method === "POST" && call.path === "/accounts/v1").length, 0);
  });

  it("leaves a task alone on a server whose back desk is incomplete", async () => {
    const updates: unknown[] = [];
    const stories: unknown[] = [];
    const { client, calls } = fakeTenant({ ...READY_ROUTES, ...WAITING_ACCOUNT });
    const job = waitingJob();
    const store = memoryStore([job]);
    const options = {
      token: "asana-token",
      client,
      store,
      projectGid: "project-1",
      desk: { ...testDesk(), tenantLinkField: "" },
      fetchImpl: asanaFetch(stories, { updates }) as typeof fetch,
    };
    const resumed = await resumeAsanaTask(TASK_GID, options);
    const ticked = await tickAsanaAccounts(options);
    assert.equal(resumed?.failed, false);
    assert.equal(resumed?.done, false);
    assert.match(resumed?.detail ?? "", /Tenant link field/);
    assert.deepEqual(ticked, []);
    assert.equal(stories.length, 0);
    assert.equal(updates.length, 0);
    assert.equal(calls.filter((call) => call.path.includes("generate-password-reset-token")).length, 0);
    assert.equal((await store.load())[0]?.failed, undefined);
    assert.equal((await store.load())[0]?.resetCode, undefined);
  });

  it("does not decline a finished task when two runs advance it at the same time", async () => {
    const updates: unknown[] = [];
    let codes = 0;
    const { client } = fakeTenant({
      ...READY_ROUTES,
      ...WAITING_ACCOUNT,
      "POST /v2025/generate-password-reset-token/digit": () => {
        codes += 1;
        return codes === 1
          ? { digitToken: "261856", requestId: "req-1" }
          : { __httpStatus: 409, message: "A reset code already exists." };
      },
    });
    const job = waitingJob();
    const store = memoryStore([job]);
    const options = {
      token: "asana-token",
      client,
      store,
      projectGid: "project-1",
      desk: testDesk(),
      fetchImpl: asanaFetch([], { updates }) as typeof fetch,
    };
    const [first, second] = await Promise.all([tickAsanaAccounts(options), tickAsanaAccounts(options)]);
    assert.equal(codes, 1);
    assert.equal(first[0]?.failed, false);
    assert.equal(second[0]?.failed, false);
    assert.equal(second[0]?.done, true);
    assert.equal((await store.load())[0]?.failed, undefined);
    assert.equal((await store.load())[0]?.commented, true);
    assert.equal(
      updates.some((update) => JSON.stringify(update).includes("opt-declined")),
      false,
    );
  });

  it("does not decline a task that is already Implemented", async () => {
    const updates: unknown[] = [];
    const stories: unknown[] = [];
    const { client } = fakeTenant({
      ...READY_ROUTES,
      ...WAITING_ACCOUNT,
      "POST /v2025/generate-password-reset-token/digit": () => ({
        __httpStatus: 409,
        message: "A reset code already exists.",
      }),
    });
    const job = waitingJob();
    const [status] = await tickAsanaAccounts({
      token: "asana-token",
      client,
      store: memoryStore([job]),
      projectGid: "project-1",
      desk: testDesk(),
      fetchImpl: asanaFetch(stories, { updates, taskType: "Implemented" }) as typeof fetch,
    });
    assert.equal(status?.failed, false);
    assert.equal(status?.done, true);
    assert.equal(stories.length, 0);
    assert.equal(updates.length, 0);
  });

  it("starts a new account when a declined task returns to New request", async () => {
    const { routes } = rememberedAccounts();
    const { client, calls } = fakeTenant({ ...READY_ROUTES, ...routes });
    const failed = waitingJob();
    failed.failed = true;
    failed.commented = true;
    const status = await acceptAsanaTask(TASK_GID, {
      token: "asana-token",
      client,
      store: memoryStore([failed]),
      projectGid: "project-1",
      desk: testDesk(),
      random: () => 0,
      fetchImpl: asanaFetch([]) as typeof fetch,
    });
    assert.equal(status.failed, false);
    assert.equal(status.email, "happy.panda2222@testmail.identitysoon.com");
    assert.equal(calls.filter((call) => call.method === "POST" && call.path === "/accounts/v1").length, 1);
  });
});

describe("Asana intake: MNDA and up to three emails", () => {
  const withIntake = (extra: string) => `${SLACK_NOTES}\n${extra}`;

  it("reads the MNDA answer and counts each distinct valid contact email", () => {
    assert.deepEqual(intakeFromNotes("MNDA Signed?: Yes\nMain Contact Email(s): a.one@example.com"), {
      mndaSigned: true,
      emailCount: 1,
      requestType: null,
    });
    assert.equal(intakeFromNotes("MNDA Signed?: No").mndaSigned, false);
    assert.equal(intakeFromNotes("Requester: Mo").mndaSigned, null);
    assert.equal(intakeFromNotes("Requester: Mo").emailCount, 0);
    assert.equal(
      intakeFromNotes("Main Contact Email(s): A.One@example.com; b.two@example.com, a.one@example.com not-an-email")
        .emailCount,
      2,
    );
  });

  it("declines an unsigned MNDA before any account is created, with the resubmit reason", async () => {
    const stories: unknown[] = [];
    const updates: unknown[] = [];
    const { routes, accounts } = rememberedAccounts();
    const { client } = fakeTenant({ ...READY_ROUTES, ...routes });
    const slack = slackFetch();
    const result = await acceptAsanaTask(TASK_GID, {
      token: "asana-token",
      client,
      store: memoryStore(),
      projectGid: "project-1",
      desk: testDesk(),
      fetchImpl: asanaFetch(stories, {
        updates,
        notes: withIntake(
          "MNDA Signed?: No\nMain Contact Email(s): a.one@example.com\nSlack Thread TS: https://sailpoint.slack.com/archives/C0CFXQTLT6Y/p1796929610958219",
        ),
      }) as typeof fetch,
      random: () => 0,
      slack: slack.options,
    });
    assert.equal(result.accepted, false);
    assert.equal(result.failed, true);
    assert.equal(result.detail, MNDA_NOT_SIGNED_REASON);
    assert.equal(accounts.length, 0);
    assert.match(String(slack.calls.find((call) => call.method === "chat.postMessage")?.body.text), /Reason: MNDA not signed\./);
  });

  it("declines a request with more than three customer emails", async () => {
    const stories: unknown[] = [];
    const { routes, accounts } = rememberedAccounts();
    const { client } = fakeTenant({ ...READY_ROUTES, ...routes });
    const slack = slackFetch();
    const result = await acceptAsanaTask(TASK_GID, {
      token: "asana-token",
      client,
      store: memoryStore(),
      projectGid: "project-1",
      desk: testDesk(),
      fetchImpl: asanaFetch(stories, {
        notes: withIntake(
          "MNDA Signed?: Yes\nMain Contact Email(s): a.one@example.com, b.two@example.com, c.three@example.com, d.four@example.com",
        ),
      }) as typeof fetch,
      random: () => 0,
      slack: slack.options,
    });
    assert.equal(result.failed, true);
    assert.equal(result.detail, TOO_MANY_EMAILS_REASON);
    assert.equal(accounts.length, 0);
  });

  it("provisions one account per email and sends one DM per account", async () => {
    const stories: unknown[] = [];
    const updates: unknown[] = [];
    const { routes, accounts } = rememberedAccounts();
    const { client } = fakeTenant({ ...READY_ROUTES, ...routes });
    const slack = slackFetch();
    const expiry = memoryExpiryStore();
    // The first account draws the same names as before; the companion draws a different pair.
    let draws = 0;
    const result = await acceptAsanaTask(TASK_GID, {
      token: "asana-token",
      client,
      store: memoryStore(),
      projectGid: "project-1",
      desk: testDesk(),
      fetchImpl: asanaFetch(stories, {
        updates,
        notes: withIntake("MNDA Signed?: Yes\nMain Contact Email(s): a.one@example.com, b.two@example.com"),
      }) as typeof fetch,
      random: () => (draws++ < 6 ? 0 : 0.5),
      slack: slack.options,
      expiry,
    });
    assert.equal(result.done, true);
    assert.equal(accounts.length, 2);
    // The account name is the short username. The email stays in the e-mail attribute.
    const names = accounts.map((row) => String(row.nativeIdentity));
    const emails = accounts.map((row) => (row.attributes as { "e-mail": string })["e-mail"]);
    assert.equal(names[0], "happy.panda2222");
    assert.equal(emails[0], "happy.panda2222@testmail.identitysoon.com");
    assert.notEqual(names[1], names[0]);
    assert.ok(names.every((name) => !name.includes("@")));

    // One DM per account. Each names its own username and email, and none carries a button or block.
    const dms = slack.calls.filter((call) => call.method === "chat.postMessage");
    assert.equal(dms.length, 2);
    const [first, second] = dms.map((dm) => String(dm.body.text));
    assert.ok(first?.includes(`\`${names[0]}\``));
    assert.ok(second?.includes(`\`${names[1]}\``));
    assert.ok(!first?.includes(String(names[1])));
    assert.ok(!second?.includes(String(names[0])));
    assert.ok(first?.includes("Customer email: a.one@example.com"));
    assert.ok(second?.includes("Customer email: b.two@example.com"));
    assert.ok(dms.every((dm) => Array.isArray(dm.body.blocks)));

    const notesUpdate = updates.find((update) => (update as { data: { notes?: string } }).data.notes !== undefined) as {
      data: { notes: string };
    };
    assert.match(notesUpdate.data.notes, new RegExp(`SANDBOX_ACCOUNT: ${names[0]!.replace(/\./g, "\\.")}\\n`));
    assert.ok(notesUpdate.data.notes.includes(`SANDBOX_ACCOUNT: ${names[1]}`));
    assert.equal((notesUpdate.data.notes.match(/INITIAL_PASSWORD:/g) ?? []).length, 2);
    // The mapping pairs each email with its account, in account order.
    assert.ok(notesUpdate.data.notes.includes(`CUSTOMER_EMAIL: a.one@example.com (SANDBOX_ACCOUNT: ${names[0]})`));
    assert.ok(notesUpdate.data.notes.includes(`CUSTOMER_EMAIL: b.two@example.com (SANDBOX_ACCOUNT: ${names[1]})`));
    assert.ok(JSON.stringify(updates).includes(`${names[0]}, ${names[1]}`));

    const record = expiry.rows.get("READONLY_EXPIRY#" + TASK_GID) as {
      accounts: Array<{ account: string }>;
    };
    assert.deepEqual(record.accounts.map((entry) => entry.account), names);
  });

  it("stops after the first failed DM and says how many were sent", async () => {
    const stories: unknown[] = [];
    const updates: unknown[] = [];
    const { routes } = rememberedAccounts();
    const { client } = fakeTenant({ ...READY_ROUTES, ...routes });
    const posts: string[] = [];
    // The first DM is accepted; the second is refused by Slack.
    const slackFake = (async (url: string | URL | Request, init?: RequestInit) => {
      const method = String(url).split("/").pop() ?? "";
      if (method === "conversations.open") {
        return Response.json({ ok: true, channel: { id: "D0001" } });
      }
      posts.push(String(JSON.parse(String(init?.body)).text));
      return Response.json(posts.length === 1 ? { ok: true, channel: "D0001" } : { ok: false, error: "channel_not_found" });
    }) as typeof fetch;
    let draws = 0;
    const result = await acceptAsanaTask(TASK_GID, {
      token: "asana-token",
      client,
      store: memoryStore(),
      projectGid: "project-1",
      desk: testDesk(),
      fetchImpl: asanaFetch(stories, {
        updates,
        notes: withIntake("MNDA Signed?: Yes\nMain Contact Email(s): a.one@example.com, b.two@example.com"),
      }) as typeof fetch,
      random: () => (draws++ < 6 ? 0 : 0.5),
      slack: {
        token: "xoxb-test-token",
        fetchImpl: slackFake,
        sleep: async () => {},
        now: () => Date.parse("2026-12-01T10:00:00.000Z"),
      },
      expiry: memoryExpiryStore(),
    });
    assert.equal(result.dmSent, false);
    assert.match(result.dmDetail ?? "", /^1 of 2 DMs sent\. /);
    assert.equal(posts.length, 2);
    assert.match(posts[0] ?? "", /a\.one@example\.com/);
    assert.match(posts[1] ?? "", /b\.two@example\.com/);
    assert.match(JSON.stringify(stories), /was not delivered/);
  });
});

describe("Customer emails and name in the task notes", () => {
  it("reads the contact emails in order, without duplicates or invalid entries", () => {
    assert.deepEqual(
      contactEmailsFromNotes("Main Contact Email(s): B@x.test, a@x.test; b@x.test, not-an-email"),
      ["b@x.test", "a@x.test"],
    );
    assert.deepEqual(contactEmailsFromNotes("Slack User ID: U0AUACHKTDF"), []);
  });

  it("reads the customer name from the intake line", () => {
    assert.equal(customerNameFromNotes("Prospect/Customer: Acme Corp\nSFDC Opportunity Link: x"), "Acme Corp");
    assert.equal(customerNameFromNotes("Slack User ID: U0AUACHKTDF"), "");
  });

  it("writes one mapping line per account and reads it back in account order", () => {
    const notes = withCustomerEmailBlock("Slack User ID: U0AUACHKTDF", [
      { email: "a.one@x.test", username: "happy.panda2222" },
      { email: "", username: "luis.stone" },
    ]);
    assert.equal(
      notes,
      `Slack User ID: U0AUACHKTDF
--- CUSTOMER EMAILS ---
CUSTOMER_EMAIL: a.one@x.test (SANDBOX_ACCOUNT: happy.panda2222)
CUSTOMER_EMAIL: none (SANDBOX_ACCOUNT: luis.stone)
--- END CUSTOMER EMAILS ---
`,
    );
    assert.deepEqual(customerEmailsFor(notes), ["a.one@x.test", ""]);
  });

  it("replaces the mapping on a second write instead of adding another", () => {
    const first = withCustomerEmailBlock("Slack User ID: U0AUACHKTDF", [{ email: "a@x.test", username: "one" }]);
    const second = withCustomerEmailBlock(first, [{ email: "b@x.test", username: "one" }]);
    assert.equal(second.split("--- CUSTOMER EMAILS ---").length, 2);
    assert.deepEqual(customerEmailsFor(second), ["b@x.test"]);
  });

  it("maps each sandbox account to its email, and leaves out accounts with none", () => {
    const notes = withCustomerEmailBlock("Slack User ID: U0AUACHKTDF", [
      { email: "Buyer@Acme.example", username: "Happy.Panda2222" },
      { email: "", username: "luis.stone" },
    ]);
    assert.deepEqual(customerEmailMapFromNotes(notes), { "happy.panda2222": "Buyer@Acme.example" });
    assert.deepEqual(customerEmailMapFromNotes("Slack User ID: U0AUACHKTDF"), {});
  });

  it("uses the written mapping over a later edit to the contact line", () => {
    const notes = withCustomerEmailBlock("Main Contact Email(s): a@x.test, b@x.test", [
      { email: "a@x.test", username: "one" },
      { email: "b@x.test", username: "two" },
    ]);
    const edited = notes.replace("a@x.test, b@x.test", "c@x.test");
    assert.deepEqual(customerEmailsFor(edited), ["a@x.test", "b@x.test"]);
  });
});

describe("Expiry task context from Asana", () => {
  // Asana returns only the fields that opt_fields asks for, so notes are missing unless requested.
  const NOTES = `Prospect/Customer: Acme Corp\n${withCustomerEmailBlock("Slack User ID: U0AUACHKTDF", [
    { email: "buyer@acme.example", username: "happy.panda2222" },
  ])}`;

  function asanaTaskFetch(notes: string | null) {
    const requests: string[] = [];
    const fetchImpl = (async (url: string | URL | Request) => {
      const target = new URL(String(url));
      if (!target.pathname.endsWith(`/tasks/${TASK_GID}`)) {
        return new Response("unexpected", { status: 404 });
      }
      requests.push(target.searchParams.get("opt_fields") ?? "");
      const task: Record<string, unknown> = { name: "SAF Test Drive Request - Acme Corp" };
      if (notes !== null && target.searchParams.get("opt_fields")?.split(",").includes("notes")) {
        task.notes = notes;
      }
      return Response.json({ data: task });
    }) as typeof fetch;
    return { fetchImpl, requests };
  }

  async function withWarnings<T>(run: () => Promise<T>): Promise<{ result: T; warnings: string[] }> {
    const original = console.warn;
    const warnings: string[] = [];
    console.warn = (message?: unknown) => {
      warnings.push(String(message));
    };
    try {
      return { result: await run(), warnings };
    } finally {
      console.warn = original;
    }
  }

  it("reads the customer name and account emails from the real task fetch", async () => {
    const { fetchImpl, requests } = asanaTaskFetch(NOTES);
    const context = await loadExpiryTaskContext(TASK_GID, {
      token: "asana-token",
      fetchImpl,
      desk: testDesk(),
    });
    assert.ok(requests[0]?.split(",").includes("notes"));
    assert.equal(context.customerName, "Acme Corp");
    assert.deepEqual(context.emailByAccount, { "happy.panda2222": "buyer@acme.example" });
  });

  it("logs a warning, and returns no name or emails, when the task has no notes", async () => {
    const { fetchImpl } = asanaTaskFetch(null);
    const { result, warnings } = await withWarnings(() =>
      loadExpiryTaskContext(TASK_GID, { token: "asana-token", fetchImpl, desk: testDesk() }),
    );
    assert.equal(result.customerName, "");
    assert.deepEqual(result.emailByAccount, {});
    assert.ok(warnings.some((line) => line.includes("expiry-context-no-notes")));
  });
});

function memoryExpiryStore() {
  const rows = new Map<string, unknown>();
  return {
    rows,
    async get<T>(key: string) {
      return (rows.get(key) as T | undefined) ?? null;
    },
    async put<T>(key: string, value: T) {
      rows.set(key, value);
    },
    async create<T>(key: string, value: T) {
      if (rows.has(key)) {
        return false;
      }
      rows.set(key, value);
      return true;
    },
    async delete(key: string) {
      rows.delete(key);
    },
    async list<T>(prefix: string) {
      return [...rows.entries()]
        .filter(([key]) => key.startsWith(prefix))
        .map(([key, value]) => ({ key, value: value as T, updatedAt: "" }));
    },
  };
}

describe("Asana Slack DM", () => {
  it("keeps the task Implemented and comments when Slack cannot deliver the DM", async () => {
    const stories: unknown[] = [];
    const updates: unknown[] = [];
    const { client } = fakeTenant({ ...READY_ROUTES, ...WAITING_ACCOUNT });
    const slack = slackFetch({ open: { ok: false, error: "user_not_found" } });
    const [status] = await tickAsanaAccounts({
      token: "asana-token",
      client,
      store: memoryStore([waitingJob()]),
      projectGid: "project-1",
      desk: testDesk(),
      fetchImpl: asanaFetch(stories, { updates, notes: SLACK_NOTES }) as typeof fetch,
      slack: slack.options,
    });
    assert.equal(status?.done, true);
    assert.equal(status?.failed, false);
    assert.equal(status?.dmSent, false);
    assert.match(status?.dmDetail ?? "", /does not know this user ID/);
    assert.deepEqual(updates.at(-1), { data: { custom_fields: { "field-status": "opt-implemented" } } });
    assert.equal(stories.length, 1);
    assert.match(JSON.stringify(stories[0]), /was not delivered/);
    assert.match(JSON.stringify(stories[0]), /Resend DM/);
  });

  it("does not send the DM again when the job is advanced after a send", async () => {
    const slack = slackFetch();
    const job = { ...waitingJob(), dmSentAt: "2026-12-01T10:00:00.000Z", resetCode: "261856" };
    const store = memoryStore([job]);
    const { client } = fakeTenant({ ...READY_ROUTES, ...WAITING_ACCOUNT });
    await tickAsanaAccounts({
      token: "asana-token",
      client,
      store,
      projectGid: "project-1",
      desk: testDesk(),
      fetchImpl: asanaFetch([], { notes: SLACK_NOTES }) as typeof fetch,
      slack: slack.options,
    });
    assert.equal(slack.calls.length, 0);
    assert.equal((await store.load())[0]?.commented, true);
  });

  it("sends a new code when the DM is resent, and the old code is not used", async () => {
    const stories: unknown[] = [];
    const updates: unknown[] = [];
    const { client, calls } = fakeTenant({
      "POST /v2025/generate-password-reset-token/digit": () => ({ digitToken: "482913" }),
    });
    const slack = slackFetch();
    const store = memoryStore([
      { ...waitingJob(), commented: true, processed: true, inviteSent: true, detail: "Invitation sent." },
    ]);
    const status = await resendAsanaDm(TASK_GID, {
      token: "asana-token",
      client,
      store,
      projectGid: "project-1",
      desk: testDesk(),
      fetchImpl: asanaFetch(stories, {
        updates,
        notes: `${SLACK_NOTES}\n--- FULFILLMENT DETAILS ---\nSTATUS: APPROVED\nINITIAL_PASSWORD: 261856\n--- END FULFILLMENT DETAILS ---`,
      }) as typeof fetch,
      slack: slack.options,
    });
    assert.equal(calls.filter((call) => call.path.includes("generate-password-reset-token")).length, 1);
    assert.equal(status.dmSent, true);
    assert.equal(status.done, true);
    assert.equal(status.failed, false);
    const codeUpdate = updates.find((update) =>
      Boolean((update as { data?: { custom_fields?: Record<string, string> } }).data?.custom_fields?.["field-code"]),
    ) as { data: { custom_fields: Record<string, string> } };
    assert.equal(codeUpdate.data.custom_fields["field-code"], "482913");
    const notesUpdate = updates.find((update) =>
      Boolean((update as { data?: { notes?: string } }).data?.notes),
    ) as { data: { notes: string } };
    assert.match(notesUpdate.data.notes, /^Slack User ID: U0AUACHKTDF\n--- FULFILLMENT DETAILS ---\nSTATUS: APPROVED\n/);
    assert.match(notesUpdate.data.notes, /INITIAL_PASSWORD: 482913/);
    assert.equal(slack.calls.map((call) => call.method).join(","), "conversations.open,chat.postMessage");
    assert.match(String(slack.calls[1]?.body.text), /`482913`/);
    assert.doesNotMatch(String(slack.calls[1]?.body.text), /261856/);
    const saved = (await store.load())[0];
    assert.equal(saved?.resetCode, "");
    assert.ok(saved?.dmSentAt);
    assert.match(JSON.stringify(stories[0]), /sent to the requester by Slack DM/);
  });

  it("refuses to resend the DM for a declined task", async () => {
    const { client } = fakeTenant({});
    await assert.rejects(
      resendAsanaDm(TASK_GID, {
        token: "asana-token",
        client,
        store: memoryStore([{ ...waitingJob(), commented: true, failed: true, detail: "Declined." }]),
        projectGid: "project-1",
        desk: testDesk(),
        fetchImpl: asanaFetch([]) as typeof fetch,
        slack: slackFetch().options,
      }),
      /was declined/,
    );
  });

  it("refuses to resend the DM while the account is still being set up", async () => {
    const { client } = fakeTenant({});
    await assert.rejects(
      resendAsanaDm(TASK_GID, {
        token: "asana-token",
        client,
        store: memoryStore([waitingJob()]),
        projectGid: "project-1",
        desk: testDesk(),
        fetchImpl: asanaFetch([]) as typeof fetch,
        slack: slackFetch().options,
      }),
      /still being set up/,
    );
  });
});

describe("Asana decline notice", () => {
  const refused = {
    "POST /v2025/generate-password-reset-token/digit": () => ({
      __httpStatus: 403,
      message: "Digit token password reset is disabled.",
    }),
  };

  it("keeps the task Declined and comments when the decline cannot be posted in the thread", async () => {
    const stories: unknown[] = [];
    const updates: unknown[] = [];
    const { client } = fakeTenant({ ...READY_ROUTES, ...WAITING_ACCOUNT, ...refused });
    const slack = slackFetch({ post: { ok: false, error: "channel_not_found" } });
    const [status] = await tickAsanaAccounts({
      token: "asana-token",
      client,
      store: memoryStore([waitingJob()]),
      projectGid: "project-1",
      desk: testDesk(),
      fetchImpl: asanaFetch(stories, { updates, notes: SLACK_NOTES_IN_THREAD }) as typeof fetch,
      slack: slack.options,
    });
    assert.equal(status?.failed, true);
    assert.deepEqual(updates.at(-1), { data: { custom_fields: { "field-status": "opt-declined" } } });
    assert.equal(stories.length, 2);
    assert.match(JSON.stringify(stories[1]), /decline notice was not posted in Slack/);
  });

  it("does not send a decline DM when the task could not be set to Declined", async () => {
    const stories: unknown[] = [];
    const { client } = fakeTenant({ ...READY_ROUTES, ...WAITING_ACCOUNT, ...refused });
    const slack = slackFetch();
    const base = asanaFetch(stories, { notes: SLACK_NOTES });
    const noStatusWrite: typeof fetch = async (url, init) => {
      const writesStatus =
        (init?.method ?? "GET") === "PUT" && String(init?.body ?? "").includes("opt-declined");
      return writesStatus ? new Response("no", { status: 500 }) : base(url, init);
    };
    await tickAsanaAccounts({
      token: "asana-token",
      client,
      store: memoryStore([waitingJob()]),
      projectGid: "project-1",
      desk: testDesk(),
      fetchImpl: noStatusWrite,
      slack: slack.options,
    });
    assert.equal(slack.calls.length, 0);
  });

  it("posts the decline in the thread for a failure reported outside the job", async () => {
    const slack = slackFetch();
    const stories: unknown[] = [];
    const result = await notifyDeclinedTask(TASK_GID, "SailPoint API returned HTTP 503 for POST /accounts/v1.", {
      token: "asana-token",
      desk: testDesk(),
      fetchImpl: asanaFetch(stories, { notes: SLACK_NOTES_IN_THREAD }) as typeof fetch,
      slack: slack.options,
    });
    assert.equal(result.status, "sent");
    assert.equal(slack.calls.length, 1);
    assert.match(String(slack.calls[0]?.body.text), /HTTP 503/);
    assert.equal(stories.length, 0);
  });

  it("sends no DM and no thread message when the task has no thread link, and notes it on the task", async () => {
    const slack = slackFetch();
    const stories: unknown[] = [];
    const result = await notifyDeclinedTask(TASK_GID, "No reason.", {
      token: "asana-token",
      desk: testDesk(),
      fetchImpl: asanaFetch(stories, { notes: SLACK_NOTES }) as typeof fetch,
      slack: slack.options,
    });
    assert.equal(result.status, "no_thread");
    assert.equal(slack.calls.length, 0);
    assert.match(JSON.stringify(stories[0]), /decline notice was not posted in Slack/);
  });

  it("notes on the task that a decline cannot be sent when there is no Slack User ID", async () => {
    const slack = slackFetch();
    const stories: unknown[] = [];
    const result = await notifyDeclinedTask(TASK_GID, "No reason.", {
      token: "asana-token",
      desk: testDesk(),
      fetchImpl: asanaFetch(stories, {
        notes: "Requester: Mo\nSlack Thread TS: https://sailpoint.slack.com/archives/C0CFXQTLT6Y/p1796929610958219",
      }) as typeof fetch,
      slack: slack.options,
    });
    assert.equal(result.status, "invalid_slack_user");
    assert.equal(slack.calls.length, 0);
    assert.match(JSON.stringify(stories[0]), /decline notice was not posted in Slack/);
  });
});

// One store shared by every server, as the DynamoDB table is in production.
function sharedClaims(): SafPocStore {
  const docs = new Map<string, unknown>();
  return {
    get: async <T>(key: string) => (docs.get(key) as T | undefined) ?? null,
    put: async <T>(key: string, value: T) => {
      docs.set(key, value);
    },
    create: async <T>(key: string, value: T) => {
      if (docs.has(key)) {
        return false;
      }
      docs.set(key, value);
      return true;
    },
    delete: async (key: string) => {
      docs.delete(key);
    },
    list: async () => [],
  };
}

describe("Asana one sender per task", () => {
  it("sends the DMs once when two servers load the job after its codes are saved", async () => {
    // Regression for duplicate DMs: the first-code claim is skipped once a code exists, so only
    // the send claim stops the second server.
    const claims = sharedClaims();
    const { client, calls } = fakeTenant({
      ...READY_ROUTES,
      ...WAITING_ACCOUNT,
      "POST /v2025/generate-password-reset-token/digit": () => ({ digitToken: "999999" }),
    });
    const slack = slackFetch();
    const saved = { ...waitingJob(), resetCode: "261856" };
    const first = memoryStore([saved]);
    const second = memoryStore([{ ...saved }]);
    const shared = {
      token: "asana-token",
      client,
      projectGid: "project-1",
      desk: testDesk(),
      fetchImpl: asanaFetch([], { notes: SLACK_NOTES }) as typeof fetch,
      slack: slack.options,
      claims,
    };
    await tickAsanaAccounts({ ...shared, store: first });
    await tickAsanaAccounts({ ...shared, store: second });
    assert.equal(slack.calls.filter((call) => call.method === "chat.postMessage").length, 1);
    assert.equal(calls.filter((call) => call.path.includes("generate-password-reset-token")).length, 0);
    assert.equal((await first.load())[0]?.commented, true);
    // The loser saves only its stop, so the codes and sent state it copied are not written back.
    const stopped = (await second.load())[0];
    assert.match(stopped?.detail ?? "", /Another server/);
    assert.equal(stopped?.dmSentAt, undefined);
  });

  it("does not issue a second code when a server loads a job part-way through issuing codes", async () => {
    // Regression: the first account already has its code, so the old gate was skipped and the
    // second server issued the code for the second account again.
    const claims = sharedClaims();
    const { client, calls } = fakeTenant({
      ...READY_ROUTES,
      ...WAITING_ACCOUNT,
      "POST /v2025/generate-password-reset-token/digit": () => ({ digitToken: "999999" }),
    });
    const slack = slackFetch();
    const base = waitingJob();
    const companion = {
      user: { ...base.user, id: "luis.second", email: "luis.second@example.com" },
      refs: base.refs,
      sailPointTaskId: null,
      processed: true,
      inviteSent: true,
      inviteError: null,
      attempt: 0,
      activated: true,
      identityId: "ident-2",
      username: "luis.second",
    };
    const saved = { ...base, resetCode: "261856", companions: [companion] };
    // Separate copies, as two servers would load them.
    const first = memoryStore([JSON.parse(JSON.stringify(saved))]);
    const second = memoryStore([JSON.parse(JSON.stringify(saved))]);
    const shared = {
      token: "asana-token",
      client,
      projectGid: "project-1",
      desk: testDesk(),
      fetchImpl: asanaFetch([], { notes: SLACK_NOTES }) as typeof fetch,
      slack: slack.options,
      claims,
    };
    await tickAsanaAccounts({ ...shared, store: first });
    await tickAsanaAccounts({ ...shared, store: second });
    // Only the first server issues the code for the second account.
    assert.equal(calls.filter((call) => call.path.includes("generate-password-reset-token")).length, 1);
    assert.equal(slack.calls.filter((call) => call.method === "chat.postMessage").length, 2);
  });

  it("lets Resend DM send again after a crash left the send claim behind", async () => {
    const claims = sharedClaims();
    await claims.create(`ASANA_DM_SENT#${TASK_GID}`, { claimedAt: "2026-12-01T10:00:00.000Z" });
    const stories: unknown[] = [];
    const updates: unknown[] = [];
    const { client } = fakeTenant({
      "POST /v2025/generate-password-reset-token/digit": () => ({ digitToken: "482913" }),
    });
    const slack = slackFetch();
    // The crashed server committed the job before it sent anything.
    const store = memoryStore([
      { ...waitingJob(), commented: true, processed: true, inviteSent: true, detail: "Implemented." },
    ]);
    const status = await resendAsanaDm(TASK_GID, {
      token: "asana-token",
      client,
      store,
      projectGid: "project-1",
      desk: testDesk(),
      fetchImpl: asanaFetch(stories, {
        updates,
        notes: `${SLACK_NOTES}\n--- FULFILLMENT DETAILS ---\nSTATUS: APPROVED\nINITIAL_PASSWORD: 261856\n--- END FULFILLMENT DETAILS ---`,
      }) as typeof fetch,
      slack: slack.options,
      claims,
    });
    assert.equal(status.dmSent, true);
    assert.equal(slack.calls.filter((call) => call.method === "chat.postMessage").length, 1);
    assert.equal(await claims.get(`ASANA_DM_SENT#${TASK_GID}`), null);
  });

  it("sends nothing and saves nothing when the send claim cannot be checked", async () => {
    const claims = {
      ...sharedClaims(),
      create: async () => {
        throw new Error("claims unavailable");
      },
    } as unknown as SafPocStore;
    const { client } = fakeTenant({ ...READY_ROUTES, ...WAITING_ACCOUNT });
    const slack = slackFetch();
    const store = memoryStore([{ ...waitingJob(), resetCode: "261856" }]);
    await tickAsanaAccounts({
      token: "asana-token",
      client,
      store,
      projectGid: "project-1",
      desk: testDesk(),
      fetchImpl: asanaFetch([], { notes: SLACK_NOTES }) as typeof fetch,
      slack: slack.options,
      claims,
    });
    assert.equal(slack.calls.length, 0);
    assert.equal((await store.load())[0]?.commented, false);
  });

  it("issues one code and sends one DM when two servers both find the same account", async () => {
    const claims = sharedClaims();
    const { client, calls } = fakeTenant({
      ...READY_ROUTES,
      ...WAITING_ACCOUNT,
      "POST /v2025/generate-password-reset-token/digit": () => ({ digitToken: "261856" }),
    });
    const slack = slackFetch();
    const first = memoryStore([waitingJob()]);
    const second = memoryStore([{ ...waitingJob(), createdAt: "2026-12-01T10:05:00.000Z" }]);
    const shared = {
      token: "asana-token",
      client,
      projectGid: "project-1",
      desk: testDesk(),
      fetchImpl: asanaFetch([], { notes: SLACK_NOTES }) as typeof fetch,
      slack: slack.options,
      claims,
    };
    await tickAsanaAccounts({ ...shared, store: first });
    await tickAsanaAccounts({ ...shared, store: second });
    assert.equal(calls.filter((call) => call.path.includes("generate-password-reset-token")).length, 1);
    assert.equal(slack.calls.filter((call) => call.method === "chat.postMessage").length, 1);
    const stopped = (await second.load())[0];
    assert.equal(stopped?.commented, true);
    assert.match(stopped?.detail ?? "", /Another server is handling this task/);
  });

  it("issues one code when two servers load the same job at the same createdAt", async () => {
    // Regression: the old owner check matched on createdAt, which both servers share.
    const claims = sharedClaims();
    const { client, calls } = fakeTenant({
      ...READY_ROUTES,
      ...WAITING_ACCOUNT,
      "POST /v2025/generate-password-reset-token/digit": () => ({ digitToken: "261856" }),
    });
    const slack = slackFetch();
    const first = memoryStore([waitingJob()]);
    const second = memoryStore([waitingJob()]);
    const shared = {
      token: "asana-token",
      client,
      projectGid: "project-1",
      desk: testDesk(),
      fetchImpl: asanaFetch([], { notes: SLACK_NOTES }) as typeof fetch,
      slack: slack.options,
      claims,
    };
    await tickAsanaAccounts({ ...shared, store: first });
    await tickAsanaAccounts({ ...shared, store: second });
    assert.equal(calls.filter((call) => call.path.includes("generate-password-reset-token")).length, 1);
    assert.equal(slack.calls.filter((call) => call.method === "chat.postMessage").length, 1);
    const stopped = (await second.load())[0];
    assert.match(stopped?.detail ?? "", /Another server is handling this task/);
  });

  it("keeps the first-code claim when the reset code is refused, so a retry must release it", async () => {
    const claims = sharedClaims();
    const { client } = fakeTenant({
      ...READY_ROUTES,
      ...WAITING_ACCOUNT,
      "POST /v2025/generate-password-reset-token/digit": () => ({
        __httpStatus: 403,
        message: "Digit token password reset is disabled.",
      }),
    });
    const slack = slackFetch();
    const store = memoryStore([waitingJob()]);
    const [status] = await tickAsanaAccounts({
      token: "asana-token",
      client,
      projectGid: "project-1",
      desk: testDesk(),
      fetchImpl: asanaFetch([], { notes: SLACK_NOTES_IN_THREAD }) as typeof fetch,
      slack: slack.options,
      claims,
      store,
    });
    assert.equal(status?.failed, true);
    assert.notEqual(await claims.get("ASANA_DM_CLAIM#" + TASK_GID), null);
    assert.equal(slack.calls.filter((call) => call.method === "chat.postMessage").length, 1);
  });

  it("does not issue a code for a task that is already Implemented", async () => {
    const updates: unknown[] = [];
    const { client, calls } = fakeTenant({ ...READY_ROUTES, ...WAITING_ACCOUNT });
    const slack = slackFetch();
    const [status] = await tickAsanaAccounts({
      token: "asana-token",
      client,
      store: memoryStore([waitingJob()]),
      projectGid: "project-1",
      desk: testDesk(),
      fetchImpl: asanaFetch([], { taskType: "Implemented", updates }) as typeof fetch,
      slack: slack.options,
      claims: sharedClaims(),
    });
    assert.equal(status?.done, true);
    assert.equal(status?.failed, false);
    assert.match(status?.detail ?? "", /already Implemented/);
    assert.equal(calls.filter((call) => call.path.includes("generate-password-reset-token")).length, 0);
    assert.equal(slack.calls.length, 0);
    assert.equal(updates.length, 0);
  });

  it("waits, without a code or a decline, when Asana cannot read the task status", async () => {
    const updates: unknown[] = [];
    const { client, calls } = fakeTenant({ ...READY_ROUTES, ...WAITING_ACCOUNT });
    const slack = slackFetch();
    const base = asanaFetch([], { updates });
    const unreadable: typeof fetch = async (url, init) => {
      const isTaskRead = String(url).includes("/tasks/") && (init?.method ?? "GET") === "GET";
      return isTaskRead ? new Response("unavailable", { status: 500 }) : base(url, init);
    };
    const [status] = await tickAsanaAccounts({
      token: "asana-token",
      client,
      store: memoryStore([waitingJob()]),
      projectGid: "project-1",
      desk: testDesk(),
      fetchImpl: unreadable,
      slack: slack.options,
      claims: sharedClaims(),
    });
    assert.equal(status?.done, false);
    assert.equal(status?.failed, false);
    assert.equal(calls.filter((call) => call.path.includes("generate-password-reset-token")).length, 0);
    assert.equal(slack.calls.length, 0);
    assert.equal(updates.length, 0);
  });
});
