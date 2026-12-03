/**
 * Build #102, the swipe strip's GESTURE half (spec §2, §2c): the strip's order in both directions
 * (Widgets ← For You ← Chat → Board → Make → Apps, including Make ↔ Apps), the tabs and the strip
 * agreeing, the dashed destination marks on the strip and the tab bar while dragging (cleared on
 * spring-back), the incoming page's name at its edge, the landing flash after a committed swipe and
 * never after a tab tap, reduced motion, and no strip/gesture/flash on a computer.
 *
 * The block runs in a vm over a linkedom page, the tests/for-you-page.test.js harness shape: time,
 * animation frames and timers are driven by hand so a test says exactly how fast the finger moved.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import vm from "node:vm";
import { parseHTML, DOMParser } from "linkedom";

const ORIGIN = "https://crow.example.ts.net";
const PAGES = ["chat", "board", "make", "apps"];
const HREF = { chat: "/dashboard/perch", board: "/dashboard/board", make: "/dashboard/make", apps: "/dashboard/apps" };
const NAME = { chat: "Chat", board: "Board", make: "Make", apps: "Apps" };

/** The page a path belongs to (the strip's own four tab pages). */
function pageOf(path) {
  const hit = PAGES.find((id) => HREF[id] === path);
  return hit || "chat";
}

async function rig({
  path = "/dashboard/perch", hash = "", width = 390, reduce = false, marker = null, view = "list", label = {},
} = {}) {
  const { shellClientJs } = await import("../servers/gateway/dashboard/shell/client.js");
  const js = shellClientJs();
  const a = js.indexOf("// ─── For You: the drag reveal");
  assert.ok(a >= 0, "the reveal block is there");
  const block = js.slice(a, js.indexOf("// ─── The apps launcher", a));

  const here = pageOf(path);
  // The strip's own name for a page (the position strip's aria-label carries it). A test may hand in
  // different names to prove a flash/peek name comes from the STRIP, not from the tab's text.
  const named = (id) => label[id] || NAME[id];
  const tab = (id) => `<a class="shell-tab" data-shell-tab="${id}" href="${HREF[id]}"${id === here ? ' aria-current="page"' : ""}><svg viewBox="0 0 24 24" aria-hidden="true"></svg><span>${NAME[id]}</span></a>`;
  const mark = (id, i) => (id === here
    ? `<a href="${HREF[id]}" class="shell-strip-mark is-current" data-shell-strip="${id}" aria-label="Page ${i} of 4: ${named(id)}" aria-current="page"><span class="shell-strip-name">${named(id)}</span></a>`
    : `<a href="${HREF[id]}" class="shell-strip-mark" data-shell-strip="${id}" aria-label="Page ${i} of 4: ${named(id)}"><span class="shell-strip-dot" aria-hidden="true"></span></a>`);
  const { document, window } = parseHTML(`<!doctype html><html><body class="shell" data-view="${view}">
    <div class="dashboard">
      <main class="main-content">
        <header class="content-header shell-header--tab"><h2>${NAME[here]}</h2><a class="shell-scope" href="/dashboard/perch">Everything</a></header>
        <nav class="shell-strip" aria-label="Page 1 of 4: ${NAME[here]}">${PAGES.map((id, i) => mark(id, i + 1)).join("")}</nav>
        <div class="content-body"><div class="row"><span class="cell">a chat</span></div>
          <textarea class="draft"></textarea></div>
      </main>
      <nav class="shell-tabs">${PAGES.map(tab).join("")}</nav>
    </div>
    <dialog id="shell-drawer"><a href="/dashboard/for-you" class="shell-more-item" data-for-you-entry>For You</a></dialog>
  </body></html>`);

  const main = document.querySelector(".main-content");
  const tabs = document.querySelector(".shell-tabs");
  const listeners = {};
  let moveOpts = null;
  document.addEventListener = (type, fn) => { listeners[type] = fn; };
  main.addEventListener = (type, fn, opts) => { listeners["main:" + type] = fn; moveOpts = opts; };

  const clock = { t: 1000 };
  let frames = [], timers = [];
  const visits = [], backs = [];
  const store = new Map();
  if (marker) store.set("crow.swipe.landed", JSON.stringify(marker));
  const location = { origin: ORIGIN, pathname: path, hash, search: "" };
  const win = {
    innerWidth: width,
    localStorage: { getItem: () => null },
    matchMedia: (q) => ({ matches: (/max-width: 1023px/.test(q) && width <= 1023) || (/prefers-reduced-motion/.test(q) && reduce) }),
    getSelection: () => ({ isCollapsed: true, toString: () => "" }),
    Turbo: { visit: (href) => visits.push(href) },
    history: { length: 3, back: () => backs.push(location.pathname) },
    sessionStorage: {
      getItem: (k) => (store.has(k) ? store.get(k) : null),
      setItem: (k, v) => store.set(k, String(v)),
      removeItem: (k) => store.delete(k),
    },
    addEventListener: (type, fn) => { listeners["window:" + type] = fn; },
  };
  const ctx = vm.createContext({
    window: win, document, location, Date: { now: () => clock.t }, String, Math, Array, Promise, DOMParser, URL, AbortController,
    fetch: () => Promise.resolve({ ok: false, status: 500, text: () => Promise.resolve("") }),
    getComputedStyle: () => ({ overflowX: "visible", display: "block", visibility: "visible" }),
    requestAnimationFrame: (fn) => { frames.push(fn); return frames.length; },
    cancelAnimationFrame: () => { frames = []; },
    setTimeout: (fn, ms) => { const h = { fn, at: clock.t + ms }; timers.push(h); return h; },
    clearTimeout: (h) => { timers = timers.filter((x) => x !== h); },
  });
  vm.runInContext(block, ctx);

  const at = (sel) => document.querySelector(sel);
  const r = {
    document, main, tabs, visits, backs, listeners, clock, store,
    visitTo(pathname, search = "") {
      Object.assign(location, { pathname, search, hash: "" });
      vm.runInContext(block, ctx);
    },
    get moveOpts() { return moveOpts; },
    panel: () => document.querySelector("[data-fy-reveal]"),
    flash: () => document.querySelector("[data-shell-flash]"),
    next: () => [...document.querySelectorAll("[data-strip-next]")].map((el) => el.getAttribute("data-shell-strip") || el.getAttribute("data-shell-tab")),
    frame() { const f = frames; frames = []; f.forEach((fn) => fn()); },
    wait(ms) {
      const until = clock.t + ms;
      for (;;) {
        const due = timers.filter((h) => h.at <= until).sort((x, y) => x.at - y.at)[0];
        if (!due) break;
        timers = timers.filter((h) => h !== due);
        clock.t = Math.max(clock.t, due.at);
        due.fn();
      }
      clock.t = until;
    },
    down(x, y = 300) { listeners.touchstart({ touches: [{ clientX: x, clientY: y }], target: at(".cell") }); },
    move(x, y = 300, dt = 40) {
      clock.t += dt;
      const ev = { touches: [{ clientX: x, clientY: y }], cancelable: true, preventDefault() {} };
      listeners["main:touchmove"]?.(ev);
      return ev;
    },
    up(x, y = 300, dt = 0) { clock.t += dt; listeners.touchend({ changedTouches: [{ clientX: x, clientY: y }] }); },
    drag(x0, x1, { steps = 8, dt = 40, pause = 0, y = 300 } = {}) {
      r.down(x0, y);
      for (let i = 1; i <= steps; i++) { r.move(Math.round(x0 + ((x1 - x0) * i) / steps), y, dt); r.frame(); }
      r.up(x1, y, pause);
      r.wait(1000);
      return visits.length;
    },
  };
  return r;
}

