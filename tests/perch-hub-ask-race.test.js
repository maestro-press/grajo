// Two approvals back to back: the engine clears its ask slot synchronously and
// pi raises the NEXT ask_user card within milliseconds, so card 2's SSE frame
// can reach this pane BEFORE the HTTP response to card 1's POST /answer. That
// response then cleared the pane unconditionally and wiped card 2 — the engine
// still held it and pi waited on it until the next user message aborted the
// turn. The fix is a requestId guard: a response handler may only touch the
// pane while the card it answered is still the card on screen.
//
// Harness: extractFunction on the emitted client script (same idiom as
// tests/perch-hub-client.test.js), run answerAsk against stubs for the pane,
// the note rail, the attention banner and perchApi, and drive the settle by
// hand so the "newer card rendered before the answer resolves" ordering is
// exact rather than a timing guess.
import { test } from "node:test";
import assert from "node:assert/strict";

/** Replace the interior of every block and line comment with spaces (keeping
 *  length and newlines) so a brace inside a comment cannot unbalance the depth
 *  counter. Same length as the input, so indices still address the original. */
function maskComments(src) {
  return src.replace(/\/\*[\s\S]*?\*\/|\/\/[^\n]*/g, (m) => m.replace(/[^\n]/g, " "));
}

/** Brace-matched end index of the function body starting at `start`. */
function braceMatchEnd(src, start) {
  const masked = maskComments(src);
  let depth = 0, end = -1;
  for (let i = masked.indexOf("{", start); i < masked.length; i++) {
    if (masked[i] === "{") depth++;
    else if (masked[i] === "}") { depth--; if (!depth) { end = i; break; } }
  }
  return end;
}

/** The emitted source, read once. */
let SRC = null;
async function emitted() {
  if (SRC == null) {
    const { perchHubJs } = await import("../servers/gateway/dashboard/perch-hub/client.js");
    SRC = perchHubJs("en");
  }
  return SRC;
}

const SID = "perchlive-aa11bb22";
const cardA = { requestId: "req-A", method: "select", options: ["yes", "no"] };
const cardB = { requestId: "req-B", method: "select", options: ["yes", "no"] };

/** Mount answerAsk with the pane/rail/banner as observable stubs.
 *
 *  `askShown` is a closure variable in the real file, so the wrapper declares
 *  it and exposes `shown()`, `setShown()` and `render()` — `render()` is
 *  exactly what the SSE ask_user frame does (draw the card, then point
 *  askShown at it), and it is what makes the race reproducible by hand. */
async function mountAnswerAsk(initialShown) {
  const js = await emitted();
  const start = js.indexOf("function answerAsk");
  assert.ok(start > -1, "answerAsk is not in the emitted script");
  const end = braceMatchEnd(js, start);
  const fnSrc = js.slice(start, end + 1);

  const state = { notes: [], clears: 0, syncs: 0 };
  const pane = { children: [{}] };
  const current = { sid: SID };
  const calls = [];
  const perchApi = (method, path, payload) => {
    const entry = { method, path, payload, resolve: null };
    entry.done = new Promise((resolve) => { entry.resolve = resolve; });
    calls.push(entry);
    return entry.done;
  };
  const wrapper = new Function(
    "perchApi", "current", "answerPayloadFor", "el", "clearEl", "syncAttn",
    "appendNote", "ASK_EXPIRED", "ASK_STALE", "initialShown",
    "var askShown=initialShown;\n" + fnSrc + "\n" +
    "return { answerAsk: answerAsk, shown: function(){ return askShown; }, setShown: function(c){ askShown=c; } };"
  );
  const api = wrapper(
    perchApi, current,
    (card, choice) => Object.assign({ requestId: card && card.requestId }, choice),
    (id) => (id === "perch-ask" ? pane : null),
    (node) => { state.clears++; if (node) node.children.length = 0; },
    () => { state.syncs++; },
    (note) => { state.notes.push(note); },
    "ASK_EXPIRED", "ASK_STALE", initialShown
  );

  return {
    state, pane, current, calls,
    answerAsk: api.answerAsk,
    shown: api.shown,
    /** What renderAsk() does: draw the card into the pane and set askShown. */
    render(card) { pane.children.length = 0; pane.children.push({ card }); api.setShown(card); },
  };
}

/** Drain the promise chain (the .then continuation) — one macrotask boundary. */
function flush() { return new Promise((r) => setTimeout(r, 0)); }

