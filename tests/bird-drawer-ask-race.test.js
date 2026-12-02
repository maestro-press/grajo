// Same race as tests/perch-hub-ask-race.test.js, in the Bot Board session
// drawer: the engine clears its ask slot synchronously, pi raises the next
// ask_user card in milliseconds, and that card's SSE frame can be rendered
// before the HTTP response to the previous answer arrives. An unconditional
// bdCollapseAsk() (or an unconditional re-render of the answered card as
// expired) then wipes the NEW card, which the engine still holds.
//
// Harness: extractFunction on drawer.js's emitted source (the idiom used by
// tests/bird-drawer-core.test.js and tests/bird-drawer-controls.test.js), run
// the three ask functions together against a fake element constructor, and
// drive the settle by hand so the ordering is exact.
import { test } from "node:test";
import assert from "node:assert/strict";

let SRC = null, T = null;
async function emitted() {
  if (SRC == null) {
    const { birdDrawerJs } = await import("../servers/gateway/dashboard/panels/bot-board/drawer.js");
    ({ t: T } = await import("../servers/gateway/dashboard/shared/i18n.js"));
    SRC = birdDrawerJs("en");
  }
  return SRC;
}

/** AST-lite bracket-depth scan (the helper both drawer test files use). */
function matchBrace(src, braceStart) {
  let depth = 0, end = -1;
  for (let i = braceStart; i < src.length; i++) {
    if (src[i] === "{") depth++;
    else if (src[i] === "}") { depth--; if (depth === 0) { end = i; break; } }
  }
  return end;
}

/** Extract a top-level `function NAME(...){...}` declaration's full source. */
function extractFunction(src, name) {
  const marker = "function " + name + "(";
  const start = src.indexOf(marker);
  if (start < 0) return null;
  const braceStart = src.indexOf("{", start);
  const end = matchBrace(src, braceStart);
  if (end < 0) return null;
  return src.slice(start, end + 1);
}

function El(tag) { this.tag = tag; this.children = []; this.style = {}; }
El.prototype.appendChild = function (c) { this.children.push(c); return c; };

/** Walk a fake element tree and collect every node that matches `pred`. */
function walk(node, pred, out = []) {
  if (!node || typeof node !== "object") return out;
  if (pred(node)) out.push(node);
  for (const c of node.children || []) walk(c, pred, out);
  return out;
}
const textsIn = (root) => walk(root, (n) => typeof n.textContent === "string" && n.textContent !== "")
  .map((n) => n.textContent);

const SID = "perchlive-aa11bb22";
const cardA = { requestId: "req-A", method: "select", title: "First tool approval", options: ["yes", "no"] };
const cardB = { requestId: "req-B", method: "select", title: "Second tool approval", options: ["yes", "no"] };

/** Mount bdAnswerAsk + bdCollapseAsk + bdRenderAsk together on stubs. */
async function mountDrawerAsk() {
  const js = await emitted();
  const srcs = ["bdAnswerAsk", "bdCollapseAsk", "bdRenderAsk"].map((n) => {
    const src = extractFunction(js, n);
    assert.ok(src, n + " must be present in the emitted source");
    return src;
  });

  const bd = { sid: SID, pendingCard: null, askShown: null };
  const bdAskEl = new El("ask");
  const toasts = [];
  const cycleCalls = [];
  const calls = [];
  const perchApi = (method, path, payload) => {
    const entry = { method, path, payload, resolve: null };
    entry.done = new Promise((resolve) => { entry.resolve = resolve; });
    calls.push(entry);
    return entry.done;
  };
  const documentStub = { createElement: (tag) => new El(tag) };
  const clearEl = (el) => { if (el) el.children.length = 0; };

  const wrapper = new Function(
    "bd", "bdAskEl", "perchApi", "crowToast", "document", "clearEl", "bdUpdateCycleDisabled",
    srcs.join("\n") + "\nreturn { bdAnswerAsk: bdAnswerAsk, bdRenderAsk: bdRenderAsk };"
  );
  const api = wrapper(bd, bdAskEl, perchApi,
    (msg, opts) => { toasts.push({ msg: String(msg), opts }); },
    documentStub, clearEl, () => { cycleCalls.push(bd.pendingCard ? "pending" : "idle"); });

  return {
    bd, bdAskEl, toasts, calls, cycleCalls,
    bdAnswerAsk: api.bdAnswerAsk,
    /** What the SSE ask_user frame does: draw the card, mark it pending. */
    render: api.bdRenderAsk,
  };
}

