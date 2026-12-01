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