test("a second card raised before the first answer returns is NOT wiped by that answer", async () => {
  const h = await mountAnswerAsk(null);
  h.render(cardA);

  // The operator taps an option on card A. The POST is in flight.
  h.answerAsk(cardA, { value: "yes" });
  assert.equal(h.calls.length, 1, "the answer went out");
  assert.deepEqual(h.calls[0].payload, { requestId: "req-A", value: "yes" },
    "the payload names the card that was on screen when it was built");

  // …and card B's ask_user frame lands first (the engine cleared its slot and
  // pi answered within milliseconds): the pane now shows B.
  h.render(cardB);
  const clearsBefore = h.state.clears;
  const syncsBefore = h.state.syncs;

  // Now card A's POST resolves, 200.
  h.calls[0].resolve({ ok: true, status: 200, j: { ok: true } });
  await flush();

  const shown = h.shown();
  assert.ok(shown, "the answer for card A must not clear askShown while card B is on screen");
  assert.equal(shown.requestId, "req-B",
    "askShown must still point at card B — the newer card owns the pane now");
  assert.equal(h.pane.children.length, 1, "the pane still holds a card");
  assert.equal(h.pane.children[0].card.requestId, "req-B", "and that card is B, not a cleared pane");
  assert.equal(h.state.clears, clearsBefore, "a response for a card that is no longer shown must not clear the pane");
  assert.equal(h.state.syncs, syncsBefore, "nor re-run the attention banner — B still needs the operator");
  assert.deepEqual(h.state.notes, [], "and it appends no note: nothing went wrong");
});

test("a second card that replaces A before a 409 arrives keeps its pane and gets no note", async () => {
  const h = await mountAnswerAsk(null);
  h.render(cardA);
  h.answerAsk(cardA, { value: "yes" });
  h.render(cardB);
  const clearsBefore = h.state.clears;

  // The engine answers 409 — but for card A, which is no longer on screen.
  h.calls[0].resolve({ ok: false, status: 409, j: { error: "request_expired" } });
  await flush();

  assert.deepEqual(h.state.notes, [], "no note may be appended about a card the operator can no longer see");
  assert.equal(h.state.clears, clearsBefore, "the pane is B's");
  const shown = h.shown();
  assert.ok(shown, "card B is still the shown card");
  assert.equal(shown.requestId, "req-B", "B is still the shown card");
  assert.equal(h.pane.children[0].card.requestId, "req-B");
});

test("the normal case is unchanged: the answered card's own response clears the pane", async () => {
  const h = await mountAnswerAsk(null);
  h.render(cardA);
  h.answerAsk(cardA, { value: "yes" });
  assert.equal(h.calls.length, 1);

  h.calls[0].resolve({ ok: true, status: 200, j: { ok: true } });
  await flush();

  assert.equal(h.shown(), null, "no card is shown once the answer lands");
  assert.equal(h.state.clears, 1, "the pane was cleared, exactly as before");
  assert.equal(h.pane.children.length, 0);
  assert.equal(h.state.syncs, 1, "the banner is re-synced so it dies with the card");
  assert.deepEqual(h.state.notes, []);
});

test("a 409 while the answered card is STILL shown keeps the existing note behaviour", async () => {
  const h = await mountAnswerAsk(null);
  h.render(cardA);
  h.answerAsk(cardA, { value: "yes" });

  h.calls[0].resolve({ ok: false, status: 409, j: { error: "request_expired" } });
  await flush();
  assert.deepEqual(h.state.notes, ["ASK_EXPIRED"], "an expired request says so");
  assert.equal(h.shown(), null, "and the dead card leaves the pane");
  assert.equal(h.state.clears, 1);

  // The stale case (answered twice / the child moved on) keeps its own note.
  const h2 = await mountAnswerAsk(null);
  h2.render(cardA);
  h2.answerAsk(cardA, { value: "no" });
  h2.calls[0].resolve({ ok: false, status: 409, j: { error: "no_such_request" } });
  await flush();
  assert.deepEqual(h2.state.notes, ["ASK_STALE"]);
  assert.equal(h2.shown(), null);
});

test("an answer that resolves after the session changed still touches nothing", async () => {
  const h = await mountAnswerAsk(null);
  h.render(cardA);
  h.answerAsk(cardA, { value: "yes" });
  h.current.sid = "perchlive-cc33dd44";
  h.render(cardB);

  h.calls[0].resolve({ ok: true, status: 200, j: {} });
  await flush();

  assert.equal(h.state.clears, 0, "the mySid guard is unchanged and still runs first");
  assert.equal(h.state.syncs, 0);
  assert.deepEqual(h.state.notes, []);
  assert.equal(h.shown().requestId, "req-B");
});