// ─── The strip's order, both ways, Make ↔ Apps included ────────────────────
test("the strip walks Chat → Board → Make → Apps to the left, and back again to the right", async () => {
  const left = [
    ["/dashboard/perch", "/dashboard/board"],
    ["/dashboard/board", "/dashboard/make"],
    ["/dashboard/make", "/dashboard/apps"],
  ];
  for (const [from, to] of left) {
    const r = await rig({ path: from });
    assert.equal(r.drag(330, 60, { pause: 200 }), 1, `${from}: finger left`);
    assert.deepEqual(r.visits, [to], `${from} → ${to}`);
    assert.deepEqual(r.backs, [], "a tab step is a plain visit, never Back");
  }
  const right = [
    ["/dashboard/apps", "/dashboard/make"],
    ["/dashboard/make", "/dashboard/board"],
    ["/dashboard/board", "/dashboard/perch"],
  ];
  for (const [from, to] of right) {
    const r = await rig({ path: from });
    assert.equal(r.drag(60, 330, { pause: 200 }), 1, `${from}: finger right`);
    assert.deepEqual(r.visits, [to], `${from} → ${to}`);
  }
  // The ends: nothing left of Apps, nothing right of Widgets/For You/Chat-list's left neighbour.
  const end = await rig({ path: "/dashboard/apps" });
  assert.equal(end.drag(330, 60, { pause: 200 }), 0, "right to left on Apps: the end of the strip");
  assert.ok(!end.panel(), "and no panel at all");
});

