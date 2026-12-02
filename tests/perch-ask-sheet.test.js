// #101, the Perch question cards (owner-approved design, 2026-12-02): ONE
// docked sheet per card (head / body / foot, and only the body scrolls), one
// question at a time with Back and Next, a Send that never LOOKS disabled, a
// Selected that is not colour alone, the fold while you type, the display-only
// em-dash cleanup, and the plain-word tool chip.
//
// Harness: tests/fixtures/perch-hub-vm.mjs — the WHOLE emitted client script in
// a vm context against a fake DOM and a scripted perch-api, so these are the
// real renderAsk/renderAskCombined/appendToolChip code paths, driven by the
// same SSE frames the engine sends.
//
// Card DELIVERY is #271/#273's and is pinned elsewhere (perch-hub-ask-race):
// every assertion here about a posted answer is about its payload — the same
// answers[] posted ONCE, with option LABELS byte-verbatim.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mountHub, openChatSession, FakeEventSource, stdFetch, makeResponse } from "./fixtures/perch-hub-vm.mjs";

/** Every descendant whose className list contains `cls`, depth-first. */
function byClass(node, cls, out = []) {
  if (!node || typeof node !== "object") return out;
  if (typeof node.className === "string" && node.className.split(/\s+/).indexOf(cls) >= 0) out.push(node);
  for (const c of node.children || []) byClass(c, cls, out);
  return out;
}
const one = (root, cls) => {
  const hits = byClass(root, cls);
  assert.equal(hits.length, 1, "expected exactly one ." + cls + ", found " + hits.length);
  return hits[0];
};
/** A container's text, flattened the way a browser reads it. */
const text = (node) => (node.children || []).map((c) => (c.textContent || "") + text(c)).join("");

const TWO_Q = [
  {
    question: "Which material — side panels?",
    options: [
      { label: "Acrylic — 3 mm", description: "Clear — cheapest, scratches easily" },
      { label: "Plywood 6mm" },
    ],
  },
  { question: "Which parts?", multiSelect: true, options: [{ label: "Rails" }, { label: "Fans" }] },
];

const askCard = (hub) => hub.els["perch-ask"].children[0];
const answerPosts = (hub) => hub.fetchCalls.filter((c) => c.method === "POST" && c.path.endsWith("/answer"));

async function openWith(frame) {
  const hub = await mountHub({ fetchImpl: stdFetch() });
  await openChatSession(hub);
  FakeEventSource.instances[FakeEventSource.instances.length - 1]._serverFrame("ask_user", frame);
  await new Promise((r) => setTimeout(r, 0));
  return hub;
}

// ─── rule 6: several questions, one at a time ──────────────────────────────

test("several questions come one at a time: a step line, Back/Next/Send answers, and Cancel on every step", async () => {
  const hub = await openWith({ requestId: "q1", method: "questions", questions: TWO_Q });
  const card = askCard(hub);
  const primary = one(card, "ask-send");

  assert.equal(one(card, "ask-stepword").textContent, "Question 1 of 2");
  assert.equal(one(card, "ask-q").textContent, "Which material, side panels?",
    "the question on screen is Q1, its em dash displayed as a comma");
  assert.equal(byClass(card, "ask-opt").length, 2, "Q1's options only");
  assert.equal(byClass(card, "quiet").filter((b) => b.textContent === "Back" && !b.hidden).length, 0,
    "no Back on the first question — the button is in the card from the start, hidden");
  assert.equal(primary.textContent, "Next");
  assert.equal(byClass(card, "quiet").filter((b) => b.textContent === "Cancel").length, 1,
    "Cancel is on every step");

  byClass(card, "ask-opt")[0].onclick();                 // Q1: Acrylic — 3 mm
  primary.onclick();                                     // → question 2
  assert.equal(one(card, "ask-stepword").textContent, "Question 2 of 2");
  assert.equal(one(card, "ask-q").textContent, "Which parts?");
  assert.equal(one(card, "ask-multi").textContent, "Pick all that apply", "a multi-select question says so");
  assert.equal(byClass(card, "quiet").filter((b) => b.textContent === "Back" && !b.hidden).length, 1,
    "Back appears from the second question on");
  assert.equal(primary.textContent, "Send answers", "the last question's action is Send answers");

  // Back keeps what was answered, and comes forward again the same way.
  byClass(card, "quiet").filter((b) => b.textContent === "Back")[0].onclick();
  assert.equal(one(card, "ask-q").textContent, "Which material, side panels?");
  assert.match(byClass(card, "ask-opt")[0].className, /\bsel\b/, "the answer is kept across Back");
  assert.deepEqual(answerPosts(hub), [], "nothing is posted until the whole card is sent");
  primary.onclick();                                     // forward again
  byClass(card, "ask-opt")[1].onclick();                 // Q2: Fans

  primary.onclick();
  await new Promise((r) => setTimeout(r, 0));
  const posts = answerPosts(hub);
  assert.equal(posts.length, 1, "answers[] is posted ONCE, at the end");
  assert.deepEqual(JSON.parse(posts[0].opts.body), {
    requestId: "q1",
    answers: [
      // The LABEL is echoed byte-verbatim (an em dash and all): the engine
      // matches it against what pi sent. The question text is what arrived.
      { question: "Which material — side panels?", selected: ["Acrylic — 3 mm"], other: null },
      { question: "Which parts?", selected: ["Fans"], other: null },
    ],
  });
  assert.equal(hub.els["perch-ask"].children.length, 0, "a delivered answer retires the card");
});

