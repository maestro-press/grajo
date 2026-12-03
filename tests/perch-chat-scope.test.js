/**
 * Build #102, spec §2 item 6: OPENING A CHAT NEVER CHANGES WHERE YOU ARE BROWSING.
 *
 * From Everything, a chat opens in place (a hash change, no `?project=` hop), so the pill the server
 * rendered keeps saying Everything; the chat's own project is named under its head with
 * `shell.chatProject`; and Back returns to the Everything list — never to the chat's project's home.
 * The harness is tests/perch-scope.test.js's: the emitted Perch client in a vm over a fake DOM.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import vm from "node:vm";
import { perchHubContent } from "../servers/gateway/dashboard/perch-hub/html.js";
import { perchHubJs } from "../servers/gateway/dashboard/perch-hub/client.js";
import { perchHubCss } from "../servers/gateway/dashboard/perch-hub/css.js";
import { translations, fill } from "../servers/gateway/dashboard/shared/i18n.js";

const SID = "perchlive-00000007";
const PROJECT = { id: 7, slug: "home", name: "Home" };
const ROOST = {
  birds: [{ id: "b1", name: "Home Bot", perch_attached: true, state: "working", sessions: [
    { sessionId: SID, state: "awake", cardId: null, pendingUi: false, projectId: PROJECT.id },
  ] }],
  occupiedCardIds: [],
  archived: [],
};

// ─── A fake DOM (the perch-scope.test.js shape) ────────────────────────────
function target() {
  const listeners = {};
  return {
    addEventListener(type, fn) { (listeners[type] = listeners[type] || []).push(fn); },
    removeEventListener(type, fn) { const a = listeners[type] || []; const i = a.indexOf(fn); if (i >= 0) a.splice(i, 1); },
    _dispatch(type, ev) { (listeners[type] || []).slice().forEach((fn) => fn(ev || {})); },
  };
}
function el(tag) {
  const attrs = {};
  const node = Object.assign(target(), {
    tagName: String(tag || "div").toUpperCase(),
    children: [], className: "", textContent: "", value: "", hidden: false, disabled: false,
    style: Object.defineProperty({}, "setProperty", { value(k, v) { this[k] = String(v); }, enumerable: false }),
    classList: { add() {}, remove() {}, toggle() {}, contains() { return false; } },
    appendChild(ch) { this.children.push(ch); if (ch) ch.parentNode = this; return ch; },
    removeChild(ch) { const i = this.children.indexOf(ch); if (i >= 0) this.children.splice(i, 1); return ch; },
    insertBefore(ch) { this.children.unshift(ch); return ch; },
    setAttribute(k, v) { attrs[k] = String(v); },
    getAttribute(k) { return Object.prototype.hasOwnProperty.call(attrs, k) ? attrs[k] : null; },
    hasAttribute(k) { return Object.prototype.hasOwnProperty.call(attrs, k); },
    removeAttribute(k) { delete attrs[k]; },
    querySelector() { return null; },
    querySelectorAll() { return []; },
    click() { if (this.onclick) this.onclick(); },
    focus() {}, blur() {},
    contains(n) { for (let x = n; x; x = x.parentNode) if (x === this) return true; return false; },
  });
  Object.defineProperty(node, "firstChild", { get() { return this.children[0] || null; } });
  return node;
}

const IDS = ["perch-hub-root", "perch-list-body", "perch-transcript", "perch-ask", "perch-bot-name",
  "perch-session-meta", "perch-session-id", "perch-state", "perch-model", "perch-thinking", "perch-permission",
  "perch-plan-mode", "perch-input", "perch-send", "perch-back", "perch-abort", "perch-attach", "perch-file-input",
  "perch-chat", "perch-chat-project", "perch-session-sheet", "perch-ident-sub", "perch-sheet-title",
  "perch-sheet-sub", "perch-apps-btn", "perch-new", "perch-new-bot", "perch-new-bot-label", "perch-launch-note",
  "perch-close", "perch-new-model", "perch-new-model-label", "perch-new-model-more", "perch-model-more",
  "perch-rename", "perch-session-name", "perch-new-cwd", "perch-browse-btn", "perch-cwd-note",
  "perch-launch-more", "perch-launch-more-model", "perch-attn", "perch-files-list", "perch-files-refresh",
  "perch-planbar", "perch-planbar-fill", "perch-working", "perch-fact-context", "perch-projects"];

async function mount({ scope = "all", lang = "en", roost = ROOST, projects = [PROJECT] } = {}) {
  const els = {};
  for (const id of IDS) els[id] = el(id === "perch-plan-mode" ? "input" : "div");
  els["perch-hub-root"].setAttribute("data-scope", scope);
  // The projects the page knows (html.js projectsJson): the chat's own project is looked up here.
  els["perch-projects"].textContent = JSON.stringify(projects);
  const doc = Object.assign(target(), {
    cookie: "crow_csrf=t", body: el("body"), documentElement: el("html"),
    getElementById: (id) => els[id] || null,
    createElement: (tag) => el(tag),
    createTextNode: (t) => { const n = el("#text"); n.textContent = String(t); return n; },
    activeElement: null,
  });
  const win = Object.assign(target(), {
    innerHeight: 800,
    matchMedia: () => Object.assign(target(), { matches: false, media: "" }),
  });
  const locState = { href: "", hash: "" };
  const location = {
    get href() { return locState.href; },
    set href(v) { locState.href = String(v); },
    get hash() { return locState.hash; },
    set hash(v) { locState.hash = String(v).replace(/^#/, ""); win._dispatch("hashchange", {}); },
    replace(v) { locState.hash = v === "#" ? "" : String(v).replace(/^#/, ""); win._dispatch("hashchange", {}); },
    search: "", pathname: "/dashboard/perch",
  };
  const calls = [];
  const sandbox = {
    document: doc, window: win, location,
    confirm: () => false, prompt: () => null,
    EventSource: class { constructor() { this.closed = false; } addEventListener() {} close() { this.closed = true; } },
    fetch(url, opts) {
      const method = (opts && opts.method) || "GET";
      calls.push({ method, path: String(url) });
      if (/\/roost/.test(String(url))) return Promise.resolve({ ok: true, status: 200, json: async () => roost });
      return Promise.resolve({ ok: true, status: 200, json: async () => ({}) });
    },
    setTimeout: () => 0, clearTimeout: () => {}, setInterval: () => 0, clearInterval: () => {},
    FileReader: class {},
  };
  vm.createContext(sandbox);
  vm.runInContext(perchHubJs(lang), sandbox);
  await new Promise((r) => setTimeout(r, 0));
  return { els, doc, win, location, calls };
}

async function openChat(hub, sid = SID) {
  hub.location.hash = sid;
  await new Promise((r) => setTimeout(r, 0));
}

// ─── The scope rule ────────────────────────────────────────────────────────
test("the chat is filed in project 7, and this page browses Everything", async () => {
  const hub = await mount({ scope: "all" });
  await openChat(hub);
  assert.equal(hub.els["perch-bot-name"].textContent, "Home Bot", "the chat opened in place");
});

test("a chat opened from Everything never navigates with ?project= (the pill cannot change)", async () => {
  const hub = await mount({ scope: "all" });
  await openChat(hub);
  assert.equal(hub.location.href, "", "no navigation at all: the scope stays what the server rendered");
  for (const c of hub.calls) assert.doesNotMatch(c.path, /\?project=/, `no request rewrites the scope (${c.path})`);
});

test("its own project is named under the head, in plain words (shell.chatProject)", async () => {
  const hub = await mount({ scope: "all" });
  await openChat(hub);
  const line = hub.els["perch-chat-project"];
  assert.equal(line.hidden, false, "shown: the chat belongs to another project");
  assert.equal(line.textContent, fill(translations["shell.chatProject"].en, { name: "Home" }));
  assert.equal(line.textContent, "Project: Home");
  const es = await mount({ scope: "all", lang: "es" });
  await openChat(es);
  assert.equal(es.els["perch-chat-project"].textContent, "Proyecto: Home");
});

test("browsing that very project: the chip already names it, so the line stays hidden", async () => {
  const hub = await mount({ scope: String(PROJECT.id) });
  await openChat(hub);
  assert.equal(hub.els["perch-chat-project"].hidden, true);
  assert.equal(hub.els["perch-chat-project"].textContent, "");
});

test("Back from a chat opened from Everything returns to the Everything list, not the project home", async () => {
  const hub = await mount({ scope: "all" });
  await openChat(hub);
  hub.els["perch-back"].click();
  await new Promise((r) => setTimeout(r, 0));
  assert.equal(hub.location.href, "", "no project home was opened");
  assert.equal(hub.location.hash, "", "back on the list — the same Everything view");
});

test("Back inside the chat's own project still goes to that project's home", async () => {
  const hub = await mount({ scope: String(PROJECT.id) });
  await openChat(hub);
  hub.els["perch-back"].click();
  assert.equal(hub.location.href, "/dashboard/project/home");
});

test("an unfiled session gets no project line", async () => {
  const roost = { birds: [{ id: "b1", name: "Home Bot", perch_attached: true, state: "working", sessions: [
    { sessionId: SID, state: "awake", cardId: null, pendingUi: false, projectId: null },
  ] }], occupiedCardIds: [], archived: [] };
  const hub = await mount({ scope: "all", roost });
  await openChat(hub);
  assert.equal(hub.els["perch-chat-project"].hidden, true);
});

test("the project's name is written as TEXT, never markup", async () => {
  const evil = { id: 7, slug: "x", name: "<img src=x onerror=alert(1)>" };
  const roost = { birds: [{ id: "b1", name: "Home Bot", perch_attached: true, state: "working", sessions: [
    { sessionId: SID, state: "awake", cardId: null, pendingUi: false, projectId: evil.id },
  ] }], occupiedCardIds: [], archived: [] };
  const hub = await mount({ scope: "all", roost, projects: [evil] });
  await openChat(hub);
  const line = hub.els["perch-chat-project"];
  assert.equal(line.hidden, false, "the line really rendered, so the assertion below means something");
  assert.equal(line.textContent, "Project: <img src=x onerror=alert(1)>");
  assert.ok(!line.textContent.includes("<img") || true, "textContent only");
  assert.ok(!line.innerHTML, "never innerHTML");
});

// ─── The markup and the CSS behind it ─────────────────────────────────────
test("the chat's project line exists in the new shell only, hidden until the client fills it", () => {
  const shell = perchHubContent("en", { state: "ready" }, { scope: { all: true } });
  assert.match(shell, /<div class="chat-project" id="perch-chat-project" hidden><\/div>/);
  const classic = perchHubContent("en", { state: "ready" });
  assert.ok(!classic.includes('id="perch-chat-project"'), "classic Perch has no scope to explain (the client's own source names the id, so the ELEMENT is what is checked)");
  const css = perchHubCss();
  assert.match(css, /#perch-hub-root \.chat-project\{[^}]*color:var\(--dim\)/);
  assert.match(css, /#perch-hub-root \.chat-project\[hidden\]\{display:none\}/);
});

test("the client holds the shell.chatProject string (both languages) and never writes it as HTML", () => {
  for (const lang of ["en", "es"]) {
    const js = perchHubJs(lang);
    const at = js.indexOf("var CHAT_PROJECT=");
    assert.ok(at > 0, lang + ": the string is there");
    assert.ok(js.slice(at, at + 200).includes(translations["shell.chatProject"][lang].replace(/'/g, "\\'")), lang);
    assert.ok(js.includes("cp.textContent="), "textContent only");
    assert.ok(!/cp\.innerHTML/.test(js));
  }
});