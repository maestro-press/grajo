// B32 (#367): when the owner's Approve is refused as `stale` — the version is no longer the content, files,
// source and title the page showed — the page says what that means in its own words, instead of handing the
// owner the server's "the bot changed meanwhile; reload and try again". Every other refusal still shows the
// server's message, and the server's text is untouched (other surfaces still use it).
//
// What this pins:
//   - both string tables (the viewer page's and the Library panel's) carry `approve_stale`, in en AND es,
//     with the owner-approved wording byte for byte;
//   - the viewer's approve handler, driven for real in a sandboxed DOM with a stubbed 409 `{code:"stale"}`,
//     shows that sentence and not the server's;
//   - any other refusal still shows the server's own message, exactly as before B32;
//   - the Library's own Approve (the drawer's separate handler for the same route) branches on the same code.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import vm from "node:vm";
import { VIEWER_STRINGS } from "../bundles/artifacts/panel/viewer-page.js";
import { ARTIFACTS_STRINGS } from "../bundles/artifacts/panel/artifacts.js";

const ROOT = join(import.meta.dirname, "..");
const VIEWER_CLIENT = readFileSync(join(ROOT, "bundles/artifacts/panel/static/viewer-client.js"), "utf8");
const PANEL_CLIENT = readFileSync(join(ROOT, "bundles/artifacts/panel/static/panel-client.js"), "utf8");

// The owner-approved wording (B32). Byte for byte, in both tables.
const EN = "This version changed since it was shown. Reload the page and check it again.";
const ES = "Esta versión cambió desde que se mostró. Recarga la página y vuelve a revisarla.";
// The server's own line for the same refusal (bundles/artifacts/panel/routes.js → store.js `stale`).
const SERVER_STALE = "the bot changed meanwhile; reload and try again";

/* ------------------------------------------------------------------------- the strings */

test("B32: the viewer and the Library both carry approve_stale, en and es, with the approved wording", () => {
  for (const [label, table] of [["VIEWER_STRINGS", VIEWER_STRINGS], ["ARTIFACTS_STRINGS", ARTIFACTS_STRINGS]]) {
    assert.equal(table.en.approve_stale, EN, `${label}.en.approve_stale`);
    assert.equal(table.es.approve_stale, ES, `${label}.es.approve_stale`);
    assert.notEqual(table.es.approve_stale, table.en.approve_stale, `${label}: the es line is translated`);
    assert.equal(/\{\w+\}/.test(table.en.approve_stale), false, `${label}: no placeholder to fill`);
  }
  // The server's text is not reused as the new sentence: this is owner-visible wording of its own.
  assert.notEqual(VIEWER_STRINGS.en.approve_stale, SERVER_STALE);
});

test("api() already hands its callers the status and the body's code — the client needs no change there", () => {
  for (const [label, src] of [["viewer-client.js", VIEWER_CLIENT], ["panel-client.js", PANEL_CLIENT]]) {
    assert.match(src, /e\.code = j\.error; e\.status = r\.status; e\.body = j;|e\.code = j\.error;/, `${label}: the refusal carries its code`);
  }
});

/* ------------------------------------------------------------- the viewer's approve, driven for real */

/**
 * A minimal DOM good enough for viewer-client.js: elements with children, attributes, a class list and their
 * `click` listeners recorded, so the approve handler can be pressed exactly as the owner would press it.
 */