// ---------------------------------------------------------------------------
// The other way the card is lost: the answer never reaches the engine.
// perchApi resolves {ok:false,status:0} when fetch() itself rejected (dropped
// socket, tunnel, gateway restart) and {ok:false,status:5xx} for a server
// error. The pane was cleared on ANY response, so a failed POST wiped a card
// pi was still blocked on — the operator had nothing left to tap and the turn
// hung exactly like the newer-card race above. Only a DELIVERED answer (r.ok)
// or a card the server says is gone (409) may retire the card.
// ---------------------------------------------------------------------------

test("a network error (status 0) leaves the card on screen, still answerable", async () => {
  const h = await mountAnswerAsk(null);
  h.render(cardA);
  h.answerAsk(cardA, { value: "yes" });
  assert.equal(h.calls.length, 1, "the answer was attempted");

  // fetch() rejected: the answer never reached pi, which still waits on it.
  h.calls[0].resolve({ ok: false, status: 0, j: null });
  await flush();

  const shown = h.shown();
  assert.ok(shown, "the card must stay on screen — the answer did not arrive");
  assert.equal(shown.requestId, "req-A", "askShown still points at the card it answered");
  assert.equal(h.pane.children.length, 1, "the pane still holds the card");
  assert.equal(h.pane.children[0].card.requestId, "req-A", "and it is card A's card");
  assert.equal(h.state.clears, 0, "a failed POST must not clear the pane");
  assert.equal(h.state.syncs, 0, "nor re-run the banner: the card still needs the operator");
  assert.deepEqual(h.state.notes, [], "and no new message is invented for a failed answer");
});

test("a 5xx leaves the card on screen, still answerable", async () => {
  const h = await mountAnswerAsk(null);
  h.render(cardA);
  h.answerAsk(cardA, { value: "no" });
  assert.equal(h.calls.length, 1);

  h.calls[0].resolve({ ok: false, status: 503, j: { error: "busy" } });
  await flush();

  const shown = h.shown();
  assert.ok(shown, "a server error is still not a delivery — the card stays");
  assert.equal(shown.requestId, "req-A", "askShown still points at the card it answered");
  assert.equal(h.pane.children.length, 1, "the pane still holds the card");
  assert.equal(h.pane.children[0].card.requestId, "req-A");
  assert.equal(h.state.clears, 0, "a 5xx must not clear the pane");
  assert.equal(h.state.syncs, 0, "the banner keeps saying the card needs the operator");
  assert.deepEqual(h.state.notes, [], "and no note replaces the card that is still needed");

  // The operator can answer again, and THAT answer (delivered) retires the card.
  h.answerAsk(cardA, { value: "no" });
  assert.equal(h.calls.length, 2, "a second tap sends a second answer");
  h.calls[1].resolve({ ok: true, status: 200, j: { ok: true } });
  await flush();
  assert.equal(h.shown(), null, "and a delivered answer clears the card, as always");
  assert.equal(h.state.clears, 1);
});

test("a non-409 4xx leaves the card on screen too (only a delivered answer or a gone card retires it)", async () => {
  const h = await mountAnswerAsk(null);
  h.render(cardA);
  h.answerAsk(cardA, { value: "yes" });

  h.calls[0].resolve({ ok: false, status: 400, j: { error: "bad_request" } });
  await flush();

  assert.ok(h.shown(), "a rejected answer is not a delivered one — the card stays");
  assert.equal(h.shown().requestId, "req-A");
  assert.equal(h.state.clears, 0);
  assert.deepEqual(h.state.notes, []);
});

// ---------------------------------------------------------------------------
// Round 2 (#273 follow-up): the answer's own verdict, and the multi-question
// card that must survive a send that never landed.
//
// Keeping the card on screen after a failed POST is only half the job: the
// combined card's submitAnswers() takes a one-shot lock (sent=true, Send
// disabled, its label swapped to ASK_SENDING) and its Cancel handler returns
// early while that lock is held. Nothing released it, so a dropped socket or a
// 5xx left the card drawn but dead — "Sending…" forever, no way to send again
// or cancel, and pi still blocked on the card. The lock is released by the
// answer's verdict, so answerAsk() now RESOLVES that verdict: true when the
// answer was delivered (r.ok) or the server says the card is gone (409, the
// same `delivered` value that retires the card), false otherwise — including
// the mySid early return, where nothing was retired at all.
// ---------------------------------------------------------------------------

