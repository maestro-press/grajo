// #36: the Board panel in the Perch chat (perch-hub/board-panel.js), the tab that replaced
// Activity. The snippet runs in a vm sandbox with the hub's shared-scope helpers stubbed
// (tests/perch-card-chip.test.js pattern); GET /bot/:id/cards and every write are stubbed.
import { test } from "node:test";
import assert from "node:assert/strict";
import vm from "node:vm";
import { readFileSync } from "node:fs";
import { perchHubJs } from "../servers/gateway/dashboard/perch-hub/client.js";
import { perchBoardPanelJs } from "../servers/gateway/dashboard/perch-hub/board-panel.js";
import { translations } from "../servers/gateway/dashboard/shared/i18n.js";

function makeEl(tag) {
  const node = {
    tagName: String(tag || "div").toUpperCase(), children: [], parentNode: null, hidden: false,
    className: "", textContent: "", value: "", href: "", type: "", onclick: null, onchange: null, onsubmit: null,
    appendChild(c) { this.children.push(c); c.parentNode = this; return c; },
    removeChild(c) { const i = this.children.indexOf(c); if (i >= 0) this.children.splice(i, 1); c.parentNode = null; return c; },
    setAttribute(k, v) { this["attr:" + k] = v; },
    getAttribute(k) { return this["attr:" + k] ?? null; },
    get firstChild() { return this.children[0] || null; },
  };
  Object.defineProperty(node, "innerHTML", { set() { throw new Error("innerHTML sink reached"); }, get() { return ""; } });
  return node;
}
function walk(n, fn) { fn(n); for (const c of n.children) walk(c, fn); }
function byClass(n, cls) { const o = []; walk(n, (x) => { if (String(x.className || "").split(/\s+/).includes(cls)) o.push(x); }); return o; }
function allText(n) { const o = []; walk(n, (x) => { if (x.textContent) o.push(x.textContent); }); return o; }
const tick = async () => { for (let i = 0; i < 8; i++) await new Promise((r) => setImmediate(r)); };
const json = (body, status = 200) => ({ ok: status >= 200 && status < 300, status, json: () => Promise.resolve(body) });

const card = (o) => ({ id: 1, title: "A card", status: "pending", lane: "up_next", priority: 3,
  latest_result_id: null, latest_result_outcome: null, latest_result_status: null, version: "0123456789abcdef",
  href: "/dashboard/bot-board?bot=scout#open=1", ...o });
const onBoard = (lanes, o = {}) => ({
  bot: { id: "scout", name: "Scout", perch: true }, project_id: 4, board: "on", turn_on: false,
  counts: { needs_you: (lanes.needs_you || []).length, working: (lanes.working || []).length, up_next: (lanes.up_next || []).length, done: (lanes.done || []).length },
  lanes: { needs_you: [], working: [], up_next: [], done: [], ...lanes }, ...o,
});

function mount({ board = onBoard({ up_next: [card()] }), write = () => json({ ok: true }), confirm = () => true } = {}) {
  const els = { "perch-board": makeEl("div"), "perch-board-msg": makeEl("p") };
  els["perch-board-msg"].hidden = true;
  const state = { board };
  const fetches = [];
  const sandbox = {
    console, URLSearchParams,
    document: { createElement: (tag) => makeEl(tag) },
    el: (id) => els[id] || null,
    clearEl: (n) => { while (n && n.children.length) n.removeChild(n.children[0]); },
    csrf: () => "tok", live: () => true, current: { sid: "perchlive-a", botId: "scout" },
    window: { confirm: (m) => { sandbox.confirms.push(m); return confirm(m); } },
    confirms: [],
    fetch(url, opts) {
      const method = (opts && opts.method) || "GET";
      const u = String(url);
      let body;
      if (opts && opts.body) { try { body = JSON.parse(opts.body); } catch { body = String(opts.body); } }
      fetches.push({ method, url: u, body, headers: opts && opts.headers });
      if (method === "GET") return Promise.resolve(json(state.board));
      return Promise.resolve(write(u, body));
    },
    __export(api) { sandbox.api = api; },
  };
  sandbox.line = (cls, text) => { const d = makeEl("div"); if (cls) d.className = cls; d.textContent = text == null ? "" : String(text); return d; };
  vm.createContext(sandbox);
  vm.runInContext(`(function(){\n${perchBoardPanelJs("en")}\n;__export({ shown: boardPanelShown, changed: boardPanelChanged, reset: resetBoardPanel, setThis: bpSetThisCard });\n})();`, sandbox);
  return { sandbox, els, fetches, state, api: sandbox.api, box: els["perch-board"] };
}
const gets = (h) => h.fetches.filter((f) => f.method === "GET");
const posts = (h) => h.fetches.filter((f) => f.method === "POST");