function flush() { return new Promise((r) => setTimeout(r, 0)); }

test("a second card rendered before the first answer returns is NOT collapsed away", async () => {
  const h = await mountDrawerAsk();
  h.render(cardA);
  assert.equal(h.bd.pendingCard.requestId, "req-A", "precondition: card A is the pending card");

  // The operator answers card A; the POST is in flight.
  h.bdAnswerAsk({ value: "yes" }, "yes", cardA);
  assert.equal(h.calls.length, 1, "the answer went out");
  assert.deepEqual(h.calls[0].payload, { requestId: "req-A", value: "yes" });
  assert.equal(h.calls[0].path, "/interactive/" + SID + "/answer");

  // Card B's frame lands first: the pane shows B, B is the pending card.
  h.render(cardB);
  assert.equal(h.bd.pendingCard.requestId, "req-B", "precondition: card B took over the pane");

  // …then card A's response resolves 200.
  h.calls[0].resolve({ ok: true, status: 200, j: { ok: true } });
  await flush();

  assert.ok(h.bd.pendingCard, "card B must still be pending — the engine still holds it");
  assert.equal(h.bd.pendingCard.requestId, "req-B");
  assert.equal(h.bd.askShown.requestId, "req-B", "and it is still what the drawer shows");
  const answered = walk(h.bdAskEl, (n) => String(n.className || "").includes("bb-bd-ask-answered"));
  assert.equal(answered.length, 0, "no 'Answered' collapse may be drawn over card B");
  const rendered = walk(h.bdAskEl, (n) => String(n.className || "").includes("bb-bd-ask-card"));
  assert.equal(rendered.length, 1, "card B is still rendered");
  assert.ok(textsIn(h.bdAskEl).includes("Second tool approval"), "the visible card is B's, untouched");
  assert.ok(!textsIn(h.bdAskEl).some((x) => x.startsWith(T("botboard.bdAnsweredPrefix", "en"))),
    "and nothing says card B was answered");
});

test("the normal case is unchanged: a response for the shown card collapses to 'Answered: <label>'", async () => {
  const h = await mountDrawerAsk();
  h.render(cardA);
  h.bdAnswerAsk({ value: "yes" }, "yes", cardA);
  h.calls[0].resolve({ ok: true, status: 200, j: { ok: true } });
  await flush();

  assert.equal(h.bd.pendingCard, null, "the answered card is no longer pending");
  const answered = walk(h.bdAskEl, (n) => String(n.className || "").includes("bb-bd-ask-answered"));
  assert.equal(answered.length, 1, "the pane collapses to the answered line, exactly as before");
  assert.equal(answered[0].textContent, T("botboard.bdAnsweredPrefix", "en") + " yes");
  assert.equal(h.toasts.length, 0, "a 200 raises no toast");
});

test("a request_expired response for a card that is no longer shown leaves the NEW card rendered", async () => {
  const h = await mountDrawerAsk();
  h.render(cardA);
  h.bdAnswerAsk({ value: "yes" }, "yes", cardA);
  h.render(cardB);

  h.calls[0].resolve({ ok: false, status: 409, j: { error: "request_expired" } });
  await flush();

  assert.ok(h.bd.pendingCard, "card B is still answerable — its own answer never came back");
  assert.equal(h.bd.pendingCard.requestId, "req-B");
  assert.equal(h.bd.askShown.requestId, "req-B");
  const expired = walk(h.bdAskEl, (n) => String(n.className || "").includes("bb-bd-ask-expired"));
  assert.equal(expired.length, 0, "the answered card must not be re-rendered as expired over card B");
  assert.equal(walk(h.bdAskEl, (n) => String(n.className || "").includes("bb-bd-ask-card")).length, 1);
  assert.ok(textsIn(h.bdAskEl).includes("Second tool approval"), "B's card text survives");
  // The error toast is kept as it is: something did go wrong with that answer.
  assert.equal(h.toasts.length, 1);
  assert.equal(h.toasts[0].opts.type, "error");
});

