import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  customerDraftUrl,
  declineThreadText,
  expiryAnswerMessage,
  expiryPromptMessage,
  sendDeclineThreadReply,
  sendTestDriveDm,
  slackUserIdFromNotes,
  testDriveDmMessage,
  OTP_RESET_URL,
  type TestDriveDm,
} from "@/lib/readonly-account/slack-dm";

const DM: TestDriveDm = {
  slackUserId: "U0AUACHKTDF",
  account: { account: "jade.ortiz@testmail.identitysoon.com", code: "261856" },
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

describe("Decline notice", () => {
  it("posts the reason in the submission thread, with no DM", async () => {
    const slack = fakeSlack();
    const result = await sendDeclineThreadReply(
      { channel: "C0CFXQTLT6Y", threadTs: "1796929610.958219", slackUserId: "U0AUACHKTDF", reason: "Tenant unavailable." },
      slack.options,
    );
    assert.equal(result.status, "sent");
    assert.deepEqual(
      slack.calls.map((call) => call.method),
      ["chat.postMessage"],
    );
    assert.equal(slack.calls[0]?.body.channel, "C0CFXQTLT6Y");
    assert.equal(slack.calls[0]?.body.thread_ts, "1796929610.958219");
    const text = String(slack.calls[0]?.body.text);
    assert.match(text, /Hi <@U0AUACHKTDF>,/);
    assert.match(text, /- Status: DECLINED/);
    assert.match(text, /- Reason: Tenant unavailable\./);
    assert.doesNotMatch(text, /Next Steps|saf-testdrive-requests/);
  });

  it("escapes Slack control characters so a reason cannot create a mention or link", () => {
    const text = declineThreadText({ slackUserId: "U0AUACHKTDF", reason: "Bad <!channel> & <@U999> <https://evil>" });
    assert.match(text, /Reason: Bad &lt;!channel&gt; &amp; &lt;@U999&gt; &lt;https:\/\/evil&gt;/);
    assert.doesNotMatch(text, /<!channel>|<@U999>/);
  });

  it("keeps the reason on one line and caps its length", () => {
    const text = declineThreadText({ slackUserId: "U0AUACHKTDF", reason: `line one\nline two ${"x".repeat(600)}` });
    const reasonLine = text.split("\n").find((line) => line.startsWith("- Reason: ")) ?? "";
    assert.match(reasonLine, /^- Reason: line one line two x+$/);
    assert.ok(reasonLine.length <= "- Reason: ".length + 400);
  });

  it("falls back to a plain message when the reason is empty", () => {
    assert.match(declineThreadText({ slackUserId: "U0AUACHKTDF", reason: "  " }), /Reason: No specific reason provided\./);
  });

  it("does not call Slack when the requester has no valid ID", async () => {
    const slack = fakeSlack();
    const result = await sendDeclineThreadReply(
      { channel: "C0CFXQTLT6Y", threadTs: "1796929610.958219", slackUserId: "INVALID", reason: "x" },
      slack.options,
    );
    assert.equal(result.status, "invalid_slack_user");
    assert.equal(slack.calls.length, 0);
  });
});

describe("Test Drive DM message", () => {
  it("keeps the text and adds a button that opens the draft to the customer", () => {
    const message = testDriveDmMessage({ ...DM, account: { ...DM.account, email: "buyer@acme.example" } });
    assert.match(message.text, /Username: `jade\.ortiz@testmail\.identitysoon\.com`/);
    assert.match(message.text, /One-time code: `261856` \(valid for 72 hours\)/);
    const actions = (
      message.blocks as Array<{
        type: string;
        elements?: Array<{ action_id: string; text?: { text: string }; url: string }>;
      }>
    ).find((block) => block.type === "actions");
    const draft = new URL(actions?.elements?.[0]?.url ?? "");
    assert.equal(actions?.elements?.[0]?.action_id, "saf_outlook_draft");
    assert.equal(actions?.elements?.[0]?.text?.text, "Draft email in Outlook Online");
    assert.equal(draft.origin + draft.pathname, "https://outlook.office.com/mail/deeplink/compose");
    assert.equal(draft.searchParams.get("to"), "buyer@acme.example");
  });

  it("addresses the draft to the customer and puts the account details in the body", () => {
    const url = new URL(
      customerDraftUrl({
        ...DM,
        customerName: "Acme Corp",
        account: { ...DM.account, email: "buyer@acme.example" },
      }) ?? "",
    );
    assert.equal(url.searchParams.get("subject"), "SailPoint Agentic Fabric Test Drive");
    const body = url.searchParams.get("body") ?? "";
    assert.match(body, /Username: jade\.ortiz@testmail\.identitysoon\.com/);
    assert.match(body, /One-time code: 261856/);
    assert.ok(body.includes(DM.tenantLink));
  });

  it("uses the approved email text, with the account details filled in", () => {
    const url = new URL(
      customerDraftUrl({
        slackUserId: "U0AUACHKTDF",
        tenantLink: "https://company26548-poc.identitynow-demo.com",
        account: { account: "lively.lemur5837", code: "976373" },
      }) ?? "",
    );
    assert.equal(
      url.searchParams.get("body"),
      [
        "Welcome to SailPoint’s Agentic Fabric Test Drive!",
        "",
        "Your evaluation account is provisioned and ready. Your sign-in details are below:",
        "",
        "Account details:",
        "- Login URL: https://company26548-poc.identitynow-demo.com",
        "- Username: lively.lemur5837",
        "- One-time code: 976373 (This code will expire within 72 hours)",
        "",
        "To sign in:",
        "1. Browse to our OTP Reset Password experience: https://company26548-poc.identitynow-demo.com/r/default/flow-selection",
        "2. Select Reset password, then enter the username listed above.",
        "3. Enter the one-time code. You will be prompted to set your own password.",
        "4. Once your password is changed, sign in to the Test Drive using your new credentials: https://company26548-poc.identitynow-demo.com",
        "",
        "Important:",
        "- These credentials are assigned to you individually. Please do not share them with anyone else.",
        "- This evaluation account is active for 10 business days and will be deprovisioned once the evaluation period ends.",
        "",
        "We're glad to have you on board and look forward to your feedback!",
        "",
        "Enjoy the drive,",
      ].join("\n"),
    );
  });

  it("leaves the To line out when the customer email is not a plain address", () => {
    const url = new URL(
      customerDraftUrl({ ...DM, account: { ...DM.account, email: "Mo Malaka <mo@acme.example>" } }) ?? "",
    );
    assert.equal(url.searchParams.get("to"), null);
  });

  it("leaves the button out when the draft is too long for a Slack button, and the DM still has its text", () => {
    const message = testDriveDmMessage({ ...DM, tenantLink: `https://${"x".repeat(2600)}.example.com` });
    assert.equal(message.blocks, undefined);
    assert.match(message.text, /Username: `jade\.ortiz@testmail\.identitysoon\.com`/);
  });

  it("sends plain text with no button when the draft option is off", () => {
    const message = testDriveDmMessage(DM, { draft: false });
    assert.equal(message.blocks, undefined);
  });

  it("sends the DM again as plain text when Slack rejects the button block", async () => {
    const slack = fakeSlack({ "chat.postMessage": [Response.json({ ok: false, error: "invalid_blocks" })] });
    const result = await sendTestDriveDm(DM, slack.options);
    assert.equal(result.status, "sent");
    const posts = slack.calls.filter((call) => call.method === "chat.postMessage");
    assert.equal(posts.length, 2);
    assert.ok(Array.isArray(posts[0]?.body.blocks));
    assert.equal(posts[1]?.body.blocks, undefined);
    assert.match(String(posts[1]?.body.text), /261856/);
  });

  it("names the customer in the header and shows the customer email", () => {
    const text = testDriveDmMessage({
      ...DM,
      customerName: "Acme Corp",
      account: { ...DM.account, email: "buyer@acme.example" },
    }).text;
    assert.ok(text.startsWith("*Test Drive is ready for Acme Corp*"));
    assert.ok(text.includes("Customer email: buyer@acme.example"));
  });

  it("falls back to a generic header and leaves out the email line when neither is known", () => {
    const text = testDriveDmMessage(DM).text;
    assert.ok(text.startsWith("*Your SAF Test Drive is ready*"));
    assert.doesNotMatch(text, /Customer email/);
  });

  it("escapes the customer name so text from the form cannot create a mention or link", () => {
    const text = testDriveDmMessage({ ...DM, customerName: "<!channel> <https://evil.example|x>" }).text;
    assert.doesNotMatch(text, /<!channel>/);
    assert.doesNotMatch(text, /<https:\/\/evil/);
  });

  it("gives the sign-in steps in order, ending with the tenant link", () => {
    const text = testDriveDmMessage(DM).text;
    const steps = [
      `1. Browse to our OTP Reset Password experience: ${OTP_RESET_URL}`,
      "2. Select Reset password, then enter the username listed above.",
      "3. Enter the one-time code. You will be prompted to set your own password.",
      `4. Once your password is changed, sign in to the Test Drive using your new credentials: ${DM.tenantLink}`,
    ];
    let position = 0;
    for (const step of steps) {
      const found = text.indexOf(step, position);
      assert.ok(found >= position, step);
      position = found + step.length;
    }
    assert.match(
      text,
      /Send the following credentials and instructions to the customer\n```\nSubject: SailPoint Agentic Fabric Test Drive\n\nWelcome to SailPoint’s Agentic Fabric Test Drive!/,
    );
    assert.match(text, /One-time code: 261856 \(This code will expire within 72 hours\)/);
  });

  it("addresses the copyable credentials block to the customer email when known", () => {
    const text = testDriveDmMessage({ ...DM, account: { ...DM.account, email: "buyer@acme.example" } }).text;
    assert.match(
      text,
      /Send the following credentials and instructions to buyer@acme\.example\n```\nTo: buyer@acme\.example\nSubject: SailPoint Agentic Fabric Test Drive\n\nWelcome to SailPoint’s Agentic Fabric Test Drive!/,
    );
  });

  it("renders a personal DM with no email copy or Outlook button for internal employees", () => {
    const message = testDriveDmMessage({ ...DM, internal: true });
    assert.equal(message.blocks, undefined);
    assert.match(message.text, /personal Test Drive credentials/);
    assert.match(message.text, /do not share/);
    assert.match(message.text, /expire after 90 days/);
    assert.match(message.text, /Username: `jade\.ortiz@testmail\.identitysoon\.com`/);
    assert.match(message.text, /One-time code: `261856` \(valid for 72 hours\)/);
    assert.doesNotMatch(message.text, /```/);
    assert.doesNotMatch(message.text, /Send the following/);
  });

  it("sends one DM per account, through the same send path", async () => {
    const slack = fakeSlack();
    const result = await sendTestDriveDm(DM, slack.options);
    assert.equal(result.status, "sent");
    const posts = slack.calls.filter((call) => call.method === "chat.postMessage");
    assert.equal(posts.length, 1);
    assert.ok(Array.isArray(posts[0]?.body.blocks));
    assert.match(String(posts[0]?.body.text), /261856/);
  });
});

describe("Expiry prompt", () => {
  it("omits Extend when self-service cap is reached and warns on the final reminder", () => {
    const message = expiryPromptMessage({
      slackUserId: "U0AUACHKTDF",
      taskGid: "1214567890123456",
      accounts: [{ account: "bold.quokka7344", email: "buyer@acme.example" }],
      customerName: "Acme Corp",
      canExtend: false,
      reminderNumber: 3,
      maxReminders: 3,
    });
    const blocks = (message.blocks ?? []) as Array<{ type: string; elements?: Array<{ action_id?: string; text?: string }> }>;
    const actions = blocks.find((block) => block.type === "actions")?.elements ?? [];
    assert.equal(actions.length, 1);
    assert.equal(actions[0]?.action_id, "saf_expiry_deprovision");
    const contexts = blocks
      .filter((block) => block.type === "context")
      .map((block) => block.elements?.[0]?.text ?? "")
      .join("\n");
    assert.match(contexts, /Maximum of 2 self-service extensions reached/);
    assert.match(contexts, /Final reminder \(3 of 3\)/);
  });

  it("shows 90 days and Extend 90 days for internal employee expiry prompts", () => {
    const message = expiryPromptMessage({
      slackUserId: "U0AUACHKTDF",
      taskGid: "1214567890123456",
      accounts: [{ account: "bold.quokka7344" }],
      accountType: "internal",
    });
    assert.match(message.text, /reached 90 days/);
    const blocks = (message.blocks ?? []) as Array<{ type: string; elements?: Array<{ text?: { text?: string } }> }>;
    const actions = blocks.find((block) => block.type === "actions")?.elements ?? [];
    assert.equal(actions[0]?.text?.text, "Extend 90 days");
  });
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

  it("names the customer and shows each account's email beside it", () => {
    const message = expiryPromptMessage({
      slackUserId: "U0AUACHKTDF",
      taskGid: "1214567890123456",
      customerName: "Acme Corp",
      accounts: [
        { account: "a.one@testmail.identitysoon.com", email: "buyer@acme.example" },
        { account: "b.two@testmail.identitysoon.com" },
      ],
    });
    const section = JSON.stringify(message.blocks);
    assert.ok(section.includes("for *Acme Corp* reached 10 business days"));
    assert.ok(section.includes("- `a.one@testmail.identitysoon.com` (buyer@acme.example)"));
    assert.ok(section.includes("- `b.two@testmail.identitysoon.com`"));
    assert.match(message.text, /for Acme Corp/);
  });

  it("escapes the customer name and email so form text cannot create a mention or link", () => {
    const message = expiryPromptMessage({
      slackUserId: "U0AUACHKTDF",
      taskGid: "1214567890123456",
      customerName: "<!channel> <https://evil.example|x>",
      accounts: [{ account: "a.one@testmail.identitysoon.com", email: "<@U0ATTACKER>@acme.example" }],
    });
    const section = JSON.stringify(message.blocks);
    assert.equal(section.includes("<!channel>"), false);
    assert.equal(section.includes("<https://evil"), false);
    assert.equal(section.includes("<@U0ATTACKER>"), false);
  });

  it("still accepts plain account names, with no customer name or email", () => {
    const message = expiryPromptMessage({
      slackUserId: "U0AUACHKTDF",
      taskGid: "1214567890123456",
      accounts: ["a.one@testmail.identitysoon.com"],
    });
    const section = JSON.stringify(message.blocks);
    assert.ok(section.includes("- `a.one@testmail.identitysoon.com`"));
    assert.equal(section.includes(" for *"), false);
    assert.match(message.text, /^SAF Test Drive account expiry: a\.one/);
  });

  it("replaces an answered prompt with the outcome and no buttons", () => {
    const message = expiryAnswerMessage({
      slackUserId: "U0AUACHKTDF",
      accounts: ["a.one@testmail.identitysoon.com"],
      message: "Extended for 10 business days, until 2026-12-29. We will ask again when it expires.",
    });
    const types = (message.blocks ?? []).map((block) => (block as { type?: string }).type);
    assert.deepEqual(types, ["section"]);
    assert.equal(JSON.stringify(message.blocks).includes("actions"), false);
    assert.equal(JSON.stringify(message.blocks).includes("Your SAF Test Drive account"), false);
    assert.match(message.text, /Extended for 10 business days/);
  });
});
