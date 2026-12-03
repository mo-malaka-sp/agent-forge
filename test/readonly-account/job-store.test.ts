import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";

import { fileJobStore, sharedJobStore, type AsanaAccountJob } from "@/lib/readonly-account/asana";
import { createFileStore } from "@/lib/saf-poc/storage";

function job(taskGid: string, email: string): AsanaAccountJob {
  return {
    asanaTaskGid: taskGid,
    user: { id: email.split("@")[0] ?? email, name: "Test Drive", givenName: "Test", familyName: "Drive", email },
    refs: {} as AsanaAccountJob["refs"],
    sailPointTaskId: null,
    processed: false,
    inviteSent: false,
    inviteError: null,
    attempt: 0,
    commented: false,
    detail: "Account requested.",
    createdAt: "2026-12-03T10:00:00.000Z",
  } as AsanaAccountJob;
}

describe("Test Drive job store", () => {
  it("lets two servers that share the table see the same jobs", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "readonly-jobs-"));
    try {
      // Two instances, both reading and writing the same shared table.
      const table = path.join(dir, "shared.json");
      const instanceA = sharedJobStore(createFileStore(table));
      const instanceB = sharedJobStore(createFileStore(table));

      await instanceA.put(job("1214567890123456", "happy.panda2222@testmail.identitysoon.com"));
      const seenByB = await instanceB.load();
      assert.deepEqual(
        seenByB.map((entry) => entry.asanaTaskGid),
        ["1214567890123456"],
      );

      // B moves the job forward; A sees the change.
      await instanceB.put({ ...seenByB[0]!, detail: "2 of 3 accounts ready." });
      assert.equal((await instanceA.load())[0]?.detail, "2 of 3 accounts ready.");
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("writes one job without overwriting the others", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "readonly-jobs-"));
    try {
      const store = sharedJobStore(createFileStore(path.join(dir, "shared.json")));
      await store.put(job("1214567890123456", "a.one@testmail.identitysoon.com"));
      await store.put(job("1214567890123457", "b.two@testmail.identitysoon.com"));
      await store.put({ ...job("1214567890123456", "a.one@testmail.identitysoon.com"), detail: "Done." });
      const jobs = await store.load();
      assert.equal(jobs.length, 2);
      assert.equal(jobs.find((entry) => entry.asanaTaskGid === "1214567890123456")?.detail, "Done.");
      assert.equal(jobs.find((entry) => entry.asanaTaskGid === "1214567890123457")?.detail, "Account requested.");
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("removes a failed job so the task can start again", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "readonly-jobs-"));
    try {
      const store = sharedJobStore(createFileStore(path.join(dir, "shared.json")));
      await store.put(job("1214567890123456", "a.one@testmail.identitysoon.com"));
      await store.remove("1214567890123456");
      assert.deepEqual(await store.load(), []);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("keeps the local file store working for local runs", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "readonly-jobs-"));
    try {
      const store = fileJobStore(path.join(dir, "jobs.json"));
      await store.put(job("1214567890123456", "a.one@testmail.identitysoon.com"));
      assert.equal((await store.load()).length, 1);
      await store.remove("1214567890123456");
      assert.deepEqual(await store.load(), []);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
