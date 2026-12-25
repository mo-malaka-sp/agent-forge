import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  addBusinessDays,
  decideTestDriveExpiry,
  EXPIRY_PREFIX,
  expiryKey,
  expiryTestMinutes,
  finishTestDriveAnswers,
  nextExpiry,
  parseExpiryAction,
  recordTestDriveAccounts,
  requestTestDriveAnswer,
  sweepTestDriveExpiries,
  type ExpiryAccount,
  type ExpiryRecord,
} from "@/lib/readonly-account/expiry";
import type { SafPocStore, StoredDocument } from "@/lib/saf-poc/storage";

// Tuesday 1 Dec 2026, the day the feedback was agreed.
const CREATED = "2026-12-01T10:00:00.000Z";
const TASK = "1214567890123456";
const REQUESTER = "U0AUACHKTDF";

const sent = async () => ({ status: "sent" as const, detail: "sent", sentAt: CREATED });

// DynamoDB refuses undefined values anywhere in a record. The file store silently drops them,
// which hid a bug once, so this store fails the same way DynamoDB does.
function rejectUndefined(value: unknown, path = "value"): void {
  if (value === undefined) {
    throw new Error(`${path} is undefined. DynamoDB rejects undefined values.`);
  }
  if (Array.isArray(value)) {
    value.forEach((item, index) => rejectUndefined(item, `${path}[${index}]`));
  } else if (value && typeof value === "object") {
    for (const [key, item] of Object.entries(value)) {
      rejectUndefined(item, `${path}.${key}`);
    }
  }
}