function makeDom(strings) {
  const created = [];
  const classesOf = (node) => String(node.attrs.class || "").split(/\s+/).filter(Boolean);

  function makeNode(tag) {
    const node = {
      tagName: String(tag || "div").toLowerCase(),
      children: [],
      attrs: {},
      listeners: {},
      style: {},
      dataset: {},
      parentNode: null,
      _text: "",
      hidden: false,
      checked: false,
      selected: false,
      disabled: false,
      value: "",
      clientWidth: 0,
      clientHeight: 0,
      offsetHeight: 0,
      setAttribute(k, v) { node.attrs[k] = String(v); },
      removeAttribute(k) { delete node.attrs[k]; },
      getAttribute(k) { return node.attrs[k] ?? null; },
      appendChild(child) { node.children.push(child); child.parentNode = node; return child; },
      insertBefore(child, ref) {
        const at = node.children.indexOf(ref);
        if (at < 0) node.children.push(child); else node.children.splice(at, 0, child);
        child.parentNode = node;
        return child;
      },
      removeChild(child) {
        const at = node.children.indexOf(child);
        if (at >= 0) node.children.splice(at, 1);
        child.parentNode = null;
        return child;
      },
      remove() { if (node.parentNode) node.parentNode.removeChild(node); },
      replaceWith(next) {
        const parent = node.parentNode;
        if (!parent) return;
        parent.children[parent.children.indexOf(node)] = next;
        next.parentNode = parent;
        node.parentNode = null;
      },
      addEventListener(type, fn) { (node.listeners[type] = node.listeners[type] || []).push(fn); },
      querySelector() { return null; },
      querySelectorAll() { return []; },
      getBoundingClientRect() { return { left: 0, top: 0, width: 1, height: 1 }; },
      focus() {},
      click() { (node.listeners.click || []).forEach((fn) => fn({})); },
      close() {},
      showModal() {},
      scrollIntoView() {},
      classList: {
        add: (c) => { const s = new Set(classesOf(node)); s.add(c); node.attrs.class = [...s].join(" "); },
        remove: (c) => { const s = new Set(classesOf(node)); s.delete(c); node.attrs.class = [...s].join(" "); },
        contains: (c) => classesOf(node).includes(c),
        toggle: (c, on) => {
          const want = on === undefined ? !classesOf(node).includes(c) : !!on;
          if (want) node.classList.add(c); else node.classList.remove(c);
          return want;
        },
      },
    };
    Object.defineProperty(node, "textContent", {
      get: () => node._text,
      set: (v) => { node._text = v == null ? "" : String(v); if (!node._text) node.children.length = 0; },
    });
    Object.defineProperty(node, "firstChild", { get: () => node.children[0] || null });
    Object.defineProperty(node, "lastChild", { get: () => node.children[node.children.length - 1] || null });
    created.push(node);
    return node;
  }

  const viewerRoot = makeNode("div");
  viewerRoot.id = "crow-artifact-viewer";
  viewerRoot.dataset.strings = JSON.stringify(strings);
  viewerRoot.dataset.artifact = "art_abc12345";
  viewerRoot.dataset.thread = "";
  viewerRoot.dataset.version = "1";

  const doc = {
    visibilityState: "visible",
    title: "",
    getElementById: (id) => (id === "crow-artifact-viewer" ? viewerRoot : null),
    querySelector: () => null,
    querySelectorAll: () => [],
    createElement: (tag) => makeNode(tag),
    addEventListener() {},
  };
  return { doc, created, classesOf, textOf };
}

/** Every text a node carries, however it is nested (banner text is a span inside the banner div). */
function textOf(node) {
  if (!node) return "";
  if (node.children.length) return node.children.map(textOf).join("");
  return node._text;
}

const settle = async () => { for (let i = 0; i < 25; i += 1) await new Promise((r) => setImmediate(r)); };

const respond = (status, body) => ({ ok: status >= 200 && status < 300, status, json: () => Promise.resolve(body) });

/** The artifact the page loads: one current version carrying the four digests the approve posts back. */
function payload() {
  const hex = (c) => c.repeat(64);
  return {
    artifact: { id: "art_abc12345", title: "Weekly listings", type: "page", current_version: 1, created_by_bot: null },
    versions: [{
      n: 1, state: "current", content_hash: hex("a"), files_sha256: hex("b"),
      source_sha256: hex("c"), title_sha256: hex("d"),
    }],
    threads: [],
    activeRound: null,
    lockedThreads: [],
  };
}