test("request_expired while its own card IS shown still re-renders it read-only, as before", async () => {
  const h = await mountDrawerAsk();
  h.render(cardA);
  h.bdAnswerAsk({ value: "yes" }, "yes", cardA);
  h.calls[0].resolve({ ok: false, status: 409, j: { error: "request_expired" } });
  await flush();

  assert.equal(h.bd.pendingCard, null, "an expired card is not pending — it cannot be answered");
  assert.equal(h.bd.askShown.requestId, "req-A", "the card that expired is the one still shown");
  assert.equal(h.bd.askShown.expired, true, "re-rendered read-only, exactly as before");
  const expired = walk(h.bdAskEl, (n) => String(n.className || "").includes("bb-bd-ask-expired"));
  assert.equal(expired.length, 1);
  assert.ok(textsIn(h.bdAskEl).includes("First tool approval"), "the operator still sees what was asked");
  assert.equal(h.toasts.length, 1, "and the toast is unchanged");
});

test("an error response still toasts, and never touches the pane", async () => {
  const h = await mountDrawerAsk();
  h.render(cardA);
  h.bdAnswerAsk({ value: "yes" }, "yes", cardA);

  h.calls[0].resolve({ ok: false, status: 500, j: { error: "boom" } });
  await flush();

  assert.equal(h.toasts.length, 1, "the failure is reported");
  assert.equal(h.toasts[0].msg, "boom", "with the error the route named");
  assert.equal(h.bd.pendingCard.requestId, "req-A", "a failed answer leaves the card answerable");
});

// ---------------------------------------------------------------------------
// The drawer's own way to lose an answer: bdReset switched the drawer to
// another session while this POST was still in flight, so the response landed
// in a drawer that is no longer the one it was built for. "Answered: X" over
// the new session's card (or the OLD card re-rendered as expired in the new
// session) is a lie about what is on screen; the old session's card is also
// still waiting on that answer. capture bd.sid before the POST and return
// early, exactly as the Perch chat's answerAsk does.
// ---------------------------------------------------------------------------

test("an answer that resolves after bdReset switched sessions writes NOTHING into the new drawer", async () => {
  const h = await mountDrawerAsk();
  h.render(cardA);
  h.bdAnswerAsk({ value: "yes" }, "yes", cardA);
  assert.equal(h.calls.length, 1);
  assert.equal(h.calls[0].payload.requestId, "req-A");

  // bdReset() blanks the session-scoped bd object and the drawer is reopened on
  // another session, whose ask pane is still empty (no card raised yet).
  h.bd.sid = "perchlive-cc33dd44";
  h.bd.pendingCard = null;
  h.bd.askShown = null;
  h.bdAskEl.children.length = 0;

  h.calls[0].resolve({ ok: true, status: 200, j: { ok: true } });
  await flush();

  const answered = walk(h.bdAskEl, (n) => String(n.className || "").includes("bb-bd-ask-answered"));
  assert.equal(answered.length, 0, "no 'Answered' line may be drawn in the session we moved to");
  assert.equal(h.bdAskEl.children.length, 0, "the other session's ask pane stays empty");
  assert.equal(h.bd.pendingCard, null, "and it gains no pending card from a stale answer");
  assert.equal(h.bd.askShown, null);
  assert.equal(h.toasts.length, 0, "a delivered answer raises no toast");
});