// ─── rule 5: Send never looks disabled ─────────────────────────────────────

test("Send is never `disabled`; the hint says what is missing, and tapping Send when not ready sends nothing and focuses the question", async () => {
  const hub = await openWith({ requestId: "q2", method: "questions", questions: TWO_Q });
  const card = askCard(hub);
  const primary = one(card, "ask-send");

  assert.equal(primary.disabled, false, "the Send action is never `disabled`");
  assert.equal(primary.getAttribute("aria-disabled"), "true", "it is aria-disabled instead — full contrast");
  assert.equal(text(one(card, "ask-hint")), "2 questions left before you can send.");
  // The info icon is decoration: aria-hidden, and the words carry the meaning.
  const hintIcon = one(card, "ask-hint").children[0];
  assert.match(String(hintIcon.getAttribute("class")), /ask-ico/);
  assert.equal(hintIcon.getAttribute("aria-hidden"), "true");

  primary.onclick();                                     // not ready
  await new Promise((r) => setTimeout(r, 0));
  assert.deepEqual(answerPosts(hub), [], "tapping Send when not ready sends nothing");
  assert.equal(hub.doc.activeElement, one(card, "ask-q"), "focus moved to the unanswered question");
  assert.equal(one(card, "ask-stepword").textContent, "Question 1 of 2", "and nothing advanced");

  byClass(card, "ask-opt")[0].onclick();                 // Q1 answered
  assert.equal(primary.getAttribute("aria-disabled"), "false", "next is live now");
  assert.equal(text(one(card, "ask-hint")), "1 question left before you can send.",
    "one question left, singular");

  primary.onclick();                                     // → step 2, nothing answered there
  assert.equal(primary.getAttribute("aria-disabled"), "true");
  assert.equal(primary.disabled, false);
  assert.equal(text(one(card, "ask-hint")), "1 question left before you can send.");
});

test("one question: the hint is its own sentence and the action reads Send answer", async () => {
  const hub = await openWith({
    requestId: "q3", method: "questions",
    questions: [{ question: "Which material?", options: [{ label: "Acrylic" }, { label: "Plywood" }] }],
  });
  const card = askCard(hub);
  assert.equal(one(card, "ask-send").textContent, "Send answer");
  assert.equal(text(one(card, "ask-hint")), "Pick an option or type your own answer to send.");
  assert.equal(byClass(card, "ask-stepword")[0].hidden, true, "no step line for a single question");
  byClass(card, "ask-opt")[1].onclick();
  assert.equal(one(card, "ask-hint").hidden, true, "ready: the hint line goes away");
  assert.equal(one(card, "ask-send").getAttribute("aria-disabled"), "false");
});

// ─── rule 7: Selected is never colour only ────────────────────────────────

