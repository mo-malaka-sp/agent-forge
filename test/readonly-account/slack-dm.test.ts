import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  customerEmailTemplate,
  declineDmText,
  expiryAnswerMessage,
  expiryPromptMessage,
  outlookWebDraftUrl,
  sendDeclineDm,
  sendTestDriveDm,
  slackUserIdFromNotes,
  testDriveDmMessage,
  OTP_RESET_URL,
  testDriveDmText,
  type TestDriveDm,
} from "@/lib/readonly-account/slack-dm";

const DM: TestDriveDm = {
  slackUserId: "U0AUACHKTDF",
  accounts: [{ account: "jade.ortiz@testmail.identitysoon.com", code: "261856" }],
  tenantLink: "https://beta-25503.identitynow-demo.com",
};

type Reply = Response | ((method: string, body: Record<string, unknown>) => Response);

// Replies come in order for each Slack method. A method with no queued reply gets ok.
function fakeSlack(queued: Record<string, Reply[]> = {}) {
  const calls: Array<{ method: string; body: Record<string, unknown>; token: string }> = [];
  const sleeps: number[] = [];
  const fetchImpl: typeof fetch = async (url, init) => {
    const method = String(url).split("/").pop() ?? "";
    const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
    const headers = init?.headers as Record<string, string>;
    calls.push({ method, body, token: headers.Authorization });
    const next = queued[method]?.shift();
    if (typeof next === "function") {
      return next(method, body);
    }
    if (next) {
      return next;
    }
    return Response.json(
      method === "conversations.open" ? { ok: true, channel: { id: "D0001" } } : { ok: true, channel: "D0001" },
    );
  };
  return {
    calls,
    sleeps,
    options: {
      token: "xoxb-test-token",
      fetchImpl,
      sleep: async (ms: number) => {
        sleeps.push(ms);
      },
      now: () => Date.parse("2026-12-01T10:00:00.000Z"),
    },
  };
}

describe("Slack User ID from the task description", () => {
  it("reads the plain line the intake form writes", () => {
    assert.equal(slackUserIdFromNotes("Requester: Mo\nSlack User ID: U0AUACHKTDF\n\nThis task"), "U0AUACHKTDF");
  });

  it("accepts Enterprise Grid W-prefixed IDs", () => {
    assert.equal(slackUserIdFromNotes("Slack User ID: W012ABCDEF"), "W012ABCDEF");
  });

  it("returns an empty value when the label is missing or the ID is malformed", () => {
    assert.equal(slackUserIdFromNotes("Requester: Mo"), "");
    assert.equal(slackUserIdFromNotes("Slack User ID: INVALID"), "");
    assert.equal(slackUserIdFromNotes("Slack User ID: X0AUACHKTDF"), "");
  });
});

