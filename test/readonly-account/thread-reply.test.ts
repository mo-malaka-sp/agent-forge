import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { slackThreadFromNotes } from "@/lib/readonly-account/asana";
import { sendTestDriveDm, sendTestDriveThreadReply } from "@/lib/readonly-account/slack-dm";

type Call = { method: string; body: Record<string, unknown> };

// A fake Slack Web API. conversations.open returns the DM channel D0001. chat.postMessage uses the
// reply the test gives.
function fakeSlack(postReply: () => Response = () => Response.json({ ok: true, ts: "1796929610.958220" })) {
  const calls: Call[] = [];
  const fetchImpl: typeof fetch = async (url, init) => {
    const method = String(url).split("/").pop() ?? "";
    const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
    calls.push({ method, body });
    if (method === "conversations.open") {
      return Response.json({ ok: true, channel: { id: "D0001" } });
    }
    return postReply();
  };
  return { calls, options: { token: "xoxb-test-token", fetchImpl, sleep: async () => {} } };
}

const THREAD = {
  channel: "C0CFXQTLT6Y",
  threadTs: "1796929610.958219",
  slackUserId: "U0AUACHKTDF",
  dmLink: "https://sailpoint.slack.com/archives/D0001",
};

describe("Test Drive thread reply", () => {
  it("replies in the submission thread, names the requester, and links to the DM", async () => {
    const slack = fakeSlack();
    const result = await sendTestDriveThreadReply(THREAD, slack.options);
    assert.equal(result.status, "sent");
    assert.equal(slack.calls.length, 1);
    assert.equal(slack.calls[0]?.method, "chat.postMessage");
    assert.equal(slack.calls[0]?.body.channel, "C0CFXQTLT6Y");
    assert.equal(slack.calls[0]?.body.thread_ts, "1796929610.958219");
    assert.equal(
      slack.calls[0]?.body.text,
      "<@U0AUACHKTDF> Your SAF Test Drive access details were sent by direct message. <https://sailpoint.slack.com/archives/D0001|Open your DM>",
    );
  });

  it("never carries an email, a username or a reset code", async () => {
    const slack = fakeSlack();
    await sendTestDriveThreadReply(THREAD, slack.options);
    const text = String(slack.calls[0]?.body.text);
    assert.doesNotMatch(text, /mail|testmail|\b\d{6}\b|\.\w+\d{4}/);
  });

  it("rejects a malformed thread timestamp without calling Slack", async () => {
    const slack = fakeSlack();
    const result = await sendTestDriveThreadReply({ ...THREAD, threadTs: "1796929610958219" }, slack.options);
    assert.equal(result.status, "invalid_thread");
    assert.equal(slack.calls.length, 0);
  });

  it("rejects a DM link that is not a direct message channel", async () => {
    const slack = fakeSlack();
    const result = await sendTestDriveThreadReply(
      { ...THREAD, dmLink: "https://sailpoint.slack.com/archives/C0CFXQTLT6Y" },
      slack.options,
    );
    assert.equal(result.status, "invalid_thread");
    assert.equal(slack.calls.length, 0);
  });

  it("reports a Slack refusal without throwing", async () => {
    const slack = fakeSlack(() => Response.json({ ok: false, error: "channel_not_found" }));
    const result = await sendTestDriveThreadReply(THREAD, slack.options);
    assert.equal(result.status, "slack_rejected");
  });

  it("a sent DM reports the direct message channel it went to", async () => {
    const slack = fakeSlack();
    const result = await sendTestDriveDm(
      {
        slackUserId: "U0AUACHKTDF",
        account: { account: "jade.ortiz@testmail.identitysoon.com", code: "261856" },
        tenantLink: "https://beta-25503.identitynow-demo.com",
      },
      slack.options,
    );
    assert.equal(result.status, "sent");
    assert.equal(result.channel, "D0001");
  });
});

describe("Slack Thread TS line in the task description", () => {
  it("reads the channel and the thread timestamp from a Slack permalink", () => {
    const notes = "Slack User ID: U0AUACHKTDF\nSlack Thread TS: https://sailpoint.slack.com/archives/C0CFXQTLT6Y/p1796929610958219\n\nThis task";
    assert.deepEqual(slackThreadFromNotes(notes), {
      host: "sailpoint.slack.com",
      channel: "C0CFXQTLT6Y",
      threadTs: "1796929610.958219",
    });
  });

  it("accepts the enterprise host as well", () => {
    const notes = "Slack Thread TS: https://sailpoint.enterprise.slack.com/archives/C0CK03K8QF3/p1796765067972779";
    assert.equal(slackThreadFromNotes(notes)?.host, "sailpoint.enterprise.slack.com");
  });

  it("returns null when the line is missing", () => {
    assert.equal(slackThreadFromNotes("Slack User ID: U0AUACHKTDF"), null);
  });

  it("returns null for a timestamp instead of a permalink", () => {
    assert.equal(slackThreadFromNotes("Slack Thread TS: 1796929610.958219"), null);
  });

  it("returns null when the permalink does not have 16 digits", () => {
    assert.equal(
      slackThreadFromNotes("Slack Thread TS: https://sailpoint.slack.com/archives/C0CFXQTLT6Y/p17969296109582"),
      null,
    );
  });
});