test("a picked option has a tick in its mark, the word Selected, aria-pressed, and a square mark when several are allowed", async () => {
  const hub = await openWith({ requestId: "q4", method: "questions", questions: TWO_Q });
  const card = askCard(hub);
  let opts = byClass(card, "ask-opt");

  opts[0].onclick();
  assert.match(opts[0].className, /\bsel\b/);
  assert.equal(opts[0].getAttribute("aria-pressed"), "true");
  assert.equal(one(opts[0], "ask-selword").textContent, "Selected", "the word, not colour alone");
  assert.equal(one(opts[0], "ask-mk").children.length, 1, "and a tick glyph inside the mark");
  assert.equal(one(opts[0], "ask-mk").children[0].tagName, "SVG");
  assert.equal(opts[1].getAttribute("aria-pressed"), "false");
  assert.equal(one(opts[1], "ask-selword").textContent, "");
  assert.equal(one(opts[1], "ask-mk").children.length, 0);

  one(card, "ask-send").onclick();                       // → the multi-select question
  opts = byClass(card, "ask-opt");
  assert.match(opts[0].className, /\bmulti\b/, "a multi-choice option draws a square mark (css)");
  opts[0].onclick(); opts[1].onclick();
  assert.match(opts[0].className, /\bsel\b/);
  assert.match(opts[1].className, /\bsel\b/);
  opts[1].onclick();                                     // toggle off
  assert.doesNotMatch(opts[1].className, /\bsel\b/);
  assert.equal(one(opts[1], "ask-selword").textContent, "");
});

// ─── rule 4: the keyboard fold, and the clamped question ──────────────────

test("typing folds the choices into one row with Show choices; the question stays and can be expanded", async () => {
  const hub = await openWith({ requestId: "q5", method: "questions", questions: TWO_Q });
  const card = askCard(hub);
  const field = one(card, "ask-other");
  const fold = one(card, "ask-fold");
  const opts = one(card, "ask-opts");

  assert.equal(fold.hidden, true, "the fold ships hidden");
  field.onfocus();
  assert.equal(fold.hidden, false, "focusing the field folds the choices");
  assert.equal(opts.hidden, true);
  assert.equal(text(fold), "2 choices hidden while you typeShow choices");
  const show = one(fold, "ask-show");
  assert.equal(show.textContent, "Show choices");
  show.onclick();
  assert.equal(opts.hidden, false, "Show choices brings them back");
  assert.equal(fold.hidden, true);
  field.onblur();
  assert.equal(opts.hidden, false, "leaving the field leaves them shown");

  // The question: clamped by CSS until a tap expands it (no new string).
  const q = one(card, "ask-q");
  assert.equal(q.getAttribute("aria-expanded"), "false");
  q.onclick();
  assert.equal(q.getAttribute("aria-expanded"), "true");
  q.onclick();
  assert.equal(q.getAttribute("aria-expanded"), "false");
});

// ─── rule 10: em dashes are display-only ──────────────────────────────────

test("em dashes in a question and in a description read as a comma or a hyphen; the LABEL is byte-verbatim", async () => {
  const LABEL = "Acrylic — 3 mm";                       // the label keeps its dash
  const hub = await openWith({
    requestId: "q6", method: "questions",
    questions: [{
      question: "Which material — side panels?",
      options: [{ label: LABEL, description: "Clear — cheapest; rigid—ish" }],
    }],
  });
  const card = askCard(hub);
  assert.equal(one(card, "ask-q").textContent, "Which material, side panels?",
    "a spaced em dash in the question displays as a comma");
  const opt = byClass(card, "ask-opt")[0];
  assert.equal(one(opt, "ask-lb").children[0].textContent, LABEL, "the label is shown byte-verbatim");
  assert.equal(one(opt, "ask-desc").textContent, "Clear, cheapest; rigid-ish",
    "a spaced dash is a comma, a bare one a hyphen");

  opt.onclick();
  one(card, "ask-send").onclick();
  await new Promise((r) => setTimeout(r, 0));
  const body = JSON.parse(answerPosts(hub)[0].opts.body);
  assert.deepEqual(body.answers[0].selected, [LABEL],
    "and the label that is sent back is exactly the label that arrived");
});

// ─── rule 3: every card type is the same sheet ────────────────────────────