test("the snippet is spliced into the hub script, is safe to emit, and every key has en and es", () => {
  for (const lang of ["en", "es"]) {
    const js = perchHubJs(lang);
    assert.ok(js.includes(perchBoardPanelJs(lang)), "spliced verbatim");
    assert.doesNotThrow(() => new Function(js), lang + " parses");
    assert.equal(perchBoardPanelJs(lang).includes("`"), false, "no backtick");
    assert.equal(perchBoardPanelJs(lang).includes("${"), false, "no dollar-brace");
    assert.ok(!/\.innerHTML\s*\+?=|insertAdjacentHTML|document\.write/.test(perchBoardPanelJs(lang)), "no HTML sink");
  }
  const src = readFileSync(new URL("../servers/gateway/dashboard/perch-hub/board-panel.js", import.meta.url), "utf8");
  for (const k of new Set([...src.matchAll(/tJs\("([^"]+)"/g)].map((m) => m[1]))) {
    assert.ok(translations[k] && translations[k].en && translations[k].es, k + " has en and es");
  }
  assert.ok(perchBoardPanelJs("es").includes("Tarjeta de este chat"));
});

test("nothing loads until the tab opens; then the bot's board is drawn by lane", async () => {
  const h = mount({ board: onBoard({ needs_you: [card({ id: 2, title: "Asks you", lane: "needs_you" })], up_next: [card()] }) });
  h.api.changed(); await tick();
  assert.equal(gets(h).length, 0, "a closed tab never fetches");
  h.api.shown(true); await tick();
  assert.deepEqual(gets(h).map((f) => f.url), ["/dashboard/bot-board-api/bot/scout/cards"]);
  const lanes = byClass(h.box, "bp-lane").map((s) => s["attr:data-lane"]);
  assert.deepEqual(lanes, ["needs_you", "up_next"], "empty lanes are not drawn");
  const txt = allText(h.box);
  assert.ok(txt.includes("Needs you") && txt.includes("Up next") && txt.includes("Asks you") && txt.includes("#1"));
  assert.equal(byClass(h.box, "bp-add-btn")[0].textContent, "Add");
});

test("a turn ending reloads only while the tab is open", async () => {
  const h = mount();
  h.api.shown(true); await tick();
  h.api.changed(); await tick();
  assert.equal(gets(h).length, 2);
  h.api.shown(false);
  h.api.changed(); await tick();
  assert.equal(gets(h).length, 2, "a hidden tab is not refetched");
});

test("this chat's card leads its lane and is marked", async () => {
  const h = mount({ board: onBoard({ up_next: [card({ id: 1 }), card({ id: 9, title: "Mine" })] }) });
  h.api.setThis(9);
  h.api.shown(true); await tick();
  const rows = byClass(h.box, "bp-card");
  assert.equal(rows[0]["attr:data-card"], "9");
  assert.ok(String(rows[0].className).includes("bp-this"));
  assert.equal(byClass(rows[0], "bp-this-tag")[0].textContent, "This chat's card");
  assert.equal(byClass(rows[1], "bp-this-tag").length, 0);
});

test("a hostile title stays text", async () => {
  const h = mount({ board: onBoard({ up_next: [card({ title: "<img src=x onerror=alert(1)>" })] }) });
  h.api.shown(true); await tick();
  assert.equal(byClass(h.box, "bp-title")[0].textContent, "<img src=x onerror=alert(1)>");
});

test("Add posts the title to this bot's project and reloads", async () => {
  const h = mount();
  h.api.shown(true); await tick();
  const form = h.box.children.find((c) => c.className === "bp-add");
  const input = form.children[0];
  input.value = "  New thing  ";
  form.onsubmit({ preventDefault() {} }); await tick();
  assert.deepEqual(posts(h).map((f) => [f.url, f.body]), [["/dashboard/bot-board-api/card", { title: "New thing", project_id: 4 }]]);
  assert.equal(posts(h)[0].headers["X-Crow-Csrf"], "tok");
  assert.equal(gets(h).length, 2, "reloaded after the write");
  input.value = "   ";
  form.onsubmit({ preventDefault() {} }); await tick();
  assert.equal(posts(h).length, 1, "a blank title posts nothing");
});

test("Start now is offered on Up next cards of a Perch bot and gives the card with start", async () => {
  const h = mount({ board: onBoard({ up_next: [card()], working: [card({ id: 3, lane: "working" })] }) });
  h.api.shown(true); await tick();
  const starts = byClass(h.box, "bp-start");
  assert.equal(starts.length, 1, "only the Up next card");
  assert.equal(starts[0].textContent, "Start now");
  starts[0].onclick(); await tick();
  assert.deepEqual(posts(h).map((f) => [f.url, f.body]), [["/dashboard/perch-api/cards/1/give", { bot_id: "scout", start: true }]]);
});

test("a bot without Perch has no Start now, and its Add says it is for later", async () => {
  const h = mount({ board: onBoard({ up_next: [card()] }, { bot: { id: "scout", name: "Scout", perch: false } }) });
  h.api.shown(true); await tick();
  assert.equal(byClass(h.box, "bp-start").length, 0);
  assert.equal(byClass(h.box, "bp-add-btn")[0].textContent, "Add to board for later");
});

test("Move sends the lane route what it saw; a failure or partial result is confirmed first", async () => {
  let n = 0;
  const h = mount({
    board: onBoard({ needs_you: [card({ id: 5, lane: "needs_you", latest_result_id: 77, latest_result_status: "recorded", latest_result_outcome: "partial" })] }),
    write: () => (++n === 1 ? json({ error: "refused", reason: "confirm_failure" }, 409) : json({ ok: true, lane: "done" })),
  });
  h.api.shown(true); await tick();
  const sel = byClass(h.box, "bp-move")[0];
  assert.deepEqual(sel.children.map((o) => o.value), ["", "working", "up_next", "done"], "its own lane is not offered");
  sel.value = "done"; sel.onchange(); await tick();
  assert.deepEqual(posts(h).map((f) => f.body), [
    { to: "done", from: "needs_you", seen_result_id: 77, seen_version: "0123456789abcdef" },
    { to: "done", from: "needs_you", seen_result_id: 77, seen_version: "0123456789abcdef", accept_failure: true },
  ]);
  assert.equal(posts(h)[0].url, "/dashboard/shell-api/cards/5/lane");
  assert.equal(h.sandbox.confirms.length, 1);
});

test("a declined confirm sends nothing more and redraws", async () => {
  const h = mount({
    board: onBoard({ needs_you: [card({ id: 5, lane: "needs_you", latest_result_id: 77 })] }),
    write: () => json({ error: "refused", reason: "confirm_failure" }, 409), confirm: () => false,
  });
  h.api.shown(true); await tick();
  const sel = byClass(h.box, "bp-move")[0];
  sel.value = "done"; sel.onchange(); await tick();
  assert.equal(posts(h).length, 1);
  assert.equal(gets(h).length, 2);
});

test("Archive posts the archive route; a failed write says so", async () => {
  const h = mount({ write: () => json({ error: "boom" }, 500) });
  h.api.shown(true); await tick();
  byClass(h.box, "bp-archive")[0].onclick(); await tick();
  assert.equal(posts(h)[0].url, "/dashboard/bot-board-api/card/1/archive");
  assert.equal(gets(h).length, 2, "redrawn from the server");
  assert.equal(h.els["perch-board-msg"].hidden, false, "the failure stays on screen after the redraw");
});

test("a bot with no board offers Turn on a board, which posts Bot Builder's board_on and reloads", async () => {
  const h = mount({ board: { bot: { id: "plain", name: "Plain", perch: false }, project_id: null, board: "off", reason: "no_project", turn_on: true, counts: null, lanes: null } });
  h.api.shown(true); await tick();
  assert.ok(allText(h.box).includes("This bot has no board."));
  const btn = byClass(h.box, "bp-turn-on")[0];
  assert.equal(btn.textContent, "Turn on a board");
  btn.onclick(); await tick();
  const p = posts(h)[0];
  assert.equal(p.url, "/dashboard/bot-builder");
  assert.equal(p.headers["X-Crow-Csrf"], "tok");
  assert.equal(p.body, "action=board_on&bot_id=plain&return=board");
  assert.equal(gets(h).length, 2);
});

test("a board-off bot that cannot be turned on here shows no button", async () => {
  const h = mount({ board: { bot: { id: "c", name: "C", perch: false }, board: "off", reason: "no_slug", turn_on: false, lanes: null } });
  h.api.shown(true); await tick();
  assert.equal(byClass(h.box, "bp-turn-on").length, 0);
});

test("an empty board says so; Done links to the whole board when it holds more", async () => {
  const h = mount({ board: onBoard({}) });
  h.api.shown(true); await tick();
  assert.ok(allText(h.box).includes("No cards yet."));
  const d = mount({ board: onBoard({ done: [card({ id: 8, lane: "done" })] }, { counts: { needs_you: 0, working: 0, up_next: 0, done: 12 } }) });
  d.api.shown(true); await tick();
  const more = byClass(d.box, "bp-more")[0];
  assert.equal(more.textContent, "See all on the board");
  assert.equal(more.href, "/dashboard/bot-board?bot=scout");
});

test("a load that answers after the chat moved on draws nothing", async () => {
  let release;
  const gate = new Promise((r) => { release = r; });
  const h = mount();
  h.sandbox.fetch = (u, o) => { h.fetches.push({ method: "GET", url: u }); return gate.then(() => json(h.state.board)); };
  h.api.shown(true);
  h.sandbox.current.sid = "perchlive-b"; h.api.reset();
  release(); await tick();
  assert.equal(h.box.children.length, 0);
});

test("a failed load says so", async () => {
  const h = mount();
  h.sandbox.fetch = () => Promise.resolve(json({ error: "not_owner" }, 403));
  h.api.shown(true); await tick();
  assert.equal(h.els["perch-board-msg"].hidden, false);
  assert.ok(h.els["perch-board-msg"].textContent.length > 0);
});