function memorySafStore(): SafPocStore & { rows: Map<string, unknown> } {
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

async function recordTwoAccounts(store: SafPocStore) {
  await recordTestDriveAccounts(store, {
    taskGid: TASK,
    slackUserId: REQUESTER,
    createdAt: CREATED,
    accounts: [
      { account: "happy.panda2222@testmail.identitysoon.com", signInName: "happy.panda2222@testmail.identitysoon.com", identityId: "id-1" },
      { account: "brave.otter3333@testmail.identitysoon.com", signInName: "brave.otter3333@testmail.identitysoon.com", identityId: "id-2" },
    ],
  });
}

function stored(store: SafPocStore): ExpiryRecord {
  return (store as ReturnType<typeof memorySafStore>).rows.get(expiryKey(TASK)) as ExpiryRecord;
}

describe("Business-day expiry", () => {
  it("counts ten Monday-to-Friday days from the creation date", () => {
    // Tue 1 Dec + 10 business days = Tue 15 Dec 2026 (weekends are skipped).
    assert.equal(addBusinessDays(new Date(CREATED), 10).toISOString().slice(0, 10), "2026-12-15");
  });

  it("uses minutes instead of business days only when the test variable is set", () => {
    assert.equal(expiryTestMinutes({}), null);
    assert.equal(expiryTestMinutes({ READONLY_EXPIRY_TEST_MINUTES: "0" }), null);
    assert.equal(expiryTestMinutes({ READONLY_EXPIRY_TEST_MINUTES: "abc" }), null);
    assert.equal(expiryTestMinutes({ READONLY_EXPIRY_TEST_MINUTES: " 5 " }), 5);
    const from = new Date(CREATED);
    assert.equal(nextExpiry(from, { READONLY_EXPIRY_TEST_MINUTES: "5" }).toISOString(), "2026-12-01T10:05:00.000Z");
    assert.equal(nextExpiry(from, {}).toISOString().slice(0, 10), "2026-12-15");
  });

  it("starts the clock at creation and records every account with the same date", async () => {
    const store = memorySafStore();
    await recordTwoAccounts(store);
    const record = stored(store);
    assert.equal(record.taskGid, TASK);
    assert.equal(record.slackUserId, REQUESTER);
    assert.equal(record.accounts.length, 2);
    assert.equal(record.accounts[0]?.expiresAt, record.accounts[1]?.expiresAt);
    assert.equal(record.accounts[0]?.expiresAt.slice(0, 10), "2026-12-15");
  });

  it("keeps the dates when the same accounts are recorded again (a resend)", async () => {
    const store = memorySafStore();
    await recordTwoAccounts(store);
    const before = stored(store).accounts[0]?.expiresAt;
    await recordTwoAccounts(store);
    assert.equal(stored(store).accounts[0]?.expiresAt, before);
  });

  it("replaces the record when a declined task is requested again with new accounts", async () => {
    const store = memorySafStore();
    await recordTwoAccounts(store);
    await recordTestDriveAccounts(store, {
      taskGid: TASK,
      slackUserId: REQUESTER,
      createdAt: "2026-12-07T10:00:00.000Z",
      accounts: [{ account: "calm.lynx4444@testmail.identitysoon.com", signInName: "calm.lynx4444@testmail.identitysoon.com", identityId: "id-9" }],
    });
    const record = stored(store);
    assert.equal(record.accounts.length, 1);
    assert.equal(record.accounts[0]?.account, "calm.lynx4444@testmail.identitysoon.com");
    assert.equal(record.accounts[0]?.expiresAt.slice(0, 10), "2026-12-21");
  });
});

describe("Expiry sweep", () => {
  it("does nothing before the expiry date", async () => {
    const store = memorySafStore();
    await recordTwoAccounts(store);
    let prompts = 0;
    const result = await sweepTestDriveExpiries(store, {
      now: new Date("2026-12-14T12:00:00.000Z"),
      sendPrompt: async () => {
        prompts += 1;
        return sent();
      },
    });
    assert.equal(prompts, 0);
    assert.deepEqual(result, { checked: 1, prompted: 0, autoDeprovisioned: 0, failed: 0 });
  });

  it("prompts once when due, and not again within 24 hours", async () => {
    const store = memorySafStore();
    await recordTwoAccounts(store);
    const prompts: Array<{ accounts: string[] }> = [];
    const sendPrompt = async (input: { accounts: Array<{ account: string }> }) => {
      prompts.push({ accounts: input.accounts.map((entry) => entry.account) });
      return sent();
    };
    await sweepTestDriveExpiries(store, { now: new Date("2026-12-15T11:00:00.000Z"), sendPrompt });
    await sweepTestDriveExpiries(store, { now: new Date("2026-12-15T15:00:00.000Z"), sendPrompt });
    assert.equal(prompts.length, 1);
    assert.deepEqual(prompts[0]?.accounts, [
      "happy.panda2222@testmail.identitysoon.com",
      "brave.otter3333@testmail.identitysoon.com",
    ]);
  });

  it("repeats the prompt daily until the requester answers", async () => {
    const store = memorySafStore();
    await recordTwoAccounts(store);
    let prompts = 0;
    const sendPrompt = async () => {
      prompts += 1;
      return sent();
    };
    await sweepTestDriveExpiries(store, { now: new Date("2026-12-15T11:00:00.000Z"), sendPrompt });
    await sweepTestDriveExpiries(store, { now: new Date("2026-12-16T11:00:00.000Z"), sendPrompt });
    await sweepTestDriveExpiries(store, { now: new Date("2026-12-17T11:00:00.000Z"), sendPrompt });
    assert.equal(prompts, 3);
  });

  it("does not count a failed DM as prompted, so the next run tries again", async () => {
    const store = memorySafStore();
    await recordTwoAccounts(store);
    const failing = async () => ({ status: "slack_unavailable" as const, detail: "down" });
    const first = await sweepTestDriveExpiries(store, { now: new Date("2026-12-15T11:00:00.000Z"), sendPrompt: failing });
    assert.equal(first.failed, 1);
    assert.equal(stored(store).promptedAt, undefined);
    const second = await sweepTestDriveExpiries(store, { now: new Date("2026-12-15T12:00:00.000Z"), sendPrompt: sent });
    assert.equal(second.prompted, 1);
  });

  it("names the customer and passes each account's email from the Asana task", async () => {
    const store = memorySafStore();
    await recordTwoAccounts(store);
    const seen: Array<{ customerName?: string; accounts: Array<{ account: string; email?: string }> }> = [];
    await sweepTestDriveExpiries(store, {
      now: new Date("2026-12-15T11:00:00.000Z"),
      sendPrompt: async (input) => {
        seen.push({ customerName: input.customerName, accounts: input.accounts as never });
        return sent();
      },
      loadTaskContext: async () => ({
        customerName: "Acme Corp",
        emailByAccount: { "happy.panda2222@testmail.identitysoon.com": "buyer@acme.example" },
      }),
    });
    assert.equal(seen[0]?.customerName, "Acme Corp");
    assert.equal(seen[0]?.accounts[0]?.email, "buyer@acme.example");
    assert.equal(seen[0]?.accounts[1]?.email, undefined);
    // Emails are read for the prompt only. The stored record never holds them.
    assert.equal(JSON.stringify(stored(store)).includes("buyer@acme.example"), false);
  });

  it("still prompts with the account names when the Asana lookup fails", async () => {
    const store = memorySafStore();
    await recordTwoAccounts(store);
    const seen: Array<{ customerName?: string; accounts: Array<{ account: string; email?: string }> }> = [];
    const result = await sweepTestDriveExpiries(store, {
      now: new Date("2026-12-15T11:00:00.000Z"),
      sendPrompt: async (input) => {
        seen.push({ customerName: input.customerName, accounts: input.accounts as never });
        return sent();
      },
      loadTaskContext: async () => {
        throw new Error("Asana did not return the task (503).");
      },
    });
    assert.equal(result.prompted, 1);
    assert.equal(seen[0]?.customerName, undefined);
    assert.equal(seen[0]?.accounts.length, 2);
    assert.equal(seen[0]?.accounts[0]?.email, undefined);
  });
});

describe("Expiry answers", () => {
  it("parses only the two button values with a task id", () => {
    assert.deepEqual(parseExpiryAction(`extend:${TASK}`), { action: "extend", taskGid: TASK });
    assert.deepEqual(parseExpiryAction(`deprovision:${TASK}`), { action: "deprovision", taskGid: TASK });
    assert.equal(parseExpiryAction("remove:" + TASK), null);
    assert.equal(parseExpiryAction("extend:abc"), null);
    assert.equal(parseExpiryAction(""), null);
  });

  it("extends for ten more business days and clears the prompt", async () => {
    const store = memorySafStore();
    await recordTwoAccounts(store);
    await sweepTestDriveExpiries(store, { now: new Date("2026-12-15T11:00:00.000Z"), sendPrompt: sent });
    const result = await decideTestDriveExpiry(
      store,
      { taskGid: TASK, userId: REQUESTER, action: "extend" },
      { now: new Date("2026-12-15T11:00:00.000Z"), deprovision: async () => assert.fail("must not remove") },
    );
    assert.equal(result.ok, true);
    const record = stored(store);
    assert.equal(record.promptedAt, undefined);
    // Tue 15 Dec + 10 business days = Tue 29 Dec 2026.
    assert.equal(record.accounts[0]?.expiresAt.slice(0, 10), "2026-12-29");
  });

  it("deprovisions every account when the requester answers No", async () => {
    const store = memorySafStore();
    await recordTwoAccounts(store);
    const removed: string[] = [];
    const result = await decideTestDriveExpiry(
      store,
      { taskGid: TASK, userId: REQUESTER, action: "deprovision" },
      {
        now: new Date("2026-12-15T11:00:00.000Z"),
        deprovision: async (entry) => {
          removed.push(entry.identityId ?? "");
        },
      },
    );
    assert.equal(result.ok, true);
    assert.deepEqual(removed, ["id-1", "id-2"]);
    assert.equal(stored(store).removedAt, "2026-12-15T11:00:00.000Z");
  });

  it("refuses an answer from anyone other than the requester and removes nothing", async () => {
    const store = memorySafStore();
    await recordTwoAccounts(store);
    let removed = 0;
    const result = await decideTestDriveExpiry(
      store,
      { taskGid: TASK, userId: "U0OTHERPERS", action: "deprovision" },
      {
        deprovision: async () => {
          removed += 1;
        },
      },
    );
    assert.equal(result.ok, false);
    assert.match(result.message, /Only the requester/);
    assert.equal(removed, 0);
    assert.equal(stored(store).removedAt, undefined);
  });

  it("keeps the record open when SailPoint refuses the removal, so the answer can be retried", async () => {
    const store = memorySafStore();
    await recordTwoAccounts(store);
    const result = await decideTestDriveExpiry(
      store,
      { taskGid: TASK, userId: REQUESTER, action: "deprovision" },
      {
        deprovision: async () => {
          throw new Error("SailPoint is busy.");
        },
      },
    );
    assert.equal(result.ok, false);
    assert.match(result.message, /SailPoint is busy/);
    assert.equal(stored(store).removedAt, undefined);
  });

  it("removes an account by its sign-in name when its identity id is unknown", async () => {
    const store = memorySafStore();
    await recordTestDriveAccounts(store, {
      taskGid: TASK,
      slackUserId: REQUESTER,
      createdAt: CREATED,
      accounts: [{ account: "happy.panda2222", signInName: "happy.panda2222", identityId: null }],
    });
    const received: Array<{ identityId: string | null; signInName: string }> = [];
    const result = await decideTestDriveExpiry(
      store,
      { taskGid: TASK, userId: REQUESTER, action: "deprovision" },
      {
        deprovision: async (entry) => {
          received.push({ identityId: entry.identityId, signInName: entry.signInName });
        },
      },
    );
    assert.equal(result.ok, true);
    assert.deepEqual(received, [{ identityId: null, signInName: "happy.panda2222" }]);
  });

  it("does not mark an account removed when there is nothing to look it up by", async () => {
    const store = memorySafStore();
    await recordTestDriveAccounts(store, {
      taskGid: TASK,
      slackUserId: REQUESTER,
      createdAt: CREATED,
      accounts: [{ account: "", signInName: "", identityId: null }],
    });
    let removed = 0;
    const result = await decideTestDriveExpiry(
      store,
      { taskGid: TASK, userId: REQUESTER, action: "deprovision" },
      {
        deprovision: async () => {
          removed += 1;
        },
      },
    );
    assert.equal(result.ok, false);
    assert.match(result.message, /Could not find these accounts/);
    assert.equal(removed, 0);
    assert.equal(stored(store).removedAt, undefined);
  });

  it("does nothing a second time once the accounts are removed", async () => {
    const store = memorySafStore();
    await recordTwoAccounts(store);
    const deprovision = async () => undefined;
    await decideTestDriveExpiry(store, { taskGid: TASK, userId: REQUESTER, action: "deprovision" }, { deprovision });
    let calls = 0;
    const again = await decideTestDriveExpiry(
      store,
      { taskGid: TASK, userId: REQUESTER, action: "deprovision" },
      {
        deprovision: async () => {
          calls += 1;
        },
      },
    );
    assert.equal(again.ok, true);
    assert.equal(calls, 0);
  });
});

describe("Expiry keys", () => {
  it("uses the expiry prefix for keys", () => {
    assert.equal(expiryKey(TASK), `${EXPIRY_PREFIX}${TASK}`);
  });
});

describe("Saved expiry answers", () => {
  const LATER = new Date("2026-12-15T11:00:00.000Z");

  type Reply = { url: string | undefined; text: string; replace: boolean };
  function recorder() {
    const replies: Reply[] = [];
    return {
      replies,
      reply: async (url: string | undefined, message: { text: string }, replace: boolean) => {
        replies.push({ url, text: message.text, replace });
      },
    };
  }

  it("saves the answer without removing anything", async () => {
    const store = memorySafStore();
    await recordTwoAccounts(store);
    const result = await requestTestDriveAnswer(store, {
      taskGid: TASK,
      userId: REQUESTER,
      action: "deprovision",
      responseUrl: "https://hooks.slack.com/actions/x",
    });
    assert.equal(result.ok, true);
    assert.equal(result.message, "Deprovision request received.");
    assert.equal(stored(store).answer?.action, "deprovision");
    assert.equal(stored(store).answer?.attempts, 0);
    assert.equal(stored(store).removedAt, undefined);
  });

  it("refuses an answer from anyone other than the requester, and a second answer while one is pending", async () => {
    const store = memorySafStore();
    await recordTwoAccounts(store);
    const other = await requestTestDriveAnswer(store, { taskGid: TASK, userId: "U0OTHERPERS", action: "extend" });
    assert.match(other.message, /Only the requester/);
    await requestTestDriveAnswer(store, { taskGid: TASK, userId: REQUESTER, action: "extend" });
    const again = await requestTestDriveAnswer(store, { taskGid: TASK, userId: REQUESTER, action: "deprovision" });
    assert.equal(again.ok, false);
    assert.equal(stored(store).answer?.action, "extend");
  });

  it("carries out a saved removal, then posts the result over the prompt", async () => {
    const store = memorySafStore();
    await recordTwoAccounts(store);
    await requestTestDriveAnswer(store, {
      taskGid: TASK,
      userId: REQUESTER,
      action: "deprovision",
      responseUrl: "https://hooks.slack.com/actions/x",
    });
    const removed: string[] = [];
    const { replies, reply } = recorder();
    const summary = await finishTestDriveAnswers(store, {
      now: LATER,
      deprovision: async (entry) => {
        removed.push(entry.identityId ?? "");
      },
      reply,
    });
    assert.deepEqual(summary, { checked: 1, finished: 1, failed: 0, pending: 0 });
    assert.deepEqual(removed, ["id-1", "id-2"]);
    assert.equal(stored(store).removedAt, "2026-12-15T11:00:00.000Z");
    assert.equal(stored(store).answer, undefined);
    assert.equal(replies.length, 1);
    assert.equal(replies[0].replace, true);
    assert.match(replies[0].text, /have been de-provisioned for the following users/);
  });

  it("carries out a saved extension", async () => {
    const store = memorySafStore();
    await recordTwoAccounts(store);
    await requestTestDriveAnswer(store, { taskGid: TASK, userId: REQUESTER, action: "extend" });
    const { replies, reply } = recorder();
    await finishTestDriveAnswers(store, {
      now: LATER,
      deprovision: async () => assert.fail("an extension must not remove"),
      reply,
    });
    assert.equal(stored(store).answer, undefined);
    assert.equal(stored(store).removedAt, undefined);
    assert.match(replies[0].text, /Extended/);
  });

  it("rebuilds the prompt dynamically from Asana context when removal fails, without storing emails in DynamoDB", async () => {
    const store = memorySafStore();
    await recordTwoAccounts(store);
    await requestTestDriveAnswer(store, {
      taskGid: TASK,
      userId: REQUESTER,
      action: "deprovision",
      responseUrl: "https://hooks.slack.com/actions/x",
    });
    // No customer email or prompt block is ever saved inside PendingAnswer.
    assert.equal(JSON.stringify(stored(store)).includes("buyer@acme.example"), false);
    const { replies, reply } = recorder();
    const summary = await finishTestDriveAnswers(store, {
      now: LATER,
      loadTaskContext: async () => ({
        customerName: "Acme Corp",
        emailByAccount: { "happy.panda2222@testmail.identitysoon.com": "buyer@acme.example" },
      }),
      deprovision: async () => {
        throw new Error("SailPoint is busy.");
      },
      reply,
    });
    assert.deepEqual(summary, { checked: 1, finished: 0, failed: 1, pending: 0 });
    assert.equal(stored(store).answer, undefined);
    assert.equal(stored(store).removedAt, undefined);
    assert.equal(replies[0].url, "https://hooks.slack.com/actions/x");
    assert.equal(replies[0].replace, true);
    assert.match(replies[0].text, /Acme Corp/);
    assert.equal(replies[1].replace, false);
    assert.match(replies[1].text, /SailPoint is busy/);
  });

  it("leaves a fresh claim to the run that holds it, and takes over a stale one", async () => {
    const store = memorySafStore();
    await recordTwoAccounts(store);
    await requestTestDriveAnswer(store, { taskGid: TASK, userId: REQUESTER, action: "deprovision" });
    const record = stored(store);
    const claimedAt = "2026-12-15T10:59:00.000Z";
    await store.put(expiryKey(TASK), { ...record, answer: { ...record.answer!, startedAt: claimedAt, attempts: 1 } });

    let removed = 0;
    const { reply } = recorder();
    const deprovision = async () => {
      removed += 1;
    };
    const fresh = await finishTestDriveAnswers(store, { now: LATER, deprovision, reply });
    assert.equal(fresh.checked, 0);
    assert.equal(removed, 0);

    const stale = await finishTestDriveAnswers(store, {
      now: new Date("2026-12-15T11:10:00.000Z"),
      deprovision,
      reply,
    });
    assert.equal(stale.finished, 1);
    assert.equal(removed, 2);
  });

  it("gives up after repeated attempts instead of retrying forever", async () => {
    const store = memorySafStore();
    await recordTwoAccounts(store);
    await requestTestDriveAnswer(store, { taskGid: TASK, userId: REQUESTER, action: "deprovision" });
    const record = stored(store);
    await store.put(expiryKey(TASK), { ...record, answer: { ...record.answer!, attempts: 3 } });
    const { replies, reply } = recorder();
    let removed = 0;
    const summary = await finishTestDriveAnswers(store, {
      now: LATER,
      deprovision: async () => {
        removed += 1;
      },
      reply,
    });
    assert.deepEqual(summary, { checked: 1, finished: 0, failed: 1, pending: 0 });
    assert.equal(removed, 0);
    assert.equal(stored(store).answer, undefined);
    assert.match(replies[replies.length - 1].text, /Could not finish/);
  });
});

describe("Removing when SailPoint has nothing to remove", () => {
  it("closes the request when every account was already gone from SailPoint", async () => {
    const store = memorySafStore();
    await recordTwoAccounts(store);
    const result = await decideTestDriveExpiry(
      store,
      { taskGid: TASK, userId: REQUESTER, action: "deprovision" },
      { now: new Date("2026-12-15T11:00:00.000Z"), deprovision: async () => "not-found" },
    );
    assert.equal(result.ok, true);
    assert.match(result.message, /de-provisioned/);
    assert.match(result.message, /already gone from SailPoint/);
    assert.ok(stored(store).removedAt);
  });

  it("names the customer and their emails in the removal message", async () => {
    const store = memorySafStore();
    await recordTwoAccounts(store);
    const result = await decideTestDriveExpiry(
      store,
      { taskGid: TASK, userId: REQUESTER, action: "deprovision" },
      {
        now: new Date("2026-12-15T11:00:00.000Z"),
        deprovision: async () => "removed",
        context: {
          customerName: "Acme Corp",
          emailByAccount: {
            "happy.panda2222@testmail.identitysoon.com": "one@acme.example",
            "brave.otter3333@testmail.identitysoon.com": "two@acme.example",
          },
        },
      },
    );
    assert.equal(
      result.message,
      "SAF Test Drive accounts for Acme Corp have been de-provisioned for the following users one@acme.example, two@acme.example",
    );
  });

  it("names the accounts it could not find when others were removed", async () => {
    const store = memorySafStore();
    await recordTwoAccounts(store);
    const result = await decideTestDriveExpiry(
      store,
      { taskGid: TASK, userId: REQUESTER, action: "deprovision" },
      {
        now: new Date("2026-12-15T11:00:00.000Z"),
        deprovision: async (entry) => (entry.identityId === "id-2" ? "not-found" : "removed"),
      },
    );
    assert.equal(result.ok, true);
    assert.match(result.message, /de-provisioned for the following users happy\.panda2222@testmail\.identitysoon\.com, brave\.otter3333@testmail\.identitysoon\.com/);
    assert.match(result.message, /1 were already gone from SailPoint/);
    assert.equal(stored(store).removedAt, "2026-12-15T11:00:00.000Z");
  });
});

describe("Pending deprovision across ticks", () => {
  it("keeps the answer pending without burning attempts and re-checks with checkOnly on the next tick", async () => {
    const store = memorySafStore();
    await recordTwoAccounts(store);
    const t0 = new Date("2026-12-15T11:00:00.000Z");
    await requestTestDriveAnswer(
      store,
      { taskGid: TASK, userId: REQUESTER, action: "deprovision", responseUrl: "https://slack.test/r" },
      t0,
    );

    const seenCheckOnly: boolean[] = [];
    const replies: Array<{ text: string; replace: boolean }> = [];
    const first = await finishTestDriveAnswers(store, {
      now: new Date("2026-12-15T11:01:00.000Z"),
      deprovision: async (_entry, opts) => {
        seenCheckOnly.push(Boolean(opts?.checkOnly));
        return "pending";
      },
      reply: async (_url, msg, replace) => {
        replies.push({ text: msg.text, replace });
      },
    });
    assert.deepEqual(first, { checked: 1, finished: 0, failed: 0, pending: 1 });
    assert.deepEqual(seenCheckOnly, [false, false]);
    assert.equal(replies.length, 0);
    assert.equal(stored(store).answer?.startedAt, undefined);
    assert.equal(stored(store).answer?.attempts, 0);
    assert.equal(stored(store).answer?.removingAccounts?.length, 2);

    seenCheckOnly.length = 0;
    const second = await finishTestDriveAnswers(store, {
      now: new Date("2026-12-15T11:02:00.000Z"),
      deprovision: async (_entry, opts) => {
        seenCheckOnly.push(Boolean(opts?.checkOnly));
        return "removed";
      },
      reply: async (_url, msg, replace) => {
        replies.push({ text: msg.text, replace });
      },
    });
    assert.deepEqual(second, { checked: 1, finished: 1, failed: 0, pending: 0 });
    assert.deepEqual(seenCheckOnly, [true, true]);
    assert.equal(replies.length, 1);
    assert.match(replies[0].text, /have been de-provisioned for the following users/);
    assert.equal(stored(store).answer, undefined);
    assert.equal(stored(store).removedAt, "2026-12-15T11:02:00.000Z");
  });

  it("reports every account as removed when one was removed on an earlier tick and the other finished later", async () => {
    // Regression: the second tick used to look up the account removed on the first tick, find
    // nothing, and report it as "Could not find" even though this request removed it.
    const store = memorySafStore();
    await recordTwoAccounts(store);
    const t0 = new Date("2026-12-15T11:00:00.000Z");
    await requestTestDriveAnswer(
      store,
      { taskGid: TASK, userId: REQUESTER, action: "deprovision", responseUrl: "https://slack.test/r" },
      t0,
    );

    // SailPoint: id-1 is deleted at once. id-2 is pending on the first call, and gone when checked.
    const state = new Map<string, "present" | "removing" | "gone">([
      ["id-1", "present"],
      ["id-2", "present"],
    ]);
    const calls: Array<{ id: string; checkOnly: boolean }> = [];
    const deprovision = async (entry: ExpiryAccount, opts?: { checkOnly?: boolean }) => {
      const id = entry.identityId ?? "";
      calls.push({ id, checkOnly: Boolean(opts?.checkOnly) });
      const current = state.get(id);
      if (current === "gone") {
        return "not-found" as const;
      }
      if (id === "id-1") {
        state.set(id, "gone");
        return "removed" as const;
      }
      if (!opts?.checkOnly && current === "present") {
        state.set(id, "removing");
        return "pending" as const;
      }
      state.set(id, "gone");
      return "removed" as const;
    };

    const replies: Array<{ text: string; replace: boolean }> = [];
    const reply = async (_url: string | undefined, msg: { text: string }, replace: boolean) => {
      replies.push({ text: msg.text, replace });
    };
    const first = await finishTestDriveAnswers(store, { now: t0, deprovision, reply });
    assert.deepEqual(first, { checked: 1, finished: 0, failed: 0, pending: 1 });
    assert.deepEqual(stored(store).answer?.removedAccounts, [
      "happy.panda2222@testmail.identitysoon.com",
    ]);

    calls.length = 0;
    const second = await finishTestDriveAnswers(store, {
      now: new Date("2026-12-15T11:02:00.000Z"),
      deprovision,
      reply,
    });
    assert.deepEqual(second, { checked: 1, finished: 1, failed: 0, pending: 0 });
    // The account removed on the first tick is not looked up again.
    assert.deepEqual(calls, [{ id: "id-2", checkOnly: true }]);
    assert.equal(replies.length, 1);
    assert.doesNotMatch(replies[0].text, /Could not find/);
    assert.equal(
      replies[0].text,
      "SAF Test Drive accounts have been de-provisioned for the following users happy.panda2222@testmail.identitysoon.com, brave.otter3333@testmail.identitysoon.com",
    );
    assert.equal(stored(store).removedAt, "2026-12-15T11:02:00.000Z");
  });

  it("times out after 10 minutes of pending removal and re-prompts with buttons", async () => {
    const store = memorySafStore();
    await recordTwoAccounts(store);
    const t0 = new Date("2026-12-15T11:00:00.000Z");
    const prompt = { text: "Choose", blocks: [{ type: "actions" }] };
    await requestTestDriveAnswer(
      store,
      { taskGid: TASK, userId: REQUESTER, action: "deprovision", responseUrl: "https://slack.test/r", prompt },
      t0,
    );

    const replies: Array<{ text: string; replace: boolean }> = [];
    const first = await finishTestDriveAnswers(store, {
      now: new Date("2026-12-15T11:00:00.000Z"),
      deprovision: async () => "pending",
      reply: async (_url, msg, replace) => {
        replies.push({ text: msg.text, replace });
      },
    });
    assert.deepEqual(first, { checked: 1, finished: 0, failed: 0, pending: 1 });

    const summary = await finishTestDriveAnswers(store, {
      now: new Date("2026-12-15T11:10:00.000Z"),
      deprovision: async () => "pending",
      reply: async (_url, msg, replace) => {
        replies.push({ text: msg.text, replace });
      },
    });
    assert.deepEqual(summary, { checked: 1, finished: 0, failed: 1, pending: 0 });
    assert.equal(stored(store).answer, undefined);
    assert.equal(replies.length, 2);
    assert.equal(replies[0].replace, true);
    assert.match(replies[1].text, /took too long/);
  });

  it("closes the request when removal timed out but SailPoint already shows the accounts gone", async () => {
    const store = memorySafStore();
    await recordTwoAccounts(store);
    const t0 = new Date("2026-12-15T11:00:00.000Z");
    await requestTestDriveAnswer(
      store,
      { taskGid: TASK, userId: REQUESTER, action: "deprovision", responseUrl: "https://slack.test/r" },
      t0,
    );
    const deprovision = async (_entry: ExpiryAccount, opts?: { checkOnly?: boolean }) =>
      opts?.checkOnly ? ("removed" as const) : ("pending" as const);
    await finishTestDriveAnswers(store, { now: new Date("2026-12-15T11:00:00.000Z"), deprovision, reply: async () => {} });
    const summary = await finishTestDriveAnswers(store, {
      now: new Date("2026-12-15T11:10:00.000Z"),
      deprovision,
      reply: async () => {},
    });
    assert.deepEqual(summary, { checked: 1, finished: 1, failed: 0, pending: 0 });
    assert.ok(stored(store).removedAt);
    assert.equal(stored(store).answer, undefined);
  });

  it("gives internal employee accounts a 90-calendar-day lifetime instead of never expiring", async () => {
    const store = memorySafStore();
    await recordTestDriveAccounts(store, {
      taskGid: TASK,
      slackUserId: REQUESTER,
      createdAt: "2026-12-01T10:00:00.000Z",
      accountType: "internal",
      accounts: [
        {
          account: "happy.panda2222@testmail.identitysoon.com",
          signInName: "happy.panda2222@testmail.identitysoon.com",
          identityId: "id-1",
          codeIssuedAt: "2026-12-01T10:00:00.000Z",
        },
      ],
    });
    let prompted = 0;
    const early = await sweepTestDriveExpiries(store, {
      now: new Date("2026-12-30T10:00:00.000Z"),
      sendPrompt: async () => {
        prompted += 1;
        return { status: "sent", detail: "ok", sentAt: "2026-12-30T10:00:00.000Z" };
      },
    });
    assert.equal(early.prompted, 0);
    assert.equal(prompted, 0);

    const seen: Array<{ accountType?: string }> = [];
    const due = await sweepTestDriveExpiries(store, {
      now: new Date("2027-03-02T10:00:00.000Z"),
      sendPrompt: async (input) => {
        seen.push({ accountType: input.accountType });
        return { status: "sent", detail: "ok", sentAt: "2027-03-02T10:00:00.000Z" };
      },
    });
    assert.equal(due.prompted, 1);
    assert.equal(seen[0]?.accountType, "internal");
  });

  it("caps requester self-service extensions at 2 while allowing admin overrides", async () => {
    const store = memorySafStore();
    await recordTwoAccounts(store);
    const noopDeprovision = async () => assert.fail("extend must not deprovision");

    const first = await decideTestDriveExpiry(
      store,
      { taskGid: TASK, userId: REQUESTER, action: "extend", source: "requester" },
      { now: new Date("2026-12-15T11:00:00.000Z"), deprovision: noopDeprovision },
    );
    assert.equal(first.ok, true);
    assert.equal(stored(store).extensionCount, 1);

    const second = await decideTestDriveExpiry(
      store,
      { taskGid: TASK, userId: REQUESTER, action: "extend", source: "requester" },
      { now: new Date("2026-12-29T11:00:00.000Z"), deprovision: noopDeprovision },
    );
    assert.equal(second.ok, true);
    assert.equal(stored(store).extensionCount, 2);

    // Third requester extension is blocked at click time and decision time.
    const blockedClick = await requestTestDriveAnswer(store, {
      taskGid: TASK,
      userId: REQUESTER,
      action: "extend",
    });
    assert.equal(blockedClick.ok, false);
    assert.match(blockedClick.message, /maximum of 2 self-service extensions/);

    const blockedDecide = await decideTestDriveExpiry(
      store,
      { taskGid: TASK, userId: REQUESTER, action: "extend", source: "requester" },
      { now: new Date("2027-01-12T11:00:00.000Z"), deprovision: noopDeprovision },
    );
    assert.equal(blockedDecide.ok, false);
    assert.match(blockedDecide.message, /maximum of 2 self-service extensions/);

    // Allowlisted admin can still extend past the cap.
    const adminOverride = await requestTestDriveAnswer(store, {
      taskGid: TASK,
      userId: "U0ADMIN0001",
      action: "extend",
      source: "admin",
    });
    assert.equal(adminOverride.ok, true);
    const adminResults: string[] = [];
    const done = await finishTestDriveAnswers(store, {
      now: new Date("2027-01-12T11:00:00.000Z"),
      deprovision: noopDeprovision,
      reply: async () => {},
      adminReply: async (_taskGid, result) => {
        adminResults.push(result.message);
      },
    });
    assert.equal(done.finished, 1);
    assert.equal(stored(store).extensionCount, 3);
    assert.match(adminResults[0] ?? "", /Extended for 10 business days/);
  });

  it("auto-deprovisions expired accounts after 3 unanswered daily reminders and notifies requester and admin channel", async () => {
    const store = memorySafStore();
    await recordTwoAccounts(store);
    const sendPrompt = async () => sent();

    // Days 1, 2, 3 send reminders 1..3.
    const d1 = await sweepTestDriveExpiries(store, { now: new Date("2026-12-15T11:00:00.000Z"), sendPrompt });
    const d2 = await sweepTestDriveExpiries(store, { now: new Date("2026-12-16T11:00:00.000Z"), sendPrompt });
    const d3 = await sweepTestDriveExpiries(store, { now: new Date("2026-12-17T11:00:00.000Z"), sendPrompt });
    assert.equal(d1.prompted, 1);
    assert.equal(d2.prompted, 1);
    assert.equal(d3.prompted, 1);
    assert.equal(stored(store).promptCount, 3);
    assert.equal(stored(store).answer, undefined);

    // Day 4 queues automatic system deprovision instead of prompting a 4th time.
    const d4 = await sweepTestDriveExpiries(store, { now: new Date("2026-12-18T11:00:00.000Z"), sendPrompt });
    assert.equal(d4.prompted, 0);
    assert.equal(d4.autoDeprovisioned, 1);
    assert.equal(stored(store).answer?.action, "deprovision");
    assert.equal(stored(store).answer?.source, "system");
    assert.equal(stored(store).answer?.actorId, "system:auto-deprovision");

    // Tick executes the removal and notifies both requester DM and admin channel.
    const removed: string[] = [];
    const dmNotifications: Array<{ userId: string; text: string }> = [];
    const adminUpdates: string[] = [];
    const tick = await finishTestDriveAnswers(store, {
      now: new Date("2026-12-18T11:01:00.000Z"),
      deprovision: async (entry) => {
        removed.push(entry.identityId ?? "");
      },
      reply: async () => {},
      notifyRequester: async (userId, message) => {
        dmNotifications.push({ userId, text: message.text });
      },
      adminReply: async (_taskGid, result) => {
        adminUpdates.push(result.message);
      },
    });
    assert.equal(tick.finished, 1);
    assert.deepEqual(removed, ["id-1", "id-2"]);
    assert.ok(stored(store).removedAt);
    assert.equal(dmNotifications.length, 1);
    assert.equal(dmNotifications[0]?.userId, REQUESTER);
    assert.match(dmNotifications[0]?.text ?? "", /automatically de-provisioned after 3 unanswered reminders/);
    assert.equal(adminUpdates.length, 1);
    assert.match(adminUpdates[0] ?? "", /automatically de-provisioned after 3 unanswered reminders/);
  });

  it("includes the acting admin's name as a non-mentioning code span on Extend and Deprovision", async () => {
    const store = memorySafStore();
    await recordTestDriveAccounts(store, {
      taskGid: TASK,
      slackUserId: REQUESTER,
      createdAt: CREATED,
      accounts: [{ account: "bold.quokka1234", signInName: "bold.quokka1234", identityId: "id-1" }],
    });

    const extQueued = await requestTestDriveAnswer(
      store,
      { taskGid: TASK, userId: "UADMIN001", action: "extend", source: "admin", actorName: "Mo Malaka" },
      new Date("2026-12-15T11:00:00.000Z"),
    );
    assert.equal(extQueued.ok, true);
    const adminUpdates: string[] = [];
    await finishTestDriveAnswers(store, {
      now: new Date("2026-12-15T11:01:00.000Z"),
      deprovision: async () => {},
      reply: async () => {},
      adminReply: async (_taskGid, result) => {
        adminUpdates.push(result.message);
      },
    });
    assert.equal(adminUpdates.length, 1);
    assert.match(adminUpdates[0] ?? "", /^Extended by `@Mo Malaka` for 10 business days, until 2026-12-29\./);
    assert.doesNotMatch(adminUpdates[0] ?? "", /<@/);

    const depQueued = await requestTestDriveAnswer(
      store,
      { taskGid: TASK, userId: "UADMIN001", action: "deprovision", source: "admin", actorName: "Mo Malaka" },
      new Date("2026-12-15T12:00:00.000Z"),
    );
    assert.equal(depQueued.ok, true);
    await finishTestDriveAnswers(store, {
      now: new Date("2026-12-15T12:01:00.000Z"),
      loadTaskContext: async () => ({
        customerName: "Pfizer",
        emailByAccount: { "bold.quokka1234": "ada@pfizer.com" },
      }),
      deprovision: async () => {},
      reply: async () => {},
      adminReply: async (_taskGid, result) => {
        adminUpdates.push(result.message);
      },
    });
    assert.equal(adminUpdates.length, 2);
    assert.equal(
      adminUpdates[1],
      "SAF Test Drive accounts for Pfizer have been de-provisioned by `@Mo Malaka` for the following users ada@pfizer.com",
    );
    assert.doesNotMatch(adminUpdates[1] ?? "", /<@/);
  });

  it("falls back to existing wording when admin actorName is absent", async () => {
    const store = memorySafStore();
    await recordTestDriveAccounts(store, {
      taskGid: TASK,
      slackUserId: REQUESTER,
      createdAt: CREATED,
      accounts: [{ account: "bold.quokka1234", signInName: "bold.quokka1234", identityId: "id-1" }],
    });

    const res = await decideTestDriveExpiry(
      store,
      { taskGid: TASK, userId: "UADMIN001", action: "deprovision", source: "admin" },
      {
        now: new Date("2026-12-15T12:01:00.000Z"),
        deprovision: async () => {},
        context: { customerName: "Pfizer", emailByAccount: { "bold.quokka1234": "ada@pfizer.com" } },
      },
    );
    assert.equal(res.ok, true);
    assert.equal(
      res.message,
      "SAF Test Drive accounts for Pfizer have been de-provisioned for the following users ada@pfizer.com",
    );
  });
});