test("answerAsk resolves whether the answer was DELIVERED: true on 200 and 409, false on a dropped socket, a 5xx, or a changed session", async () => {
  const ok = await mountAnswerAsk(null);
  ok.render(cardA);
  const p200 = ok.answerAsk(cardA, { value: "yes" });
  ok.calls[0].resolve({ ok: true, status: 200, j: {} });
  assert.equal(await p200, true, "a delivered answer resolves true");

  const gone = await mountAnswerAsk(null);
  gone.render(cardA);
  const p409 = gone.answerAsk(cardA, { value: "yes" });
  gone.calls[0].resolve({ ok: false, status: 409, j: { error: "request_expired" } });
  assert.equal(await p409, true,
    "a 409 means the card is gone — that is the same `delivered` verdict that retires it, so it resolves true");

  const drop = await mountAnswerAsk(null);
  drop.render(cardA);
  const p0 = drop.answerAsk(cardA, { value: "yes" });
  drop.calls[0].resolve({ ok: false, status: 0, j: null });
  assert.equal(await p0, false, "fetch() itself rejected: nothing reached pi, so false");

  const err = await mountAnswerAsk(null);
  err.render(cardA);
  const p5 = err.answerAsk(cardA, { value: "yes" });
  err.calls[0].resolve({ ok: false, status: 503, j: { error: "busy" } });
  assert.equal(await p5, false, "a server error is not a delivery either");

  const moved = await mountAnswerAsk(null);
  moved.render(cardA);
  const pm = moved.answerAsk(cardA, { value: "yes" });
  moved.current.sid = "perchlive-cc33dd44";
  moved.calls[0].resolve({ ok: true, status: 200, j: {} });
  assert.equal(await pm, false, "the mySid guard returns early and resolves false — it retired nothing");
});

// ---- the combined (multi-question) card, mounted with the REAL answerAsk ---

/** A minimal element: what the card builder touches (appendChild/removeChild/
 *  insertBefore, className, textContent, value, attributes, hidden,
 *  onclick/oninput, focus). #101 moved the card onto attributes
 *  (aria-expanded / aria-pressed / aria-disabled), so a bare `disabled` field
 *  is no longer how its state is read. */
function El(tag) {
  this.tag = tag; this.children = []; this.className = ""; this.textContent = "";
  this.value = ""; this.placeholder = ""; this.type = ""; this.disabled = false;
  this.hidden = false; this.parentNode = null; this._attrs = {};
}
El.prototype.appendChild = function (c) { this.children.push(c); if (c) c.parentNode = this; return c; };
El.prototype.removeChild = function (c) {
  const i = this.children.indexOf(c);
  if (i >= 0) this.children.splice(i, 1);
  if (c) c.parentNode = null;
  return c;
};
El.prototype.insertBefore = function (n, ref) {
  const i = ref ? this.children.indexOf(ref) : -1;
  if (i < 0) this.children.push(n); else this.children.splice(i, 0, n);
  if (n) n.parentNode = this;
  return n;
};
El.prototype.setAttribute = function (k, v) { this._attrs[k] = String(v); };
El.prototype.getAttribute = function (k) {
  return Object.prototype.hasOwnProperty.call(this._attrs, k) ? this._attrs[k] : null;
};
El.prototype.removeAttribute = function (k) { delete this._attrs[k]; };
El.prototype.focus = function () { this._focused = true; };
Object.defineProperty(El.prototype, "firstChild", {
  get() { return this.children[0] || null; },
});

/** Depth-first collect of descendants matching `pred`. */
function walk(node, pred, out = []) {
  if (!node || typeof node !== "object") return out;
  if (pred(node)) out.push(node);
  for (const c of node.children || []) walk(c, pred, out);
  return out;
}
const byCls = (root, cls) => walk(root, (n) => String(n.className || "").split(/\s+/).indexOf(cls) >= 0);

const COMBINED_CARD = {
  requestId: "req-Q",
  method: "questions",
  questions: [
    { question: "Which auth?", options: [{ label: "Session" }, { label: "Token" }] },
    { question: "Which flags?", options: [{ label: "a" }, { label: "b" }] },
  ],
};

/** Mount renderAskCombined together with the real answerAsk on one pane, so a
 *  send's POST and the card's own state are exercised in the same closures. */