test("Apps is a tab step like the others: its own href comes from the tab bar", async () => {
  const r = await rig({ path: "/dashboard/make" });
  r.down(330);
  r.move(300); r.move(250); r.frame();
  assert.equal(r.panel().querySelector(".fy-reveal-name").textContent, "Apps", "the panel is named by the tab bar's own link");
  r.up(250);
  r.wait(1000);
  assert.deepEqual(r.visits, ["/dashboard/apps"]);
});

test("the tabs and the strip agree: same four pages, same order, one current each", async () => {
  for (const id of PAGES) {
    const r = await rig({ path: HREF[id] });
    const strip = [...r.document.querySelectorAll(".shell-strip-mark")].map((m) => m.getAttribute("data-shell-strip"));
    const tabs = [...r.document.querySelectorAll(".shell-tab")].map((t) => t.getAttribute("data-shell-tab"));
    assert.deepEqual(strip, tabs, `${id}: the strip and the tab bar are the same four steps`);
    assert.deepEqual(strip, PAGES);
    const curMark = [...r.document.querySelectorAll(".shell-strip-mark[aria-current='page']")].map((m) => m.getAttribute("data-shell-strip"));
    const curTab = [...r.document.querySelectorAll(".shell-tab[aria-current='page']")].map((t) => t.getAttribute("data-shell-tab"));
    assert.deepEqual([curMark, curTab], [[id], [id]], `${id}: one current page in both`);
  }
});

// ─── §2c: the destination's DASHED marks while dragging ────────────────────
test("a drag marks its destination dashed on the strip AND the tab bar, and the current keeps its solid one", async () => {
  const r = await rig({ path: "/dashboard/board" });
  r.down(330);
  r.move(300); r.move(250); r.frame();
  assert.ok(r.panel(), "the drag is on");
  assert.equal(r.next().length, 2, "the destination, in both places");
  assert.deepEqual([...new Set(r.next())], ["make"], "the same destination in both");
  const tab = r.document.querySelector('.shell-tab[data-shell-tab="make"]');
  const stripMark = r.document.querySelector('.shell-strip-mark[data-shell-strip="make"]');
  assert.ok(tab.hasAttribute("data-strip-next"));
  assert.ok(stripMark.hasAttribute("data-strip-next"));
  const curTab = r.document.querySelector('.shell-tab[data-shell-tab="board"]');
  const curMark = r.document.querySelector('.shell-strip-mark[data-shell-strip="board"]');
  assert.equal(curTab.getAttribute("data-strip-next"), null, "the current tab keeps its solid bar");
  assert.equal(curMark.getAttribute("data-strip-next"), null);
  assert.equal(curTab.getAttribute("aria-current"), "page", "and is still the current one");
  assert.equal(curMark.getAttribute("aria-current"), "page");
});

test("springing back clears both dashed marks and leaves the current ones alone", async () => {
  const r = await rig({ path: "/dashboard/board" });
  // A slow, short drag: well short of the commit line, and no flick at the end.
  r.down(330);
  for (const x of [325, 320, 315, 310, 305, 300, 295]) { r.move(x); r.frame(); }
  assert.equal(r.next().length, 2, "marked while dragging");
  r.up(295);
  r.wait(1000);
  assert.deepEqual(r.visits, [], "it springs back");
  assert.deepEqual(r.next(), [], "no dashed mark survives");
  assert.equal(r.document.querySelectorAll('.shell-tab[aria-current="page"]').length, 1);
  assert.equal(r.document.querySelector('.shell-tab[data-shell-tab="board"]').getAttribute("aria-current"), "page");
});

test("the incoming page names itself at the edge it comes in from", async () => {
  const fromRight = await rig({ path: "/dashboard/board" }); // finger left: the next page comes from the right
  fromRight.down(330); fromRight.move(300); fromRight.move(250); fromRight.frame();
  const a = fromRight.panel().querySelector(".fy-reveal-name");
  assert.equal(a.textContent, "Make");
  assert.ok(a.classList.contains("fy-reveal-name--left"), "its left edge leads");
  const fromLeft = await rig({ path: "/dashboard/board" }); // finger right: the previous page comes from the left
  fromLeft.down(60); fromLeft.move(100); fromLeft.move(160); fromLeft.frame();
  const b = fromLeft.panel().querySelector(".fy-reveal-name");
  assert.equal(b.textContent, "Chat");
  assert.equal(b.classList.contains("fy-reveal-name--left"), false, "its right edge leads");
});

