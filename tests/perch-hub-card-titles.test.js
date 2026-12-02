/**
 * The Chat tab's session cards in new mode: ONE title rule, everywhere —
 * the session's label, else the first message its transcript starts with, else
 * "Untitled session" (shared/session-cards.js sessionCardModel).
 *
 * Owner report (phone screenshots): most sessions read "Untitled session" even
 * though their transcripts have a first message, because the client's listRows()
 * dropped the `firstMessage` /roost now supplies, and the Archived list never
 * passed one at all. This file runs the WHOLE emitted Perch client in the vm
 * harness (tests/fixtures/perch-hub-vm.mjs) with the session sheet present — the
 * new shell — and reads the titles off the real cards.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { mountHub, makeResponse, findByClass } from "./fixtures/perch-hub-vm.mjs";

const LIVE_SID = "perchlive-11112222";
const NAMED_SID = "perchlive-33334444";
const NOTHING_SID = "perchlive-55556666";
const ARCHIVED_SID = "perchlive-77778888";
const ARCHIVED_NAMED_SID = "perchlive-99990000";

const ROOST = {
  birds: [{
    id: "fern", name: "Fern assistant", perch_attached: true, state: "idle",
    sessions: [
      // An unnamed session whose transcript starts with this message: /roost
      // carries it as firstMessage (routes/perch.js).
      { sessionId: LIVE_SID, state: "hibernating", cardId: null, pendingUi: false, label: null,
        firstMessage: "Book the dolphin tour for Saturday", projectId: null, lastActivityAt: "2026-10-29 12:00:00" },
      // A named one: the label wins, and no first message was read for it.
      { sessionId: NAMED_SID, state: "hibernating", cardId: null, pendingUi: false, label: "Plan the garden beds",
        firstMessage: null, projectId: null, lastActivityAt: "2026-10-28 12:00:00" },
      // Neither: no transcript yet, so the card reads "Untitled session".
      { sessionId: NOTHING_SID, state: "hibernating", cardId: null, pendingUi: false, label: null,
        firstMessage: null, projectId: null, lastActivityAt: "2026-10-27 12:00:00" },
    ],
  }],
  occupiedCardIds: [],
  archived: [
    { sessionId: ARCHIVED_SID, botId: "fern", botName: "Fern assistant", label: null,
      firstMessage: "Ask the vet about the limp", state: "hibernating", archivedAt: "2026-10-20 12:00:00" },
    { sessionId: ARCHIVED_NAMED_SID, botId: "fern", botName: "Fern assistant", label: "Put away",
      firstMessage: null, state: "hibernating", archivedAt: "2026-10-19 12:00:00" },
  ],
};

/** Every .ph-row-title's text, in document order. */
function titles(node, out = []) {
  if (!node) return out;
  if (String(node.className || "").split(" ").includes("ph-row-title")) out.push(node.textContent);
  for (const c of node.children || []) titles(c, out);
  return out;
}

/** The <a> of the card holding this title (the live list's cards are links). */
function cardTitles(root) {
  return titles(root);
}

const liveList = (hub) => findByClass(hub.els["perch-list-body"], "ph-list");
const archivedList = (hub) => {
  const lists = [];
  const walk = (n) => {
    if (!n) return;
    if (String(n.className || "").split(" ").includes("archived-list")) lists.push(n);
    for (const c of n.children || []) walk(c);
  };
  walk(hub.els["perch-list-body"]);
  return lists[0] || null;
};

async function mountCards() {
  const hub = await mountHub({
    sheet: true,
    fetchImpl: (method, path) => (path === "/roost"
      ? makeResponse(200, ROOST)
      : makeResponse(200, {})),
  });
  return hub;
}

test("the Chat list's cards: an unnamed session with a transcript reads its first message", async () => {
  const hub = await mountCards();
  const ul = liveList(hub);
  assert.ok(ul, "the live list rendered as cards (new mode)");
  // Newest first: the three live sessions, by lastActivityAt.
  assert.deepEqual(cardTitles(ul), [
    "Book the dolphin tour for Saturday",
    "Plan the garden beds",
    "Untitled session",
  ]);
});

test("the Archived cards: an unnamed archived session with a transcript reads its first message", async () => {
  const hub = await mountCards();
  const ul = archivedList(hub);
  assert.ok(ul, "the Archived toggle's list rendered");
  assert.deepEqual(cardTitles(ul), [
    "Ask the vet about the limp",
    "Put away",
  ], "the archived list passes firstMessage through too (it used to pass none)");
});