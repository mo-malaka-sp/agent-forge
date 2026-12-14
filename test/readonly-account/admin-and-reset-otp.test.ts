import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  isAdminSlackUser,
  adminChannelId,
  adminMessageKey,
  adminSlackUserIds,
  postAdminAccountMessageOnce,
  updateAdminAccountMessage,
} from "@/lib/readonly-account/admin-channel";
import {
  expiryKey,
  finishTestDriveAnswers,
  recordTestDriveAccounts,
  requestTestDriveAnswer,
  sweepTestDriveExpiries,
  type ExpiryRecord,
} from "@/lib/readonly-account/expiry";
import {
  otpCheckDelayMs,
  processResetRequests,
  refreshResetOtp,
  requestResetOtp,
  RESET_OTP_LIMIT,
  RESET_OTP_WINDOW_MS,
  resetOtpKey,
  sweepUnactivatedOtpAccounts,
} from "@/lib/readonly-account/reset-otp";
import {
  adminAccountMessage,
  ADMIN_DEPROVISION_ACTION,
  ADMIN_EXTEND_ACTION,
  OTP_DEPROVISION_ACTION,
  otpDeprovisionValue,
  otpPromptMessage,
  parseOtpDeprovisionValue,
  parseResetOtpValue,
  RESET_OTP_ACTION,
  resetOtpValue,
  slackDisplayName,
  testDriveDmMessage,
  type OtpPromptInput,
  type SlackMessage,
} from "@/lib/readonly-account/slack-dm";
import type { SafPocStore, StoredDocument } from "@/lib/saf-poc/storage";

const CREATED = "2026-12-01T10:00:00.000Z";
const TASK = "1214567890123456";
const REQUESTER = "U0AUACHKTDF";
const ADMIN = "U0ADMIN0001";
const OTHER = "U0OTHERPERS";
const CHANNEL = "C0ADMINCHAN";
const ACCOUNT_ONE = "happy.panda2222@testmail.identitysoon.com";
const ACCOUNT_TWO = "brave.otter3333@testmail.identitysoon.com";

