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
  h.bdAnswerAsk({ value: "yes" }, "yes");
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
  h.bdAnswerAsk({ value: "yes" }, "yes");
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
  h.bdAnswerAsk({ value: "yes" }, "yes");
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
  h.bdAnswerAsk({ value: "yes" }, "yes");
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
  h.bdAnswerAsk({ value: "yes" }, "yes");

  h.calls[0].resolve({ ok: false, status: 500, j: { error: "boom" } });
  await flush();

  assert.equal(h.toasts.length, 1, "the failure is reported");
  assert.equal(h.toasts[0].msg, "boom", "with the error the route named");
  assert.equal(h.bd.pendingCard.requestId, "req-A", "a failed answer leaves the card answerable");
});