describe("Test Drive DM", () => {
  it("opens a DM and posts the code, account and expiry", async () => {
    const slack = fakeSlack();
    const result = await sendTestDriveDm(DM, slack.options);
    assert.equal(result.status, "sent");
    assert.equal(result.sentAt, "2026-12-01T10:00:00.000Z");
    assert.deepEqual(
      slack.calls.map((call) => call.method),
      ["conversations.open", "chat.postMessage"],
    );
    assert.deepEqual(slack.calls[0]?.body, { users: "U0AUACHKTDF" });
    assert.equal(slack.calls[1]?.body.channel, "D0001");
    assert.equal(slack.calls[1]?.body.unfurl_links, false);
    assert.equal(slack.calls[0]?.token, "Bearer xoxb-test-token");
  });

  it("never returns the bot token in the result", async () => {
    const slack = fakeSlack();
    const result = await sendTestDriveDm(DM, slack.options);
    assert.doesNotMatch(JSON.stringify(result), /xoxb-test-token/);
  });

  it("does not call Slack when the bot token is not set", async () => {
    const slack = fakeSlack();
    const result = await sendTestDriveDm(DM, { ...slack.options, token: "" });
    assert.equal(result.status, "missing_slack_credentials");
    assert.equal(slack.calls.length, 0);
  });

  it("does not call Slack when the requester has no valid ID", async () => {
    const slack = fakeSlack();
    const result = await sendTestDriveDm({ ...DM, slackUserId: "INVALID" }, slack.options);
    assert.equal(result.status, "invalid_slack_user");
    assert.equal(slack.calls.length, 0);
  });

  it("waits for the rate limit and then sends", async () => {
    const slack = fakeSlack({
      "conversations.open": [new Response("", { status: 429, headers: { "Retry-After": "3" } })],
    });
    const result = await sendTestDriveDm(DM, slack.options);
    assert.equal(result.status, "sent");
    assert.deepEqual(slack.sleeps, [3_000]);
    assert.equal(slack.calls.filter((call) => call.method === "conversations.open").length, 2);
  });

  it("retries a Slack server error and then sends", async () => {
    const slack = fakeSlack({
      "chat.postMessage": [new Response("boom", { status: 503 })],
    });
    const result = await sendTestDriveDm(DM, slack.options);
    assert.equal(result.status, "sent");
    assert.equal(slack.calls.filter((call) => call.method === "chat.postMessage").length, 2);
    assert.deepEqual(slack.sleeps, [1_000]);
  });

  it("reports slack_unavailable after the last retry fails", async () => {
    const slack = fakeSlack({
      "conversations.open": [
        new Response("boom", { status: 500 }),
        new Response("boom", { status: 500 }),
        new Response("boom", { status: 500 }),
      ],
    });
    const result = await sendTestDriveDm(DM, slack.options);
    assert.equal(result.status, "slack_unavailable");
    assert.match(result.detail, /did not answer conversations\.open/);
    assert.equal(slack.calls.length, 3);
  });

  it("does not retry a user that Slack does not know", async () => {
    const slack = fakeSlack({
      "conversations.open": [Response.json({ ok: false, error: "user_not_found" })],
    });
    const result = await sendTestDriveDm(DM, slack.options);
    assert.equal(result.status, "user_not_found");
    assert.equal(slack.calls.length, 1);
  });

  it("explains a missing scope so the fix is clear", async () => {
    const slack = fakeSlack({
      "conversations.open": [Response.json({ ok: false, error: "missing_scope" })],
    });
    const result = await sendTestDriveDm(DM, slack.options);
    assert.equal(result.status, "missing_scope");
    assert.match(result.detail, /im:write/);
  });

  it("reports a rejected token without retrying", async () => {
    const slack = fakeSlack({
      "conversations.open": [Response.json({ ok: false, error: "invalid_auth" })],
    });
    const result = await sendTestDriveDm(DM, slack.options);
    assert.equal(result.status, "not_authorized");
    assert.equal(slack.calls.length, 1);
  });

  it("does not report sent when the post itself is rejected", async () => {
    const slack = fakeSlack({
      "chat.postMessage": [Response.json({ ok: false, error: "channel_not_found" })],
    });
    const result = await sendTestDriveDm(DM, slack.options);
    assert.equal(result.status, "slack_rejected");
    assert.match(result.detail, /channel_not_found/);
  });
});

describe("Decline DM", () => {
  it("sends the reason to the requester", async () => {
    const slack = fakeSlack();
    const result = await sendDeclineDm({ slackUserId: "U0AUACHKTDF", reason: "Tenant unavailable." }, slack.options);
    assert.equal(result.status, "sent");
    const text = String(slack.calls[1]?.body.text);
    assert.match(text, /Hi <@U0AUACHKTDF>,/);
    assert.match(text, /- Status: DECLINED/);
    assert.match(text, /- Reason: Tenant unavailable\./);
  });

  it("escapes Slack control characters so a reason cannot create a mention or link", () => {
    const text = declineDmText({ slackUserId: "U0AUACHKTDF", reason: "Bad <!channel> & <@U999> <https://evil>" });
    assert.match(text, /Reason: Bad &lt;!channel&gt; &amp; &lt;@U999&gt; &lt;https:\/\/evil&gt;/);
    assert.doesNotMatch(text, /<!channel>|<@U999>/);
  });

  it("keeps the reason on one line and caps its length", () => {
    const text = declineDmText({ slackUserId: "U0AUACHKTDF", reason: `line one\nline two ${"x".repeat(600)}` });
    const reasonLine = text.split("\n").find((line) => line.startsWith("- Reason: ")) ?? "";
    assert.match(reasonLine, /^- Reason: line one line two x+$/);
    assert.ok(reasonLine.length <= "- Reason: ".length + 400);
  });

  it("falls back to a plain message when the reason is empty", () => {
    assert.match(declineDmText({ slackUserId: "U0AUACHKTDF", reason: "  " }), /Reason: No specific reason provided\./);
  });

  it("does not call Slack when the requester has no valid ID", async () => {
    const slack = fakeSlack();
    const result = await sendDeclineDm({ slackUserId: "INVALID", reason: "x" }, slack.options);
    assert.equal(result.status, "invalid_slack_user");
    assert.equal(slack.calls.length, 0);
  });
});