test("a request_expired that resolves after bdReset re-renders nothing and toasts nothing", async () => {
  const h = await mountDrawerAsk();
  h.render(cardA);
  h.bdAnswerAsk({ value: "yes" }, "yes", cardA);

  h.bd.sid = "perchlive-cc33dd44";
  h.bd.pendingCard = null;
  h.bd.askShown = null;
  h.bdAskEl.children.length = 0;

  h.calls[0].resolve({ ok: false, status: 409, j: { error: "request_expired" } });
  await flush();

  const expired = walk(h.bdAskEl, (n) => String(n.className || "").includes("bb-bd-ask-expired"));
  assert.equal(expired.length, 0, "the other session's expired card must not be drawn over this one");
  assert.equal(h.bdAskEl.children.length, 0, "the other session's ask pane stays empty");
  assert.equal(h.bd.pendingCard, null);
  assert.equal(h.bd.askShown, null);
  assert.equal(h.toasts.length, 0, "a toast about a card in the session we left explains nothing here");
});

// ---------------------------------------------------------------------------
// The button wiring must answer the card it was RENDERED for, never whatever
// is pending at click time: a stale button (a queued tap, a click that outlived
// its card) must not send its option as an answer to a DIFFERENT question.
// bdRenderAsk therefore passes the card it is drawing into bdAnswerAsk.
// ---------------------------------------------------------------------------

test("a button rendered for card A answers with A's requestId, even after bd.pendingCard became B", async () => {
  const h = await mountDrawerAsk();
  h.render(cardA);

  // The operator's tap is queued on card A's button…
  const yesA = walk(h.bdAskEl, (n) => n.tag === "button" && n.textContent === "yes")[0];
  assert.ok(yesA, "card A rendered its 'yes' option button");

  // …and card B's frame lands before it runs.
  h.render(cardB);
  assert.equal(h.bd.pendingCard.requestId, "req-B", "precondition: card B is pending now");

  yesA.onclick();

  assert.equal(h.calls.length, 1, "the stale button still answers its own card");
  assert.deepEqual(h.calls[0].payload, { requestId: "req-A", value: "yes" },
    "the payload names card A — the card this button was rendered for — not B");
  assert.equal(h.calls[0].path, "/interactive/" + SID + "/answer");

  // And its response still may not touch card B.
  h.calls[0].resolve({ ok: true, status: 200, j: { ok: true } });
  await flush();
  assert.equal(h.bd.pendingCard.requestId, "req-B", "card B is still the pending card");
  assert.equal(walk(h.bdAskEl, (n) => String(n.className || "").includes("bb-bd-ask-answered")).length, 0,
    "and nothing collapses over it");
  assert.equal(walk(h.bdAskEl, (n) => String(n.className || "").includes("bb-bd-ask-card")).length, 1);
});

// ---------------------------------------------------------------------------
// Round 2 cleanup: the fallback is gone. Every handler bdRenderAsk wires now
// passes the card it drew, so `card||bd.pendingCard` could only ever resolve to
// the fallback for a caller that had no card at all — and there is no such
// caller: an answer must name the request it belongs to, never borrow whichever
// card happens to be pending when the click runs.
//
// (The direct bdAnswerAsk calls below therefore pass cardA, the same third
// argument a rendered option button or form carries.)
// ---------------------------------------------------------------------------

test("bdAnswerAsk with no card argument does nothing — no POST is invented for a card it never saw", async () => {
  const h = await mountDrawerAsk();
  h.render(cardA);
  assert.equal(h.bd.pendingCard.requestId, "req-A", "precondition: a card IS pending");

  h.bdAnswerAsk({ value: "yes" }, "yes");

  assert.equal(h.calls.length, 0, "without a card there is no requestId to answer: nothing is posted");
  await flush();
  assert.equal(h.calls.length, 0, "not even a delayed one");
  assert.equal(h.bd.pendingCard.requestId, "req-A", "and the pending card is left exactly as it was");
  assert.equal(h.toasts.length, 0, "silently — a call with no card is not an error to report");
  assert.equal(walk(h.bdAskEl, (n) => String(n.className || "").includes("bb-bd-ask-card")).length, 1,
    "the card is still drawn");
});