async function mountCombinedAsk() {
  const js = await emitted();
  const fn = (name) => {
    const start = js.indexOf("function " + name);
    assert.ok(start > -1, name + " is not in the emitted script");
    return js.slice(start, braceMatchEnd(js, start) + 1);
  };

  const state = { notes: [], clears: 0, syncs: 0 };
  const pane = new El("perch-ask");
  const current = { sid: SID };
  const calls = [];
  const perchApi = (method, path, payload) => {
    const entry = { method, path, payload, resolve: null };
    entry.done = new Promise((resolve) => { entry.resolve = resolve; });
    calls.push(entry);
    return entry.done;
  };
  const documentStub = {
    createElement: (tag) => new El(tag),
    createElementNS: (_ns, tag) => new El(tag),   /* the sheet's tick/info icons */
  };

  const wrapper = new Function(
    "perchApi", "current", "answerPayloadFor", "el", "clearEl", "syncAttn", "appendNote",
    "document", "line", "pinTranscript",
    "ASK_EXPIRED", "ASK_STALE", "ASK_CANCEL", "ASK_SEND_ANSWERS", "ASK_SEND_ANSWER",
    "ASK_SENDING", "ASK_MULTI_HINT", "ASK_OTHER_PH",
    "ASK_STEP", "ASK_NEXT", "ASK_BACK", "ASK_SELECTED", "ASK_CHOICES_HIDDEN",
    "ASK_SHOW_CHOICES", "ASK_NEED_ONE", "ASK_NEED_MANY", "ASK_NEED_MANY_ONE",
    "secretWarnNeeded", "secretWarnDraw", "secStrip",
    "var askShown=null;\n" + fn("answerAsk") + "\n" + fn("askPlain") + "\n" +
    fn("askIcon") + "\n" + fn("renderAskCombined") + "\n" +
    "return { answerAsk: answerAsk, renderAskCombined: renderAskCombined, " +
    "shown: function(){ return askShown; }, setShown: function(c){ askShown=c; } };"
  );
  const api = wrapper(
    perchApi, current,
    (card, choice) => Object.assign({ requestId: card && card.requestId }, choice),
    (id) => (id === "perch-ask" ? pane : null),
    (node) => { if (node === pane) state.clears++; if (node) node.children.length = 0; },
    () => { state.syncs++; },
    (note) => { state.notes.push(note); },
    documentStub,
    (cls, text) => { const d = new El("div"); d.className = cls; d.textContent = text; return d; },
    () => {},
    "ASK_EXPIRED", "ASK_STALE", "Cancel", "Send answers", "Send answer", "Sending",
    "multi-hint", "Other…",
    "Question {i} of {n}", "Next", "Back", "Selected", "{n} choices hidden while you type",
    "Show choices", "Pick an option or type your own answer to send.",
    "{n} questions left before you can send.", "1 question left before you can send.",
    () => false, () => {}, (v) => ({ text: v })
  );

  return { pane, current, calls, state, api };
}

/** Render COMBINED_CARD and answer BOTH questions with real option taps, the
 *  way the sheet now takes them: one question at a time — Q1 on the first
 *  step, Next, Q2 on the last — and hand back the primary action and Cancel as
 *  the card leaves them (on its last step). */
function renderAnsweredCombined(h) {
  h.api.renderAskCombined(h.pane, COMBINED_CARD);
  const send = byCls(h.pane, "ask-send")[0];
  const cancel = walk(h.pane, (n) => n.tag === "button" && n.textContent === "Cancel")[0];
  assert.ok(send, "the card drew its ONE primary action");
  assert.ok(cancel, "and its cancel — present on every step");
  let opts = byCls(h.pane, "ask-opt");
  assert.equal(opts.length, 2, "one question at a time: only Q1's options are on screen");
  opts[0].onclick();                      // Q1: Session
  assert.equal(send.textContent, "Next", "a middle step's action is Next");
  send.onclick();                         // → question 2
  opts = byCls(h.pane, "ask-opt");
  assert.equal(opts.length, 2, "Q2's options replaced Q1's — same card, next step");
  opts[0].onclick();                      // Q2: a
  assert.equal(send.textContent, "Send answers", "the last step's action is Send answers");
  assert.equal(send.getAttribute("aria-disabled"), "false",
    "precondition: every question is answered, so Send is live");
  return { send, cancel };
}