test("select, confirm and input cards get a head, a body and a foot too", async () => {
  for (const frame of [
    { requestId: "s1", method: "select", title: "Pick one", options: ["a", "b"] },
    { requestId: "s2", method: "confirm", title: "Delete the draft?" },
    { requestId: "s3", method: "input", title: "Which password?", placeholder: "type it" },
  ]) {
    const hub = await openWith(frame);
    const card = askCard(hub);
    const head = one(card, "ask-head");
    const body = one(card, "ask-body");
    const foot = one(card, "ask-foot");
    const order = card.children.indexOf(head) < card.children.indexOf(body) &&
      card.children.indexOf(body) < card.children.indexOf(foot);
    assert.equal(order, true, frame.method + ": head, then body, then foot");
    assert.equal(one(card, "ask-title").textContent, frame.title, frame.method + ": the title is the head");
    assert.equal(byClass(foot, "quiet").length, 1, frame.method + ": Cancel lives in the foot");
    if (frame.method === "input") {
      const controls = one(body, "ask-controls");
      assert.equal(controls.children.length, 2, "the field and its Answer sit in the body");
    } else {
      assert.match(body.className, /ask-controls/, frame.method + ": the choices are the body");
    }
  }
});

test("a select card still answers on the tap (no Send), exactly as before", async () => {
  const hub = await openWith({ requestId: "s4", method: "select", title: "Pick one", options: ["a", "b"] });
  const card = askCard(hub);
  byClass(one(card, "ask-body"), "ask-controls")[0].children[1].onclick();
  await new Promise((r) => setTimeout(r, 0));
  const posts = answerPosts(hub);
  assert.equal(posts.length, 1);
  assert.deepEqual(JSON.parse(posts[0].opts.body), { requestId: "s4", value: "b" });
});

// ─── rule 9: the tool chip ────────────────────────────────────────────────

test("an ask_user tool chip reads Question for you / waiting for you, whichever spelling pi sends", async () => {
  for (const name of ["ask_user", "ask-user", "askUser"]) {
    const hub = await mountHub({ fetchImpl: stdFetch() });
    await openChatSession(hub);
    const es = FakeEventSource.instances[FakeEventSource.instances.length - 1];
    es._serverFrame("tool", { phase: "start", name, id: "t1", toolCallId: "t1" });
    await new Promise((r) => setTimeout(r, 0));
    const chip = hub.els["perch-transcript"].children.map((c) => byClass(c, "tool-chip")[0]).filter(Boolean).pop();
    assert.ok(chip, name + ": a chip was drawn");
    assert.equal(one(chip, "tn").textContent, "Question for you", name + ": the plain name");
    assert.equal(chip.children[chip.children.length - 1].textContent, "waiting for you",
      name + ": the running status says what is happening, not \"running\"");
  }
});

test("every other tool keeps its own name and its running word", async () => {
  const hub = await mountHub({ fetchImpl: stdFetch() });
  await openChatSession(hub);
  FakeEventSource.instances[FakeEventSource.instances.length - 1]
    ._serverFrame("tool", { phase: "start", name: "bash", id: "t2", toolCallId: "t2" });
  await new Promise((r) => setTimeout(r, 0));
  const chip = hub.els["perch-transcript"].children.map((c) => byClass(c, "tool-chip")[0]).filter(Boolean).pop();
  assert.equal(one(chip, "tn").textContent, "Shell command");
  assert.equal(chip.children[2].textContent, "running");
});

// ─── the step flow, for a keyboard and a screen reader ────────────────────