describe("Test Drive DM text", () => {
  it("shows each username as a plain_text block so Slack does not link it", () => {
    const message = testDriveDmMessage(DM);
    const plain = (message.blocks ?? []).filter(
      (block) => (block as { text?: { type?: string } }).text?.type === "plain_text" &&
        (block as { type?: string }).type === "section",
    ) as Array<{ text: { text: string } }>;
    assert.deepEqual(plain.map((block) => block.text.text), ["jade.ortiz@testmail.identitysoon.com"]);
    const text = testDriveDmText(DM);
    assert.match(text, /Username: jade\.ortiz@testmail\.identitysoon\.com/);
    assert.match(text, /One-time code: `261856` \(valid for 60 minutes\)/);
    assert.match(text, /Enter the one-time code \(261856\), and set your own password\./);
  });

  it("gives the same sign-in steps in the DM and in the customer email", () => {
    const steps = [
      `1. Browse to our OTP Reset Password experience: ${OTP_RESET_URL}`,
      "2. Select Reset password, then enter your full username (jade.ortiz@testmail.identitysoon.com).",
      "3. Enter the one-time code (261856), and set your own password.",
    ];
    for (const step of steps) {
      assert.ok(testDriveDmText(DM).includes(step), step);
      assert.ok(customerEmailTemplate({ tenantLink: DM.tenantLink, accounts: DM.accounts }).body.includes(step), step);
    }
    assert.doesNotMatch(testDriveDmText(DM), /Problems signing in/);
  });

  it("lists every account with its own code when a request has several", () => {
    const text = testDriveDmText({
      tenantLink: DM.tenantLink,
      accounts: [
        { account: "a.one@testmail.identitysoon.com", code: "111111" },
        { account: "b.two@testmail.identitysoon.com", code: "222222" },
        { account: "c.three@testmail.identitysoon.com", code: "333333" },
      ],
    });
    assert.match(text, /You have 3 accounts\./);
    assert.match(text, /Username 1: a\.one@testmail\.identitysoon\.com\nOne-time code: `111111`/);
    assert.match(text, /Username 2: b\.two@testmail\.identitysoon\.com\nOne-time code: `222222`/);
    assert.match(text, /Username 3: c\.three@testmail\.identitysoon\.com\nOne-time code: `333333`/);
  });

  it("sends one DM for a multi-account request", async () => {
    const slack = fakeSlack();
    const result = await sendTestDriveDm(
      {
        ...DM,
        accounts: [
          { account: "a.one@testmail.identitysoon.com", code: "111111" },
          { account: "b.two@testmail.identitysoon.com", code: "222222" },
        ],
      },
      slack.options,
    );
    assert.equal(result.status, "sent");
    assert.equal(slack.calls.filter((call) => call.method === "chat.postMessage").length, 1);
  });
});