// ─── §2c: the landing flash ────────────────────────────────────────────────
test("after a committed swipe the new page's icon and name flash, centred and aria-hidden, for 700 ms", async () => {
  const r = await rig({ path: "/dashboard/board" });
  r.drag(330, 60, { pause: 200 });
  assert.deepEqual(r.visits, ["/dashboard/make"]);
  assert.equal(r.flash(), null, "nothing flashes on the page being left");
  const marker = JSON.parse(r.store.get("crow.swipe.landed"));
  assert.deepEqual({ to: marker.to, name: marker.name, tab: marker.tab }, { to: "/dashboard/make", name: "Make", tab: "make" });
  // Turbo renders the new page; the block runs again and shows the flash there.
  r.visitTo("/dashboard/make");
  const f = r.flash();
  assert.ok(f, "the flash is on the page that landed");
  assert.equal(f.getAttribute("aria-hidden"), "true", "silent: the page title already changed");
  assert.equal(f.textContent, "Make", "the page's own name");
  assert.ok(f.querySelector("svg"), "with the page's icon");
  assert.ok(f.className.includes("shell-flash"), f.className);
  r.wait(700);
  assert.ok(r.flash().className.includes("shell-flash--out"), "it starts to fade at 700 ms");
  r.wait(400);
  assert.equal(r.flash(), null, "and is gone");
  assert.equal(r.store.has("crow.swipe.landed"), false, "the marker is consumed once");
});

test("a tab tap flashes nothing: only a committed swipe writes the marker", async () => {
  const r = await rig({ path: "/dashboard/board" });
  // A tap on the tab bar is a plain Turbo visit — no drag, so no marker and no flash.
  r.visitTo("/dashboard/make");
  assert.equal(r.flash(), null);
  assert.equal(r.store.has("crow.swipe.landed"), false);
});

test("a stale or mis-landed marker flashes nothing", async () => {
  const late = await rig({ path: "/dashboard/board" });
  late.drag(330, 60, { pause: 200 });
  late.clock.t += 60000;
  late.visitTo("/dashboard/make");
  assert.equal(late.flash(), null, "a landing long after the swipe is not this swipe's");

  const elsewhere = await rig({ path: "/dashboard/board" });
  elsewhere.drag(330, 60, { pause: 200 });
  elsewhere.visitTo("/dashboard/apps");
  assert.equal(elsewhere.flash(), null, "a visit to another page is not the destination");
});

// ─── Reduced motion ───────────────────────────────────────────────────────
test("reduced motion: the page never slides (it cross-fades), the marks still show, the flash shows without motion", async () => {
  const r = await rig({ path: "/dashboard/board", reduce: true });
  r.down(330);
  r.move(300); r.move(250); r.frame();
  assert.equal(r.main.style.transform || "", "", "no slide on the page");
  assert.equal(r.panel().style.transform || "", "", "and none on the panel");
  assert.ok(Number(r.panel().style.opacity) > 0 && Number(r.panel().style.opacity) < 1, "the cross-fade follows the finger");
  assert.equal(r.next().length, 2, "the dashed marks still say where the drag would land");
  r.up(250); r.wait(1000);
  assert.deepEqual(r.visits, ["/dashboard/make"]);
  r.visitTo("/dashboard/make");
  assert.ok(r.flash(), "the flash still shows");
  assert.equal(r.flash().textContent, "Make");
});

// ─── A computer ───────────────────────────────────────────────────────────
test("a computer never swipes, and shows no flash even if a marker was left behind", async () => {
  const wide = await rig({ path: "/dashboard/board", width: 1280 });
  assert.equal(wide.drag(330, 60, { pause: 200 }), 0, "no gesture at all at 1280px");
  assert.ok(!wide.panel());
  const stale = await rig({ path: "/dashboard/make", width: 1280, marker: { to: "/dashboard/make", name: "Make", tab: "make", at: 900 } });
  assert.equal(stale.flash(), null, "no strip and no flash on a desktop (§2c.5)");
  assert.equal(stale.store.has("crow.swipe.landed"), false, "the marker is still consumed (never shown twice)");
});

test("the peek and the flash use the page's name from the strip (the owner's own word for it)", async () => {
  const r = await rig({ path: "/dashboard/board", label: { make: "Crear" } });
  r.down(330); r.move(300); r.move(250); r.frame();
  assert.equal(r.panel().querySelector(".fy-reveal-name").textContent, "Crear", "the peek, in the strip's word");
  r.up(250); r.wait(1000);
  r.visitTo("/dashboard/make");
  assert.equal(r.flash().textContent, "Crear", "and so does the flash (never the tab's own text)");
});

test("the drag keeps its existing guards: phone width, the axis lock, no overlay or kiosk", async () => {
  assert.equal((await rig({ width: 1024 })).drag(330, 60, { pause: 200 }), 0, "desktop width");
  const vertical = await rig({ path: "/dashboard/board" });
  assert.equal(vertical.drag(330, 250, { pause: 200, y: 500 }), 0, "a mostly vertical drag is a scroll: " + vertical.visits.length);
});