/**
 * Load viewer-client.js in the sandbox with `approve` as the answer to the POST the Run button makes, press
 * that button, and hand back the banner text the owner would read.
 */
async function pressApprove(approve, strings = VIEWER_STRINGS.en) {
  const { doc, created, classesOf } = makeDom(strings);
  const window = { addEventListener() {}, getComputedStyle: () => ({ position: "static" }), prompt: () => null, confirm: () => true, crowCsrf: () => "csrf-token" };
  window.top = window;
  window.CrowArtifactViewer = {
    mount: () => ({ load: () => Promise.resolve(null), setCommentMode() {}, setPins() {}, reload: () => Promise.resolve(), showBlock: () => Promise.resolve(), destroy() {} }),
  };
  const location = { host: "localhost:3001", search: "", pathname: "/dashboard/artifacts/view/art_abc12345", replace() {} };
  const fetch = (path, init) => {
    const method = (init && init.method) || "GET";
    if (method === "POST" && /\/versions\/1\/approve$/.test(path)) return Promise.resolve(respond(approve.status, approve.body));
    if (method === "GET" && /^\/api\/artifacts\/[^/?]+(\?|$)/.test(path)) return Promise.resolve(respond(200, payload()));
    return Promise.resolve(respond(200, {}));
  };
  const sandbox = { document: doc, window, location, fetch, console, setTimeout, clearTimeout };
  vm.createContext(sandbox);
  vm.runInContext(VIEWER_CLIENT, sandbox, { filename: "viewer-client.js" });
  await settle();   // the page loaded: refresh() + mountFrame()

  const find = (cls) => created.find((n) => classesOf(n).includes(cls));
  const runBtn = find("cv-run");
  const banners = find("cv-banners");
  assert.ok(runBtn && banners, "the Run button and the banner area are built");
  assert.ok(runBtn.listeners.click && runBtn.listeners.click.length, "the Run button is the approve");
  runBtn.click();
  await settle();
  return textOf(banners);
}

test("B32: a 409 `stale` approve shows approve_stale, never the server's message", async () => {
  const shown = await pressApprove({ status: 409, body: { error: "stale", message: SERVER_STALE } });
  assert.equal(shown, EN, "the owner reads the approved sentence");
  assert.ok(!shown.includes(SERVER_STALE), "and not the server's line");
});

test("B32: every other refusal still shows the server's own message", async () => {
  const forbidden = await pressApprove({ status: 403, body: { error: "forbidden", message: "that bot can't work on this artifact" } });
  assert.equal(forbidden, "that bot can't work on this artifact", "an unrelated refusal is unchanged by B32");

  const generic = await pressApprove({ status: 500, body: { error: "error", message: "the version could not be approved" } });
  assert.equal(generic, "the version could not be approved", "and so is a plain failure");
});

test("B32: in es the same refusal shows the es sentence (the table the page was rendered with)", async () => {
  const shown = await pressApprove({ status: 409, body: { error: "stale", message: SERVER_STALE } }, VIEWER_STRINGS.es);
  assert.equal(shown, ES);
});

/* ---------------------------------------------------------- the Library's own Approve (same route) */

test("B32: the Library's drawer Approve branches on the same stale code, and fails every other refusal as before", () => {
  const start = PANEL_CLIENT.indexOf('class: "btn btn-secondary btn-sm ca-approve"');
  const end = PANEL_CLIENT.indexOf("ul.appendChild(li);", start);
  assert.ok(start > 0 && end > start, "the drawer's approve handler is found");
  const handler = PANEL_CLIENT.slice(start, end);
  assert.match(handler, /e\.code === "stale"\) \{ panel\.appendChild\(el\("p", \{ class: "ca-err", role: "alert", text: T\.approve_stale \}\)\)/,
    "the stale refusal is said with approve_stale");
  assert.match(handler, /fail\(e\)/, "every other refusal keeps the drawer's existing fail line");
  assert.match(handler, /titleSha256: v\.title_sha256/, "and the binding it posts is untouched");
});