// A store that fails on undefined values, the way DynamoDB does.
function memorySafStore(): SafPocStore & { rows: Map<string, unknown> } {
  const rows = new Map<string, unknown>();
  const check = (value: unknown) => {
    if (JSON.stringify(value, (_key, item) => (item === undefined ? "__undefined__" : item)).includes("__undefined__")) {
      throw new Error("DynamoDB rejects undefined values.");
    }
  };
  return {
    rows,
    async get<T>(key: string) {
      return (rows.get(key) as T | undefined) ?? null;
    },
    async put<T>(key: string, value: T) {
      check(value);
      rows.set(key, value);
    },
    async create<T>(key: string, value: T) {
      if (rows.has(key)) {
        return false;
      }
      check(value);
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

async function recordTwoAccounts(store: SafPocStore) {
  await recordTestDriveAccounts(store, {
    taskGid: TASK,
    slackUserId: REQUESTER,
    createdAt: CREATED,
    accounts: [
      { account: ACCOUNT_ONE, signInName: ACCOUNT_ONE, identityId: "id-1" },
      { account: ACCOUNT_TWO, signInName: ACCOUNT_TWO, identityId: "id-2" },
    ],
  });
}

function buttonsOf(message: SlackMessage) {
  const block = (message.blocks ?? []).find((item) => (item as { type?: string }).type === "actions") as
    | { elements: Array<Record<string, unknown>> }
    | undefined;
  return block?.elements ?? [];
}

function fakeSlack(replies: Array<Record<string, unknown>>, calls: Array<{ method: string; body: unknown }> = []) {
  const fetchImpl = (async (url: string | URL | Request, init?: RequestInit) => {
    const method = String(url).split("/").pop() ?? "";
    calls.push({ method, body: JSON.parse(String(init?.body ?? "{}")) });
    const next = replies.shift() ?? { ok: true, ts: "1700000000.000100", channel: { id: CHANNEL } };
    return new Response(JSON.stringify(next), { status: 200, headers: { "content-type": "application/json" } });
  }) as typeof fetch;
  return { token: "xoxb-test", fetchImpl, sleep: async () => {} };
}

describe("Reset OTP button and follow-up DM", () => {
  const input = {
    slackUserId: REQUESTER,
    tenantLink: "https://company26548-poc.identitynow-demo.com",
    customerName: "Acme",
    account: { account: ACCOUNT_ONE, code: "123456", email: "buyer@acme.example" },
  };

  it("does not include a Reset OTP button on the initial credentials DM", () => {
    const buttons = buttonsOf(testDriveDmMessage(input));
    assert.ok(!buttons.some((button) => button.action_id === RESET_OTP_ACTION));
    assert.ok(buttons.some((button) => button.action_id === "saf_outlook_draft"), "the draft button stays");
  });

  it("builds a follow-up DM with customer name, account, email, Reset OTP, and Deprovision without confirm", () => {
    const message = otpPromptMessage({
      slackUserId: REQUESTER,
      taskGid: TASK,
      index: 1,
      account: ACCOUNT_TWO,
      email: "buyer@acme.example",
      customerName: "Acme",
    });
    const buttons = buttonsOf(message);
    assert.equal(buttons.length, 2);
    assert.equal(buttons[0]?.action_id, RESET_OTP_ACTION);
    assert.equal(buttons[0]?.value, `reset_otp:${TASK}:1`);
    assert.equal((buttons[0]?.text as { text: string }).text, "Reset OTP");
    assert.equal(buttons[1]?.action_id, OTP_DEPROVISION_ACTION);
    assert.equal(buttons[1]?.value, `deprovision_account:${TASK}:1`);
    assert.equal((buttons[1]?.text as { text: string }).text, "Deprovision");
    assert.equal(buttons[1]?.confirm, undefined, "deprovision has no confirmation dialog");
    const body = JSON.stringify(message.blocks);
    assert.match(body, /Acme/);
    assert.match(body, /brave\.otter3333@testmail\.identitysoon\.com/);
    assert.match(body, /buyer@acme\.example/);
  });

  it("round-trips both button values and rejects anything else", () => {
    assert.deepEqual(parseResetOtpValue(resetOtpValue(TASK, 2)), { taskGid: TASK, index: 2 });
    assert.equal(parseResetOtpValue(`reset_otp:${TASK}:3`), null);
    assert.equal(parseResetOtpValue(`extend:${TASK}`), null);
    assert.equal(parseResetOtpValue("reset_otp:abc:0"), null);

    assert.deepEqual(parseOtpDeprovisionValue(otpDeprovisionValue(TASK, 1)), { taskGid: TASK, index: 1 });
    assert.equal(parseOtpDeprovisionValue(`deprovision_account:${TASK}:3`), null);
    assert.equal(parseOtpDeprovisionValue(`deprovision:${TASK}`), null);
  });

  it("deprovisions only the selected account from a follow-up DM and keeps other accounts active", async () => {
    const store = memorySafStore();
    await recordTwoAccounts(store);
    const removedIds: string[] = [];

    const queued = await requestTestDriveAnswer(store, {
      taskGid: TASK,
      userId: REQUESTER,
      action: "deprovision",
      accountIndex: 1,
    });
    assert.equal(queued.ok, true);

    await finishTestDriveAnswers(store, {
      deprovision: async (entry) => {
        removedIds.push(entry.account);
        return "removed";
      },
      reply: async () => {},
    });

    assert.deepEqual(removedIds, [ACCOUNT_TWO]);
    const saved = await store.get<ExpiryRecord>(expiryKey(TASK));
    assert.equal(saved?.removedAt, undefined, "task stays active while account 0 is still active");
    assert.equal(saved?.accounts[0]?.removedAt, undefined);
    assert.ok(saved?.accounts[1]?.removedAt, "account 1 is marked removed");

    // Reset OTP is refused for the removed account.
    const otpAfter = await refreshResetOtp(
      store,
      { taskGid: TASK, index: 1, userId: REQUESTER },
      {
        inspect: async () => ({ codeIssuedAt: null, passwordSetAt: null }),
        refresh: async () => ({ message: { text: "unused" } }),
      },
    );
    assert.equal(otpAfter.ok, false);
    assert.match(otpAfter.ok ? "" : otpAfter.message, /already removed/);
  });
});

describe("Unactivated OTP follow-up sweep", () => {
  it("does not drop the expiry prompt time when the expiry sweep saves while the follow-up sweep runs", async () => {
    const store = memorySafStore();
    await recordTwoAccounts(store);
    const later = new Date("2026-12-20T10:00:00.000Z");
    const sentOk = async () => ({ status: "sent" as const, detail: "ok", sentAt: later.toISOString() });
    let expiryRan = false;

    await sweepUnactivatedOtpAccounts(store, {
      now: later,
      env: {},
      checkActivated: async () => false,
      loadTaskContext: async () => null,
      sendPrompt: async () => {
        // The expiry sweep saves promptedAt while the follow-up sweep is in progress.
        if (!expiryRan) {
          expiryRan = true;
          await sweepTestDriveExpiries(store, { now: later, sendPrompt: sentOk, loadTaskContext: async () => null });
        }
        return { status: "sent" as const, detail: "ok", sentAt: later.toISOString() };
      },
    });

    const saved = await store.get<ExpiryRecord>(expiryKey(TASK));
    assert.equal(saved?.promptedAt, later.toISOString(), "the expiry prompt time survives");
    assert.ok(saved?.accounts[0]?.otpPromptedAt);
    assert.ok(saved?.accounts[1]?.otpPromptedAt);
  });

  it("defaults to 72 hours and respects READONLY_OTP_CHECK_MINUTES for testing", () => {
    assert.equal(otpCheckDelayMs({}), 72 * 60 * 60 * 1000);
    assert.equal(otpCheckDelayMs({ READONLY_OTP_CHECK_MINUTES: "15" }), 15 * 60 * 1000);
    assert.equal(otpCheckDelayMs({ READONLY_OTP_CHECK_MINUTES: "0" }), 72 * 60 * 60 * 1000);
  });

  it("sends one follow-up DM per unactivated account after the delay, skips activated accounts, and is idempotent", async () => {
    const store = memorySafStore();
    await recordTwoAccounts(store);
    const sent: OtpPromptInput[] = [];
    const sendPrompt = async (input: OtpPromptInput) => {
      sent.push(input);
      return { status: "sent" as const, detail: "ok", sentAt: "2026-12-04T11:00:00.000Z" };
    };
    const loadTaskContext = async () => ({
      customerName: "Acme",
      emails: ["one@acme.example", "two@acme.example"],
      emailByAccount: {
        [ACCOUNT_ONE.toLowerCase()]: "one@acme.example",
        [ACCOUNT_TWO.toLowerCase()]: "two@acme.example",
      },
    });
    const checkActivated = async (account: { identityId: string | null }) => account.identityId === "id-1";

    // Before 72 hours: nothing checked or sent.
    const early = await sweepUnactivatedOtpAccounts(store, {
      now: new Date("2026-12-03T10:00:00.000Z"),
      env: {},
      checkActivated,
      loadTaskContext,
      sendPrompt,
    });
    assert.deepEqual(early, { checked: 0, activated: 0, prompted: 0, failed: 0 });
    assert.equal(sent.length, 0);

    // After 72 hours: id-1 is activated (no DM), id-2 is unactivated (1 DM with customer + email).
    const due = await sweepUnactivatedOtpAccounts(store, {
      now: new Date("2026-12-04T10:00:01.000Z"),
      env: {},
      checkActivated,
      loadTaskContext,
      sendPrompt,
    });
    assert.deepEqual(due, { checked: 2, activated: 1, prompted: 1, failed: 0 });
    assert.equal(sent.length, 1);
    assert.equal(sent[0]?.account, ACCOUNT_TWO);
    assert.equal(sent[0]?.email, "two@acme.example");
    assert.equal(sent[0]?.customerName, "Acme");
    assert.equal(sent[0]?.index, 1);

    // Second sweep: neither account is checked again.
    const again = await sweepUnactivatedOtpAccounts(store, {
      now: new Date("2026-12-05T10:00:01.000Z"),
      env: {},
      checkActivated,
      loadTaskContext,
      sendPrompt,
    });
    assert.deepEqual(again, { checked: 0, activated: 0, prompted: 0, failed: 0 });
    assert.equal(sent.length, 1);

    // After requester clicks Reset OTP, otpPromptedAt is cleared so the new code cycle can be checked again.
    const refreshed = await refreshResetOtp(
      store,
      { taskGid: TASK, index: 1, userId: REQUESTER },
      {
        now: new Date("2026-12-05T12:00:00.000Z"),
        inspect: async () => ({ codeIssuedAt: CREATED, passwordSetAt: null }),
        refresh: async () => ({ message: { text: "new code" } }),
      },
    );
    assert.equal(refreshed.ok, true);
    const saved = await store.get<ExpiryRecord>(expiryKey(TASK));
    assert.equal(saved?.accounts[1]?.otpPromptedAt, undefined);
    assert.equal(saved?.accounts[1]?.codeIssuedAt, "2026-12-05T12:00:00.000Z");
  });
});

describe("Admin channel message", () => {
  it("shows an internal requester's name as code text, never as a mention", () => {
    const message = adminAccountMessage({
      taskGid: TASK,
      requestType: "internal",
      requesterName: "Mo Malaka",
      accounts: [{ account: ACCOUNT_ONE }],
      active: true,
    });
    const text = (message.blocks?.[0] as { text: { text: string } }).text.text;
    assert.match(text, /User: `@Mo Malaka`/);
    assert.doesNotMatch(text, /<@/);
    assert.match(text, new RegExp(`^Username: \`${ACCOUNT_ONE.replace(/\./g, "\\.")}\``, "m"));
    const buttons = buttonsOf(message);
    assert.equal((buttons[0]?.text as { text?: string } | undefined)?.text, "Extend 90 days");
  });

  it("uses the name from the Asana notes without calling Slack users.info", async () => {
    const calls: Array<{ method: string; body: unknown }> = [];
    const slack = fakeSlack([{ ok: true, ts: "1700000000.000200", channel: { id: CHANNEL } }], calls);
    const env = { READONLY_ADMIN_SLACK_CHANNEL_ID: CHANNEL } as NodeJS.ProcessEnv;
    const outcome = await postAdminAccountMessageOnce(
      memorySafStore(),
      {
        taskGid: TASK,
        requestType: "internal",
        slackUserId: REQUESTER,
        requesterName: "Mo Malaka",
        accounts: [{ account: ACCOUNT_ONE }],
      },
      { env, slack },
    );
    assert.equal(outcome, "posted");
    assert.deepEqual(
      calls.map((call) => call.method),
      ["chat.postMessage"],
    );
    const body = calls[0]?.body as { blocks: Array<{ text?: { text: string } }> };
    assert.match(body.blocks[0]?.text?.text ?? "", /User: `@Mo Malaka`/);
  });

  it("looks up the display name with users.info and returns null when the lookup fails", async () => {
    const calls: Array<{ method: string; body: unknown }> = [];
    const ok = fakeSlack([{ ok: true, user: { profile: { display_name: "Mo Malaka" } } }], calls);
    assert.equal(await slackDisplayName(REQUESTER, ok), "Mo Malaka");
    assert.equal(calls[0]?.method, "users.info");
    const failed = fakeSlack([{ ok: false, error: "missing_scope" }]);
    assert.equal(await slackDisplayName(REQUESTER, failed), null);
  });
  it("shows name, type, emails, usernames, Asana link, with Extend and a confirmed Deprovision", () => {
    const message = adminAccountMessage({
      taskGid: TASK,
      customerName: "Acme <Corp>",
      requestType: "customer",
      accounts: [{ account: ACCOUNT_ONE, email: "one@acme.example" }],
      active: true,
    });
    const text = (message.blocks?.[0] as { text: { text: string } }).text.text;
    assert.match(text, /Acme &lt;Corp&gt;/);
    assert.match(text, /Type: Customer/);
    assert.match(text, /one@acme\.example/);
    assert.match(text, new RegExp(`^Username: \`${ACCOUNT_ONE.replace(/\./g, "\\.")}\``, "m"));
    assert.match(text, new RegExp(`<https://app\\.asana\\.com/0/0/${TASK}/f\\|${TASK}>`));
    const buttons = buttonsOf(message);
    assert.deepEqual(
      buttons.map((button) => [button.action_id, button.value]),
      [
        [ADMIN_EXTEND_ACTION, `extend:${TASK}`],
        [ADMIN_DEPROVISION_ACTION, `deprovision:${TASK}`],
      ],
    );
    assert.ok(buttons[1]?.confirm, "Deprovision asks for confirmation");
  });

  it("has no buttons once the accounts are removed, and shows the last result", () => {
    const message = adminAccountMessage({
      taskGid: TASK,
      accounts: [{ account: ACCOUNT_ONE }],
      status: "SAF Test Drive accounts have been de-provisioned",
      active: false,
    });
    assert.equal(buttonsOf(message).length, 0);
    const context = (message.blocks ?? []).find((block) => (block as { type?: string }).type === "context") as
      | { elements: Array<{ text: string }> }
      | undefined;
    assert.equal(context?.elements[0]?.text, "SAF Test Drive accounts have been de-provisioned");
  });
});

describe("Admin allowlist and channel config", () => {
  it("reads only valid Slack user ids from the allowlist", () => {
    const env = { READONLY_ADMIN_SLACK_USER_IDS: ` ${ADMIN}, not-an-id ,W0ADMINTWO1` } as NodeJS.ProcessEnv;
    assert.deepEqual(adminSlackUserIds(env), [ADMIN, "W0ADMINTWO1"]);
    assert.equal(isAdminSlackUser(ADMIN, env), true);
    assert.equal(isAdminSlackUser(REQUESTER, env), false);
    assert.equal(isAdminSlackUser("", env), false);
  });

  it("accepts only a channel id", () => {
    assert.equal(adminChannelId({ READONLY_ADMIN_SLACK_CHANNEL_ID: CHANNEL } as NodeJS.ProcessEnv), CHANNEL);
    assert.equal(adminChannelId({ READONLY_ADMIN_SLACK_CHANNEL_ID: "#admins" } as NodeJS.ProcessEnv), "");
    assert.equal(adminChannelId({} as NodeJS.ProcessEnv), "");
  });
});

describe("Posting the admin message", () => {
  const accounts = [{ account: ACCOUNT_ONE, email: "one@acme.example" }];
  const env = { READONLY_ADMIN_SLACK_CHANNEL_ID: CHANNEL } as NodeJS.ProcessEnv;

  it("posts once per task and records the message timestamp", async () => {
    const store = memorySafStore();
    const calls: Array<{ method: string; body: unknown }> = [];
    const slack = fakeSlack([], calls);
    const first = await postAdminAccountMessageOnce(store, { taskGid: TASK, accounts }, { env, slack });
    const second = await postAdminAccountMessageOnce(store, { taskGid: TASK, accounts }, { env, slack });
    assert.equal(first, "posted");
    assert.equal(second, "already_posted");
    assert.deepEqual(calls.map((call) => call.method), ["chat.postMessage"]);
    assert.deepEqual(store.rows.get(adminMessageKey(TASK)), { channel: CHANNEL, ts: "1700000000.000100" });
  });

  it("does nothing when no admin channel is configured", async () => {
    const store = memorySafStore();
    const outcome = await postAdminAccountMessageOnce(store, { taskGid: TASK, accounts }, { env: {} as NodeJS.ProcessEnv });
    assert.equal(outcome, "not_configured");
    assert.equal(store.rows.size, 0);
  });

  it("releases the claim when Slack refuses, so the next delivery can post", async () => {
    const store = memorySafStore();
    const slack = fakeSlack([{ ok: false, error: "channel_not_found" }]);
    const failed = await postAdminAccountMessageOnce(store, { taskGid: TASK, accounts }, { env, slack });
    assert.equal(failed, "failed");
    assert.equal(store.rows.has(adminMessageKey(TASK)), false);
    const retried = await postAdminAccountMessageOnce(store, { taskGid: TASK, accounts }, { env, slack });
    assert.equal(retried, "posted");
  });

  it("updates the message in place with the result and no buttons once removed", async () => {
    const store = memorySafStore();
    await recordTwoAccounts(store);
    await postAdminAccountMessageOnce(store, { taskGid: TASK, accounts }, { env, slack: fakeSlack([]) });
    const calls: Array<{ method: string; body: unknown }> = [];
    await updateAdminAccountMessage(
      store,
      TASK,
      { context: { customerName: "Acme", emailByAccount: {} }, status: "Extended for 10 business days." },
      { slack: fakeSlack([], calls) },
    );
    assert.equal(calls[0]?.method, "chat.update");
    assert.equal(buttonsOf({ text: "", blocks: (calls[0]?.body as { blocks: unknown[] }).blocks as unknown[] }).length, 2);

    const removed = store.rows.get(expiryKey(TASK)) as ExpiryRecord;
    store.rows.set(expiryKey(TASK), { ...removed, removedAt: CREATED });
    const after: Array<{ method: string; body: unknown }> = [];
    await updateAdminAccountMessage(store, TASK, { context: null, status: "removed" }, { slack: fakeSlack([], after) });
    assert.equal(buttonsOf({ text: "", blocks: (after[0]?.body as { blocks: unknown[] }).blocks as unknown[] }).length, 0);
  });
});

describe("Refreshing the one-time code", () => {
  const idle = { inspect: async () => ({ codeIssuedAt: null, passwordSetAt: null }) };
  async function recordPrompted(store: SafPocStore) {
    await recordTwoAccounts(store);
    const saved = (await store.get<ExpiryRecord>(expiryKey(TASK)))!;
    await store.put<ExpiryRecord>(expiryKey(TASK), {
      ...saved,
      accounts: saved.accounts.map((a) => ({ ...a, otpPromptedAt: CREATED })),
    });
  }
  const refresh = async () => ({
    message: testDriveDmMessage({
      slackUserId: REQUESTER,
      tenantLink: "https://example.test",
      account: { account: ACCOUNT_ONE, code: "654321" },
    }),
  });

  it("issues a new code only for the requester", async () => {
    const store = memorySafStore();
    await recordPrompted(store);
    const other = await refreshResetOtp(store, { taskGid: TASK, index: 0, userId: OTHER }, { ...idle, refresh });
    assert.equal(other.ok, false);
    const mine = await refreshResetOtp(store, { taskGid: TASK, index: 0, userId: REQUESTER }, { ...idle, refresh });
    assert.equal(mine.ok, true);
  });

  it("refuses an account that is not on the request and a request already removed", async () => {
    const store = memorySafStore();
    await recordPrompted(store);
    const missing = await refreshResetOtp(store, { taskGid: TASK, index: 2, userId: REQUESTER }, { ...idle, refresh });
    assert.equal(missing.ok, false);
    const record = store.rows.get(expiryKey(TASK)) as ExpiryRecord;
    store.rows.set(expiryKey(TASK), { ...record, removedAt: CREATED });
    const removed = await refreshResetOtp(store, { taskGid: TASK, index: 0, userId: REQUESTER }, { ...idle, refresh });
    assert.equal(removed.ok, false);
  });

  it("caps the number of resets per hour and never calls SailPoint past the cap", async () => {
    const store = memorySafStore();
    await recordPrompted(store);
    let calls = 0;
    const counting = async () => {
      calls += 1;
      return refresh();
    };
    const now = new Date(CREATED);
    for (let attempt = 0; attempt < RESET_OTP_LIMIT; attempt += 1) {
      await recordPrompted(store);
      assert.equal((await refreshResetOtp(store, { taskGid: TASK, index: 0, userId: REQUESTER }, { now, ...idle, refresh: counting })).ok, true);
    }
    await recordPrompted(store);
    const blocked = await refreshResetOtp(store, { taskGid: TASK, index: 0, userId: REQUESTER }, { now, ...idle, refresh: counting });
    assert.equal(blocked.ok, false);
    assert.equal(calls, RESET_OTP_LIMIT);

    const later = new Date(now.getTime() + RESET_OTP_WINDOW_MS + 1);
    await recordPrompted(store);
    assert.equal((await refreshResetOtp(store, { taskGid: TASK, index: 0, userId: REQUESTER }, { now: later, ...idle, refresh: counting })).ok, true);
    assert.ok(store.rows.has(resetOtpKey(TASK)));
  });

  it("reports a SailPoint failure without showing its text", async () => {
    const store = memorySafStore();
    await recordPrompted(store);
    const outcome = await refreshResetOtp(store, { taskGid: TASK, index: 0, userId: REQUESTER }, {
      ...idle,
      refresh: async () => {
        throw new Error("secret tenant detail");
      },
    });
    assert.equal(outcome.ok, false);
    assert.doesNotMatch(outcome.ok ? "" : outcome.message, /secret tenant detail/);
  });

  const ISSUED = "2026-12-11T10:00:00.000Z";
  const inspectWith = (state: { codeIssuedAt: string | null; passwordSetAt: string | null }) => ({
    inspect: async () => state,
  });

  it("tells the requester the code is still valid until it expires, and issues nothing", async () => {
    const store = memorySafStore();
    await recordPrompted(store);
    let issued = 0;
    const outcome = await refreshResetOtp(
      store,
      { taskGid: TASK, index: 0, userId: REQUESTER },
      {
        now: new Date("2026-12-12T10:30:00.000Z"),
        ...inspectWith({ codeIssuedAt: ISSUED, passwordSetAt: null }),
        refresh: async () => {
          issued += 1;
          return refresh();
        },
      },
    );
    assert.equal(outcome.ok, false);
    assert.match(outcome.ok ? "" : outcome.message, /still valid until 10:00 UTC/);
    assert.equal(issued, 0);
    assert.equal(store.rows.has(resetOtpKey(TASK)), false, "a refused press does not use the cap");
  });

  it("issues a new code once the current one has expired", async () => {
    const store = memorySafStore();
    await recordPrompted(store);
    let issued = 0;
    const outcome = await refreshResetOtp(
      store,
      { taskGid: TASK, index: 0, userId: REQUESTER },
      {
        now: new Date("2026-12-14T10:00:01.000Z"),
        ...inspectWith({ codeIssuedAt: ISSUED, passwordSetAt: null }),
        refresh: async () => {
          issued += 1;
          return refresh();
        },
      },
    );
    assert.equal(outcome.ok, true);
    assert.equal(issued, 1);
  });

  it("refuses when the customer has already set a password, even after expiry", async () => {
    const store = memorySafStore();
    await recordPrompted(store);
    let issued = 0;
    const outcome = await refreshResetOtp(
      store,
      { taskGid: TASK, index: 0, userId: REQUESTER },
      {
        now: new Date("2026-12-12T10:00:00.000Z"),
        ...inspectWith({ codeIssuedAt: ISSUED, passwordSetAt: "2026-12-11T10:20:00.000Z" }),
        refresh: async () => {
          issued += 1;
          return refresh();
        },
      },
    );
    assert.equal(outcome.ok, false);
    assert.match(outcome.ok ? "" : outcome.message, /already set a password/);
    assert.equal(issued, 0);
  });

  it("reports a failed SailPoint check without issuing a code", async () => {
    const store = memorySafStore();
    await recordPrompted(store);
    let issued = 0;
    const outcome = await refreshResetOtp(
      store,
      { taskGid: TASK, index: 0, userId: REQUESTER },
      {
        inspect: async () => {
          throw new Error("secret check detail");
        },
        refresh: async () => {
          issued += 1;
          return refresh();
        },
      },
    );
    assert.equal(outcome.ok, false);
    assert.doesNotMatch(outcome.ok ? "" : outcome.message, /secret check detail/);
    assert.equal(issued, 0);
  });

  it("can only be clicked once per follow-up DM", async () => {
    const store = memorySafStore();
    await recordPrompted(store);
    const first = await refreshResetOtp(store, { taskGid: TASK, index: 0, userId: REQUESTER }, { ...idle, refresh });
    assert.equal(first.ok, true);
    const second = await refreshResetOtp(store, { taskGid: TASK, index: 0, userId: REQUESTER }, { ...idle, refresh });
    assert.equal(second.ok, false);
    assert.match(second.ok ? "" : second.message, /already used/);
  });
});

describe("Admin answers", () => {
  it("accepts an answer from an admin, and records who asked", async () => {
    const store = memorySafStore();
    await recordTwoAccounts(store);
    const result = await requestTestDriveAnswer(store, { taskGid: TASK, userId: ADMIN, action: "extend", source: "admin" });
    assert.equal(result.ok, true);
    const answer = (store.rows.get(expiryKey(TASK)) as ExpiryRecord).answer;
    assert.equal(answer?.source, "admin");
    assert.equal(answer?.actorId, ADMIN);
  });

  it("still refuses a requester-path answer from anyone but the requester", async () => {
    const store = memorySafStore();
    await recordTwoAccounts(store);
    const result = await requestTestDriveAnswer(store, { taskGid: TASK, userId: ADMIN, action: "extend" });
    assert.equal(result.ok, false);
    assert.match(result.message, /Only the requester/);
  });

  it("shows an admin's result on the admin message and not in the requester's response_url", async () => {
    const store = memorySafStore();
    await recordTwoAccounts(store);
    await requestTestDriveAnswer(store, { taskGid: TASK, userId: ADMIN, action: "extend", source: "admin" });
    const replies: string[] = [];
    const adminResults: string[] = [];
    const summary = await finishTestDriveAnswers(store, {
      now: new Date("2026-12-15T11:00:00.000Z"),
      deprovision: async () => undefined,
      reply: async (_url, message) => {
        replies.push(message.text);
      },
      adminReply: async (_taskGid, result) => {
        adminResults.push(result.message);
      },
    });
    assert.deepEqual(summary, { checked: 1, finished: 1, failed: 0, pending: 0 });
    assert.deepEqual(replies, []);
    assert.equal(adminResults.length, 1);
    assert.match(adminResults[0] ?? "", /Extended for/);
  });
});

describe("Reset OTP click and tick", () => {
  const idle = { inspect: async () => ({ codeIssuedAt: null, passwordSetAt: null }) };
  const newCode = async () => ({
    message: testDriveDmMessage({
      slackUserId: REQUESTER,
      tenantLink: "https://example.test",
      account: { account: ACCOUNT_ONE, code: "654321" },
    }),
  });

  async function promptedAccounts(store: SafPocStore) {
    await recordTwoAccounts(store);
    const saved = (await store.get<ExpiryRecord>(expiryKey(TASK)))!;
    await store.put<ExpiryRecord>(expiryKey(TASK), {
      ...saved,
      accounts: saved.accounts.map((a) => ({ ...a, otpPromptedAt: CREATED })),
    });
  }

  it("a click records a request once, and refuses a second click while it is pending", async () => {
    const store = memorySafStore();
    await promptedAccounts(store);
    const first = await requestResetOtp(store, { taskGid: TASK, index: 0, userId: REQUESTER }, { responseUrl: "https://hooks.slack.com/x" });
    assert.equal(first.ok, true);
    const second = await requestResetOtp(store, { taskGid: TASK, index: 0, userId: REQUESTER });
    assert.equal(second.ok, false);
    assert.match(second.ok ? "" : second.message, /already being issued/);
  });

  it("a click is refused when no follow-up was sent or the requester is not the owner", async () => {
    const store = memorySafStore();
    await recordTwoAccounts(store);
    const notSent = await requestResetOtp(store, { taskGid: TASK, index: 0, userId: REQUESTER });
    assert.equal(notSent.ok, false);
    await promptedAccounts(store);
    const other = await requestResetOtp(store, { taskGid: TASK, index: 0, userId: OTHER });
    assert.equal(other.ok, false);
  });

  it("the tick issues the code and delivers it, then clears the request and the used marker", async () => {
    const store = memorySafStore();
    await promptedAccounts(store);
    await requestResetOtp(store, { taskGid: TASK, index: 0, userId: REQUESTER }, { responseUrl: "https://hooks.slack.com/x" });
    const delivered: Array<{ message: SlackMessage; responseUrl?: string }> = [];
    const summary = await processResetRequests(store, {
      now: new Date(CREATED),
      ...idle,
      refresh: newCode,
      deliver: async (input) => {
        delivered.push({ message: input.message, responseUrl: input.responseUrl });
      },
    });
    assert.deepEqual(summary, { checked: 1, issued: 1, failed: 0 });
    assert.equal(delivered.length, 1);
    assert.equal(delivered[0]?.responseUrl, "https://hooks.slack.com/x");
    const saved = await store.get<ExpiryRecord>(expiryKey(TASK));
    assert.equal(saved?.accounts[0]?.resetRequestedAt, undefined);
    assert.equal(saved?.accounts[0]?.resetStartedAt, undefined);
    assert.equal(saved?.accounts[0]?.otpPromptedAt, undefined, "a new code re-arms the follow-up check");
  });

  it("a failed issue puts the follow-up back with the reason and the Reset OTP button, so it can be retried", async () => {
    const store = memorySafStore();
    await promptedAccounts(store);
    await requestResetOtp(store, { taskGid: TASK, index: 0, userId: REQUESTER });
    const delivered: SlackMessage[] = [];
    const summary = await processResetRequests(store, {
      now: new Date(CREATED),
      ...idle,
      refresh: async () => {
        throw new Error("secret tenant detail");
      },
      deliver: async (input) => {
        delivered.push(input.message);
      },
    });
    assert.deepEqual(summary, { checked: 1, issued: 0, failed: 1 });
    const body = JSON.stringify(delivered[0]);
    assert.match(body, /did not issue a new code/);
    assert.doesNotMatch(body, /secret tenant detail/);
    assert.equal(buttonsOf(delivered[0]!).some((button) => button.action_id === RESET_OTP_ACTION), true);
    const saved = await store.get<ExpiryRecord>(expiryKey(TASK));
    assert.equal(saved?.accounts[0]?.resetRequestedAt, undefined, "the request is cleared");
    assert.equal(saved?.accounts[0]?.otpPromptedAt, CREATED, "the button stays usable after a failure");

    // Retry works: a fresh click is accepted.
    const retry = await requestResetOtp(store, { taskGid: TASK, index: 0, userId: REQUESTER });
    assert.equal(retry.ok, true);
  });

  it("treats a SailPoint call that never finishes as a failure, so the tick is not stuck", async () => {
    const store = memorySafStore();
    await promptedAccounts(store);
    await requestResetOtp(store, { taskGid: TASK, index: 0, userId: REQUESTER });
    const delivered: SlackMessage[] = [];
    const summary = await processResetRequests(store, {
      now: new Date(CREATED),
      timeoutMs: 20,
      ...idle,
      refresh: () => new Promise<never>(() => {}),
      deliver: async (input) => {
        delivered.push(input.message);
      },
    });
    assert.deepEqual(summary, { checked: 1, issued: 0, failed: 1 });
    assert.match(JSON.stringify(delivered[0]), /did not answer in time/);
  });

  it("does not process a request that is already running on another tick", async () => {
    const store = memorySafStore();
    await promptedAccounts(store);
    await requestResetOtp(store, { taskGid: TASK, index: 0, userId: REQUESTER });
    const saved = (await store.get<ExpiryRecord>(expiryKey(TASK)))!;
    await store.put<ExpiryRecord>(expiryKey(TASK), {
      ...saved,
      accounts: saved.accounts.map((a, i) => (i === 0 ? { ...a, resetStartedAt: CREATED } : a)),
    });
    const summary = await processResetRequests(store, {
      now: new Date(CREATED),
      ...idle,
      refresh: newCode,
      deliver: async () => {
        throw new Error("should not deliver");
      },
    });
    assert.deepEqual(summary, { checked: 0, issued: 0, failed: 0 });
  });
});