describe("Outlook draft button", () => {
  const draft = { tenantLink: DM.tenantLink, accounts: DM.accounts };

  function button(message: ReturnType<typeof testDriveDmMessage>) {
    const actions = message.blocks?.find((block) => (block as { type?: string }).type === "actions") as {
      elements: Array<{ action_id: string; style?: string; url?: string }>;
    };
    return actions.elements[0]!;
  }

  it("adds a green link button that opens an Outlook web draft", () => {
    const element = button(testDriveDmMessage({ accounts: DM.accounts, tenantLink: DM.tenantLink }));
    assert.equal(element.action_id, "saf_outlook_draft");
    assert.equal(element.style, "primary");
    assert.match(element.url ?? "", /^https:\/\/outlook\.office\.com\/mail\/deeplink\/compose\?/);
  });

  it("can be left out entirely", () => {
    assert.equal(testDriveDmMessage({ accounts: DM.accounts, tenantLink: DM.tenantLink }, "none").blocks, undefined);
  });

  it("prefills the tenant link, username and one-time code, with no recipient", () => {
    const url = new URL(outlookWebDraftUrl(draft));
    const body = (url.searchParams.get("body") ?? "").replace(/\r\n/g, "\n");
    assert.equal(url.searchParams.has("to"), false);
    assert.equal(url.searchParams.get("subject"), "Your SAF Test Drive is ready");
    assert.match(body, /^Hi \[First Name\],/);
    assert.match(body, /Welcome to SAF Test Drive!/);
    assert.match(body, /- Login URL: https:\/\/beta-25503\.identitynow-demo\.com/);
    assert.match(body, /- Username: jade\.ortiz@testmail\.identitysoon\.com/);
    assert.match(body, /- One-time code: 261856 \(Please do not share this code\. It expires 60 minutes after delivery\.\)/);
    assert.match(
      body,
      /1\. Browse to our OTP Reset Password experience: https:\/\/company26548-poc\.identitynow-demo\.com\/r\/default\/flow-selection\n/,
    );
    assert.match(body, /2\. Select Reset password, then enter your full username \(jade\.ortiz@testmail\.identitysoon\.com\)\./);
    assert.match(body, /3\. Enter the one-time code \(261856\), and set your own password\./);
    assert.match(body, /Enjoy the drive,\n\[Your name\]$/);
  });

  it("lists every account with its own code when a request has several", () => {
    const url = new URL(
      outlookWebDraftUrl({
        tenantLink: DM.tenantLink,
        accounts: [
          { account: "a.one@x.test", code: "111111" },
          { account: "b.two@x.test", code: "222222" },
          { account: "c.three@x.test", code: "333333" },
        ],
      }),
    );
    const body = url.searchParams.get("body") ?? "";
    assert.match(body, /- Username 1: a\.one@x\.test\n  One-time code: 111111/);
    assert.match(body, /- Username 3: c\.three@x\.test\n  One-time code: 333333/);
    assert.match(body, /Your evaluation accounts are provisioned and ready/);
  });

  it("stays under Slack's button URL limit with three accounts", () => {
    const three = {
      tenantLink: DM.tenantLink,
      accounts: [
        { account: "a".repeat(60) + "@x.test", code: "111111" },
        { account: "b".repeat(60) + "@x.test", code: "222222" },
        { account: "c".repeat(60) + "@x.test", code: "333333" },
      ],
    };
    assert.ok(outlookWebDraftUrl(three).length < 3000);
  });

  it("sends the DM with the draft button first", async () => {
    const slack = fakeSlack();
    const result = await sendTestDriveDm(DM, slack.options);
    assert.equal(result.status, "sent");
    const posts = slack.calls.filter((call) => call.method === "chat.postMessage");
    assert.equal(posts.length, 1);
    assert.match(JSON.stringify(posts[0]?.body.blocks), /outlook\.office\.com/);
  });

  it("falls back to text only, with the codes, when Slack rejects the blocks", async () => {
    const rejected = () => Response.json({ ok: false, error: "invalid_blocks" });
    const slack = fakeSlack({ "chat.postMessage": [rejected()] });
    const result = await sendTestDriveDm(DM, slack.options);
    assert.equal(result.status, "sent");
    const posts = slack.calls.filter((call) => call.method === "chat.postMessage");
    assert.equal(posts.length, 2);
    assert.equal(posts[1]?.body.blocks, undefined);
    assert.match(String(posts[1]?.body.text), /261856/);
  });

  it("does not hide other Slack errors behind the fallback", async () => {
    const slack = fakeSlack({ "chat.postMessage": [Response.json({ ok: false, error: "channel_not_found" })] });
    const result = await sendTestDriveDm(DM, slack.options);
    assert.equal(result.status, "slack_rejected");
    assert.equal(slack.calls.filter((call) => call.method === "chat.postMessage").length, 1);
  });
});

describe("Expiry prompt", () => {
  it("offers Extend and Deprovision buttons that carry the task id", () => {
    const message = expiryPromptMessage({
      slackUserId: "U0AUACHKTDF",
      taskGid: "1214567890123456",
      accounts: ["a.one@testmail.identitysoon.com", "b.two@testmail.identitysoon.com"],
    });
    const actions = message.blocks?.find((block) => (block as { type?: string }).type === "actions") as {
      elements: Array<{ action_id: string; value: string }>;
    };
    assert.deepEqual(
      actions.elements.map((element) => [element.action_id, element.value]),
      [
        ["saf_expiry_extend", "extend:1214567890123456"],
        ["saf_expiry_deprovision", "deprovision:1214567890123456"],
      ],
    );
    assert.match(message.text, /reached 10 business days/);
  });

  it("replaces an answered prompt with the outcome and no buttons", () => {
    const message = expiryAnswerMessage({
      slackUserId: "U0AUACHKTDF",
      accounts: ["a.one@testmail.identitysoon.com"],
      message: "Extended for 10 business days, until 2026-12-29. We will ask again when it expires.",
    });
    const types = (message.blocks ?? []).map((block) => (block as { type?: string }).type);
    assert.deepEqual(types, ["section", "context"]);
    assert.equal(JSON.stringify(message.blocks).includes("actions"), false);
    assert.match(message.text, /Extended for 10 business days/);
  });
});