test("a combined card whose send never landed unlocks: sent is false again, Send keeps its OWN label, Cancel works", async () => {
  const h = await mountCombinedAsk();
  const { send, cancel } = renderAnsweredCombined(h);
  const label = send.textContent;
  assert.equal(label, "Send answers", "precondition: the send action's own label");

  send.onclick();
  assert.equal(h.calls.length, 1, "the answers went out as one POST");
  assert.equal(send.getAttribute("aria-disabled"), "true", "in flight: Send is locked");
  assert.equal(send.textContent, "Sending", "and says so");

  // fetch() itself rejected (dropped socket, tunnel, gateway restart).
  h.calls[0].resolve({ ok: false, status: 0, j: null });
  await flush();

  assert.equal(h.pane.children.length, 1, "the card stays on screen — pi is still blocked on it");
  assert.equal(send.getAttribute("aria-disabled"), "false",
    "and Send is tappable again, so the answer can be retried");
  assert.equal(send.textContent, label,
    "restored to the label it HAD — never a new string, and never left on the sending label");

  // The Cancel handler must be live again too: it returns early while `sent`.
  cancel.onclick();
  assert.equal(h.calls.length, 2, "a cancel after the failed send is a real answer again");
  assert.deepEqual(h.calls[1].payload, { requestId: "req-Q", cancelled: true });

  // …and that one, delivered, retires the card as any delivered answer does.
  h.calls[1].resolve({ ok: true, status: 200, j: { ok: true } });
  await flush();
  assert.equal(h.pane.children.length, 0, "the delivered answer clears the pane");
});

test("a combined card whose send got a 5xx unlocks too: Send re-enabled with its own label", async () => {
  const h = await mountCombinedAsk();
  const { send, cancel } = renderAnsweredCombined(h);
  const label = send.textContent;

  send.onclick();
  assert.equal(h.calls.length, 1);
  h.calls[0].resolve({ ok: false, status: 503, j: { error: "busy" } });
  await flush();

  assert.equal(h.pane.children.length, 1, "a 5xx keeps the card, exactly as #273 made it");
  assert.equal(send.getAttribute("aria-disabled"), "false",
    "but not locked: a server hiccup must not brick the card");
  assert.equal(send.textContent, label, "the label it had before the send is back");

  // A retry is a fresh POST with the same answers, not a dead button.
  send.onclick();
  assert.equal(h.calls.length, 2, "the retry went out");
  assert.deepEqual(h.calls[1].payload, {
    requestId: "req-Q",
    answers: [
      { question: "Which auth?", selected: ["Session"], other: null },
      { question: "Which flags?", selected: ["a"], other: null },
    ],
  }, "the answers the operator already chose are resent untouched");

  cancel.onclick();
  assert.equal(h.calls.length, 2, "while the retry IS in flight the lock still holds — Cancel stays inert");
});

// A Send that is already in flight must not post twice: the card sets its lock
// (sent) before the POST leaves and the button cannot be reached into again
// while answerAsk's promise is unresolved. The lock is the SAME one the
// retry tests above rely on, seen from the tap side: after a failed delivery it
// is released, so one more tap posts the answers again.
test("a second Send while the first is still in flight posts nothing; after a failed delivery one more click posts again", async () => {
  const h = await mountCombinedAsk();
  const { send } = renderAnsweredCombined(h);

  send.onclick();
  assert.equal(h.calls.length, 1, "the first tap posts the answers[]");
  assert.equal(send.textContent, "Sending", "and the card says so");

  // The answerAsk promise is still unresolved: this is a double tap, not a retry.
  send.onclick();
  send.onclick();
  assert.equal(h.calls.length, 1, "two more taps while the POST is in flight post NOTHING");
  assert.equal(send.getAttribute("aria-disabled"), "true", "the lock still holds");

  // Delivered nothing (dropped socket): the lock releases, exactly as above.
  h.calls[0].resolve({ ok: false, status: 0, j: null });
  await flush();
  assert.equal(send.getAttribute("aria-disabled"), "false", "precondition: the failure released the lock");

  send.onclick();
  assert.equal(h.calls.length, 2, "after a failed delivery one more click posts again");
  assert.deepEqual(h.calls[1].payload, h.calls[0].payload,
    "the same answers, as a second — and only a second — POST");
});

test("a combined card whose send DID land retires exactly as before", async () => {
  const h = await mountCombinedAsk();
  const { send } = renderAnsweredCombined(h);
  send.onclick();
  assert.equal(h.calls.length, 1);

  h.calls[0].resolve({ ok: true, status: 200, j: { ok: true } });
  await flush();

  assert.equal(h.pane.children.length, 0, "the card leaves the pane, as always");
  assert.equal(h.state.clears, 1, "cleared exactly once");
  assert.deepEqual(h.state.notes, [], "and nothing went wrong, so no note");
});