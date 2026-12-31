import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  contactEmailsFromNotes,
  intakeFromNotes,
  isInternalRequest,
  requesterNameFromNotes,
  requestTypeFromNotes,
} from "@/lib/readonly-account/asana";

const LINK = "SFDC Opportunity Link: https://sailpoint.lightning.force.com/lightning/r/Opportunity/006VO00000D2yqHYAR/view";

describe("Requester name parsing", () => {
  it("reads the Requester line written by the workflow", () => {
    assert.equal(requesterNameFromNotes("Requester: Mo Malaka\nRequest For: Internal SailPoint employee"), "Mo Malaka");
  });

  it("reads Requester on the same line as Request For in the submission blurb", () => {
    const blurb =
      "A new SAF Test Drive Request has been submitted! Requester: Tim Baker, Request For: Internal SailPoint employee";
    assert.equal(requesterNameFromNotes(blurb), "Tim Baker");
    assert.equal(requestTypeFromNotes(blurb), "internal");
  });

  it("returns empty when the line is missing or still holds an unfilled variable", () => {
    assert.equal(requesterNameFromNotes("Request For: Internal SailPoint employee"), "");
    assert.equal(requesterNameFromNotes("Requester: {Person who used this workflow}"), "");
    assert.equal(requesterNameFromNotes("Requester: <@U0AUACHKTDF>"), "");
  });
});

describe("Main Contact Email(s) parsing", () => {
  it("accepts commas, spaces and semicolons on one line", () => {
    assert.deepEqual(
      contactEmailsFromNotes("Main Contact Email(s): a@x.com, B@X.com; c@x.com d@x.com\n" + LINK),
      ["a@x.com", "b@x.com", "c@x.com", "d@x.com"],
    );
  });

  it("strips the angle brackets from an Outlook Name <email> entry", () => {
    assert.deepEqual(contactEmailsFromNotes(`Main Contact Email(s): Dan Thuss <Dan.Thuss@X.com>\n${LINK}`), [
      "dan.thuss@x.com",
    ]);
  });

  it("reads a quoted name that contains a comma", () => {
    assert.deepEqual(contactEmailsFromNotes(`Main Contact Email(s): "Thuss, Dan" <dan@x.com>\n${LINK}`), ["dan@x.com"]);
  });

  it("reads emails pasted one per line below the label", () => {
    const notes = [
      "Main Contact Email(s):",
      "a@x.com",
      "Dan Thuss <b@x.com>",
      "c@x.com",
      "",
      LINK,
    ].join("\n");
    assert.deepEqual(contactEmailsFromNotes(notes), ["a@x.com", "b@x.com", "c@x.com"]);
  });

  it("stops at a blank line, so later text is not read as a contact email", () => {
    const notes = "Main Contact Email(s): a@x.com\n\nRequester: someone@other.com";
    assert.deepEqual(contactEmailsFromNotes(notes), ["a@x.com"]);
  });

  it("stops at the next Label: line", () => {
    const notes = `Main Contact Email(s): a@x.com\n${LINK}\nNote: owner@other.com`;
    assert.deepEqual(contactEmailsFromNotes(notes), ["a@x.com"]);
  });

  it("removes duplicates regardless of case and keeps the first order", () => {
    assert.deepEqual(contactEmailsFromNotes(`Main Contact Email(s): a@x.com, A@x.com, b@x.com\n${LINK}`), [
      "a@x.com",
      "b@x.com",
    ]);
  });

  it("drops the trailing full stop after an address", () => {
    assert.deepEqual(contactEmailsFromNotes(`Main Contact Email(s): a@x.com.\n${LINK}`), ["a@x.com"]);
  });

  it("returns nothing when the label is missing", () => {
    assert.deepEqual(contactEmailsFromNotes("Slack User ID: U0AUACHKTDF\nnote@x.com"), []);
  });

  it("counts four pasted emails so the request is declined as too many", () => {
    const notes = ["Main Contact Email(s):", "a@x.com", "b@x.com", "c@x.com", "d@x.com", "", LINK].join("\n");
    assert.equal(intakeFromNotes(notes).emailCount, 4);
  });

  it("recognizes internal employee requests and bypasses MNDA and email count", () => {
    const notes = ["Request For: Internal SailPoint employee", "Slack User ID: U0AUACHKTDF"].join("\n");
    assert.equal(requestTypeFromNotes(notes), "internal");
    assert.equal(isInternalRequest(notes), true);
    assert.deepEqual(intakeFromNotes(notes), { mndaSigned: null, emailCount: 0, requestType: "internal" });
    assert.equal(requestTypeFromNotes("Request For: Partner\nSlack User ID: U0AUACHKTDF"), "partner");
    assert.equal(requestTypeFromNotes("Request For: Customer\nSlack User ID: U0AUACHKTDF"), "customer");
  });
});
