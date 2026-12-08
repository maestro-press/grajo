// #73 step 3, audit item 9: the owner-only refusal every blog and sharing tool reuses says it is never
// allowed for a bot and what the user can do instead.
import { test } from "node:test";
import assert from "node:assert/strict";
import { ShareRefusal } from "../servers/shared/project-share-scope.js";

test("owner_only: never allowed for a bot, and the user can do it from the dashboard", () => {
  const m = new ShareRefusal("owner_only").message;
  assert.equal(m, "Tool refused: this tool is for the owner only, and bots may not call it. This is never allowed. "
    + "Next: tell the user to do this themselves from the Crow dashboard.");
});

test("the other share refusals are unchanged", () => {
  assert.equal(new ShareRefusal("read_only").message, "This bot's share of that project is read-only.");
  assert.equal(new ShareRefusal("home_only").message, "That tool is for the bot's own project only.");
});