// paint() redraws the card on every step, and Back used to be removed and
// re-inserted into the foot — which in a browser drops focus to <body> the
// moment the operator presses it. Back now keeps its node and is hidden (not
// unhooked) on the first step, and a step change made from a button puts focus
// back on that button while it is still on screen, else on the new question's
// first option.
test("a step change keeps focus in the card: the same button while it is shown, else the new first option", async () => {
  const hub = await openWith({ requestId: "k1", method: "questions", questions: TWO_Q });
  const card = askCard(hub);
  const primary = one(card, "ask-send");
  const back = byClass(card, "quiet").filter((b) => b.textContent === "Back")[0];
  assert.ok(back, "Back is in the DOM from the first step on");
  assert.equal(back.hidden, true, "…hidden, because there is nowhere back to");

  byClass(card, "ask-opt")[0].onclick();                 // Q1 answered
  primary.onclick();                                     // → question 2 (Next)
  assert.equal(one(card, "ask-stepword").textContent, "Question 2 of 2");
  assert.equal(back.hidden, false, "Back is shown from the second step on");
  assert.equal(hub.doc.activeElement, primary,
    "Next is still on screen, so the step change keeps focus on it — never <body>");

  back.onclick();                                        // → back to question 1
  assert.equal(one(card, "ask-stepword").textContent, "Question 1 of 2");
  assert.equal(one(card, "ask-q").textContent, "Which material, side panels?");
  assert.equal(back.hidden, true, "the first step hides Back again");
  const active = hub.doc.activeElement;
  assert.ok(active && active.tagName === "BUTTON" && card.contains(active),
    "a Back that is now hidden hands focus to a button INSIDE the card");
  assert.equal(active, byClass(card, "ask-opt")[0],
    "the first option of the question now on screen");

  // Forward again: the same button keeps it, because it is still shown.
  primary.onclick();
  assert.equal(one(card, "ask-stepword").textContent, "Question 2 of 2");
  assert.equal(hub.doc.activeElement, primary, "and Next keeps focus on itself, step after step");
});

// A step change has to be ANNOUNCED, not just drawn: the step line is a
// polite, atomic live region. It adds no word of its own — the announcement is
// the step line exactly as it already reads.
test("the step line is a polite atomic live region, so a step change is announced", async () => {
  const hub = await openWith({ requestId: "k2", method: "questions", questions: TWO_Q });
  const card = askCard(hub);
  const step = one(card, "ask-step");
  assert.equal(step.getAttribute("aria-live"), "polite");
  assert.equal(step.getAttribute("aria-atomic"), "true");
  assert.equal(text(step), "Question 1 of 2",
    "the live region holds the step line and nothing else — no added words");
  assert.equal(one(card, "ask-stepword").parentNode, step, "the step line is what changes");

  byClass(card, "ask-opt")[0].onclick();
  one(card, "ask-send").onclick();                       // → question 2
  assert.equal(text(step), "Question 2 of 2Pick all that apply",
    "the announced content is the step line as it now reads — words it already had, nothing added");
  assert.equal(step.getAttribute("aria-live"), "polite", "and it is still the live region that changed");
});

test("Cancel on the last step still posts {cancelled:true} and clears the card", async () => {
  const hub = await openWith({ requestId: "q7", method: "questions", questions: TWO_Q });
  const card = askCard(hub);
  const cancel = byClass(card, "quiet").filter((b) => b.textContent === "Cancel")[0];
  cancel.onclick();
  await new Promise((r) => setTimeout(r, 0));
  assert.deepEqual(JSON.parse(answerPosts(hub)[0].opts.body), { requestId: "q7", cancelled: true });
  assert.equal(hub.els["perch-ask"].children.length, 0);
  assert.equal(hub.els["perch-attn"].hidden, true, "and the banner drops with the card");
});

test("a failed send (a dropped socket) leaves the card drawn, unlocked and answerable again", async () => {
  const hub = await mountHub({
    fetchImpl: stdFetch({ "/answer": () => Promise.resolve(makeResponse(0, null)) }),
  });
  await openChatSession(hub);
  FakeEventSource.instances[FakeEventSource.instances.length - 1]
    ._serverFrame("ask_user", { requestId: "q8", method: "questions", questions: [TWO_Q[1]] });
  await new Promise((r) => setTimeout(r, 0));
  const card = askCard(hub);
  byClass(card, "ask-opt")[0].onclick();
  const primary = one(card, "ask-send");
  primary.onclick();
  await new Promise((r) => setTimeout(r, 0));
  await new Promise((r) => setTimeout(r, 0));
  assert.equal(hub.els["perch-ask"].children.length, 1, "the card stays: pi is still blocked on it");
  assert.equal(primary.textContent, "Send answer", "never left on the sending label");
  assert.equal(primary.getAttribute("aria-disabled"), "false", "and Send is live again");
  primary.onclick();
  await new Promise((r) => setTimeout(r, 0));
  assert.equal(answerPosts(hub).length, 2, "a retry is a real second answer");
});