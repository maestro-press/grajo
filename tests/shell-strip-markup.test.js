/**
 * Build #102, the swipe strip's SEEN parts: the position strip's markup and accessible name, the
 * four tabs and their order, the current tab's shape (never colour alone), the Apps page's sections,
 * the project drop-down's "projects only" rule with the current row's tick + word, and the four
 * approved strings verbatim (spec §4: shell.tabApps, shell.current, shell.chatProject,
 * shell.stripPosition).
 *
 * The gesture half (dashed destination marks, the landing flash, reduced motion, desktop) is
 * tests/shell-swipe-nav.test.js.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { renderLayout } from "../servers/gateway/dashboard/shared/layout.js";
import {
  shellStrip, shellDrawer, shellTabsNav, tabTargets, appsPageHtml, STRIP_ORDER,
} from "../servers/gateway/dashboard/shell/chrome.js";
import { shellCss } from "../servers/gateway/dashboard/shell/css.js";
import { translations, fill } from "../servers/gateway/dashboard/shared/i18n.js";

const PROJECTS = [
  { id: 3, slug: "garden", name: "Garden" },
  { id: 7, slug: "kitchen", name: "Kitchen" },
];
const ALL = new Set(["widgets", "for-you", "chat", "board", "make", "apps", "messages", "memory", "nest", "schedule"]);
const getPanel = (id) => (ALL.has(id) ? { id, name: id, route: `/dashboard/${id}` } : null);

/** The owner's strip: For You and Widgets are owner-only pages (both 404 for anyone else). */
const ownerStrip = (over = {}) => {
  const prev = process.env.CROW_FOR_YOU;
  process.env.CROW_FOR_YOU = "1";
  try {
    return shellStrip({
      strip: "chat", scope: { all: true }, projects: PROJECTS, lang: "en", forYouOwner: true, getPanel, ...over,
    });
  } finally {
    if (prev === undefined) delete process.env.CROW_FOR_YOU; else process.env.CROW_FOR_YOU = prev;
  }
};

function marks(html) {
  return [...html.matchAll(/<a\b[^>]*class="shell-strip-mark[^"]*"[^>]*>[\s\S]*?<\/a>/g)].map((m) => m[0]);
}

// ─── The four approved strings, byte-verbatim (spec §4) ────────────────────
test("the four shell.* strings are exactly the approved EN and ES text", () => {
  const want = {
    "shell.tabApps": { en: "Apps", es: "Apps" },
    "shell.current": { en: "Current", es: "Actual" },
    "shell.chatProject": { en: "Project: {name}", es: "Proyecto: {name}" },
    "shell.stripPosition": { en: "Page {i} of {n}: {name}", es: "Página {i} de {n}: {name}" },
  };
  for (const [key, v] of Object.entries(want)) {
    assert.ok(translations[key], `${key} exists`);
    assert.deepEqual({ en: translations[key].en, es: translations[key].es }, v, key);
  }
  assert.equal(fill(translations["shell.stripPosition"].en, { i: 3, n: 6, name: "Chat" }), "Page 3 of 6: Chat");
  assert.equal(fill(translations["shell.stripPosition"].es, { i: 3, n: 6, name: "Chat" }), "Página 3 de 6: Chat");
});

// ─── The strip's pages, in order ───────────────────────────────────────────
test("the strip's order is Widgets, For You, Chat, Board, Make, Apps — and the tabs are the middle four", () => {
  assert.deepEqual([...STRIP_ORDER], ["widgets", "for-you", "chat", "board", "make", "apps"]);
  const html = ownerStrip();
  assert.deepEqual([...html.matchAll(/data-shell-strip="([^"]+)"/g)].map((m) => m[1]), [...STRIP_ORDER]);
  // The tab bar's own links, in the same order, are the last four of those pages.
  const tabs = tabTargets(getPanel, null).map((tt) => tt.id);
  assert.deepEqual(tabs, ["chat", "board", "make", "apps"]);
  assert.deepEqual([...STRIP_ORDER].slice(2), tabs, "tabs and strip agree");
});

test("a viewer who is not the owner gets the four tab pages only (For You and Widgets 404 for them)", () => {
  const html = shellStrip({ strip: "board", scope: { all: true }, projects: PROJECTS, lang: "en", getPanel, forYouOwner: false });
  assert.deepEqual([...html.matchAll(/data-shell-strip="([^"]+)"/g)].map((m) => m[1]), ["chat", "board", "make", "apps"]);
  const off = shellStrip({ strip: "board", scope: { all: true }, projects: PROJECTS, lang: "en", getPanel, forYouOwner: true });
  assert.deepEqual([...off.matchAll(/data-shell-strip="([^"]+)"/g)].map((m) => m[1]), ["chat", "board", "make", "apps"], "flag off: the same four");
});

test("every mark links to its own page, and a project scope travels in the tab hrefs", () => {
  const html = ownerStrip({ strip: "make", scope: { projectId: 7, slug: "kitchen" } });
  const hrefs = marks(html).map((m) => (m.match(/href="([^"]*)"/) || [])[1]);
  assert.deepEqual(hrefs, [
    "/dashboard/widgets", "/dashboard/for-you", "/dashboard/project/kitchen",
    "/dashboard/board?project=kitchen", "/dashboard/make?project=kitchen", "/dashboard/apps?project=kitchen",
  ]);
});

// ─── Shape, word, place: the current mark is a pill with its NAME ──────────
test("the current page is a filled pill carrying its name and aria-current; the rest are hollow squares", () => {
  for (const [id, name, i] of [["chat", "Chat", 3], ["apps", "Apps", 6], ["for-you", "For You", 2]]) {
    const html = ownerStrip({ strip: id });
    const current = marks(html).filter((m) => m.includes('aria-current="page"'));
    assert.equal(current.length, 1, `${id}: exactly one current mark`);
    assert.ok(current[0].includes('class="shell-strip-mark is-current"'));
    assert.ok(current[0].includes(`data-shell-strip="${id}"`));
    assert.match(current[0], new RegExp(`<span class="shell-strip-name">${name}</span>`), `${id}: the word, not colour`);
    assert.ok(current[0].includes(`aria-label="Page ${i} of 6: ${name}"`));
    for (const m of marks(html).filter((x) => !x.includes("is-current"))) {
      assert.ok(m.includes('<span class="shell-strip-dot" aria-hidden="true"></span>'), "a hollow square, no word");
    }
  }
});

test("the strip is a nav whose aria-label is shell.stripPosition for the current page (en and es)", () => {
  assert.match(ownerStrip({ strip: "make" }), /<nav class="shell-strip" aria-label="Page 5 of 6: Make">/);
  assert.match(ownerStrip({ strip: "make", lang: "es" }), /<nav class="shell-strip" aria-label="Página 5 de 6: Crear">/);
  assert.match(ownerStrip({ strip: "board" }), /aria-label="Page 4 of 6: Board"/);
  assert.match(ownerStrip({ strip: "board", lang: "es" }), /aria-label="Página 4 de 6: Tablero"/);
  for (const m of marks(ownerStrip({ strip: "chat" }))) assert.match(m, /aria-label="Page \d of 6: [^"]+"/);
  // The two pages without a tab keep their OWN existing names (Widgets, For You), translated.
  assert.match(ownerStrip({ strip: "widgets", lang: "en" }), /aria-label="Page 1 of 6: Widgets"/);
  assert.match(ownerStrip({ strip: "widgets", lang: "es" }), /aria-label="Página 1 de 6: Tus widgets"/);
  assert.match(ownerStrip({ strip: "for-you", lang: "es" }), /aria-label="Página 2 de 6: Para ti"/);
});

test("a page off the strip, or one this viewer's strip does not hold, draws no strip at all", () => {
  assert.equal(ownerStrip({ strip: null }), "");
  assert.equal(ownerStrip({ strip: "settings" }), "");
  assert.equal(shellStrip({ strip: "for-you", scope: { all: true }, projects: PROJECTS, lang: "en", forYouOwner: false, getPanel }), "",
    "a non-owner on the owner-only For You page: no strip rather than a strip with no current mark");
});

// ─── The layout puts it under the header, on strip pages only ──────────────
function shellPage(over = {}) {
  return renderLayout({
    title: "Board",
    content: "<p>body</p>",
    activePanel: "board",
    panels: [],
    lang: "en",
    variant: "shell",
    shell: { scope: { all: true }, projects: PROJECTS, tab: "board", getPanel },
    ...over,
  });
}

test("the shell renders the strip under the header and above the content on a strip page", () => {
  const html = shellPage({ shell: { scope: { all: true }, projects: PROJECTS, tab: "board", strip: "board", getPanel } });
  const header = html.indexOf("</header>");
  const strip = html.indexOf('<nav class="shell-strip"');
  const body = html.indexOf('<div class="content-body">');
  assert.ok(header > 0 && strip > header && strip < body, `under the header, above the content (header=${header} strip=${strip} body=${body})`);
  assert.match(html, /aria-label="Page 2 of 4: Board"/, "the non-owner strip: four pages");
});

test("a page that is not on the strip draws no strip", () => {
  const html = shellPage({ shell: { scope: { all: true }, projects: PROJECTS, tab: null, getPanel } });
  assert.ok(!html.includes('class="shell-strip"'));
});

test("the tab bar carries four tabs, Apps last, and the current one is marked", () => {
  const html = shellPage({ shell: { scope: { all: true }, projects: PROJECTS, tab: "apps", strip: "apps", getPanel } });
  const nav = html.match(/<nav class="shell-tabs"[\s\S]*?<\/nav>/)[0];
  const tabs = [...nav.matchAll(/<a\b[^>]*class="shell-tab"[^>]*>[\s\S]*?<\/a>/g)].map((m) => m[0]);
  assert.equal(tabs.length, 4);
  assert.deepEqual(tabs.map((t) => (t.match(/data-shell-tab="([^"]+)"/) || [])[1]), ["chat", "board", "make", "apps"]);
  const current = tabs.filter((t) => t.includes('aria-current="page"'));
  assert.equal(current.length, 1);
  assert.ok(current[0].includes('href="/dashboard/apps"'), current[0]);
  assert.match(tabs[3], /<svg[^>]*viewBox="0 0 24 24"/, "the Apps tab has its inline stroke icon");
});

// ─── Shape, not colour: the CSS behind those states ────────────────────────
test("the current tab is bold, has a 3px bar above it, and is never colour alone", () => {
  const css = shellCss();
  assert.match(css, /body\.shell \.shell-tab \{[^}]*border-top: 3px solid transparent/, "every tab reserves the bar");
  const rule = css.match(/body\.shell \.shell-tab\[aria-current="page"\] \{([^}]*)\}/)[1];
  assert.match(rule, /border-top-color: var\(--crow-text-primary\)/, "the bar");
  assert.match(rule, /font-weight: 700/, "the bold label");
  assert.match(rule, /color: var\(--crow-text-primary\)/);
  // The desktop rail puts the same bar on the leading edge instead.
  const desk = css.slice(css.indexOf("@media (min-width: 1024px)"));
  assert.match(desk, /body\.shell \.shell-tab\[aria-current="page"\] \{[^}]*box-shadow: inset 3px 0 0 var\(--crow-text-primary\)[^}]*font-weight: 700/);
});

test("the destination's dashed marks and the current solid ones exist for BOTH the strip and the tab bar", () => {
  const css = shellCss();
  assert.match(css, /body\.shell \.shell-tab\[data-strip-next\] \{[^}]*border-top-style: dashed/);
  assert.match(css, /body\.shell \.shell-strip-mark\[data-strip-next\] \.shell-strip-dot \{[^}]*border-style: dashed/);
  assert.match(css, /body\.shell \.shell-strip-mark\.is-current \{[^}]*background: var\(--crow-text-primary\)/, "the current mark stays filled");
});

test("the strip's marks have a 44px hit area, and a computer shows no strip and no flash", () => {
  const css = shellCss();
  const mark = css.match(/body\.shell \.shell-strip-mark \{([^}]*)\}/)[1];
  assert.match(mark, /min-width: 44px/);
  assert.match(mark, /min-height: 44px/);
  const desk = css.slice(css.indexOf("@media (min-width: 1024px)"));
  assert.match(desk, /body\.shell \.shell-strip \{ display: none; \}/);
  assert.match(desk, /body\.shell \.shell-flash \{ display: none; \}/);
});

test("the landing flash is centred, carries an icon and a name, and is faded without motion under reduced motion", () => {
  const css = shellCss();
  assert.match(css, /body\.shell \.shell-flash \{[^}]*position: fixed;[^}]*left: 50%;[^}]*top: 42%/);
  assert.match(css, /body\.shell \.shell-flash svg \{[^}]*width: 22px/);
  assert.match(css, /@media \(prefers-reduced-motion: reduce\) \{\s*body\.shell \.shell-flash--in \{ animation: none; \}\s*body\.shell \.shell-flash--out \{ transition: none; \}/);
});

test("the Apps chips say which scope is showing in shape and weight too, not colour alone", () => {
  const css = shellCss();
  const pressed = css.match(/body\.shell \.shell-apps-chip\[aria-pressed="true"\] \{([^}]*)\}/)[1];
  assert.match(pressed, /border-width: 2px/, "a thicker edge");
  assert.match(pressed, /font-weight: 600/, "a bolder word");
  // And the markup carries the state for assistive tech as well as for the eye.
  assert.match(appsPageHtml({ apps: { scope: "project", projectSlug: "k", apps: [], tiles: [] }, lang: "en", getPanel }),
    /data-apps-view="project" aria-pressed="true"/);
});

test("the pulled-in page names itself at its incoming edge", () => {
  const css = shellCss();
  const rule = css.match(/body\.shell \.fy-reveal-name \{([^}]*)\}/)[1];
  assert.match(rule, /position: absolute/);
  assert.match(rule, /right: 0/);
  assert.match(rule, /font-size: 1\.4rem/);
  assert.match(css, /body\.shell \.fy-reveal-name--left \{ right: auto; left: 0;/);
});

// ─── The project drop-down: projects only, the current one ticked and named ─
test("the drawer lists projects only: no Apps grid and no More of Crow", () => {
  const html = shellDrawer({ scope: { projectId: 7 }, projects: PROJECTS, lang: "en" });
  assert.doesNotMatch(html, /shell-apps/);
  assert.doesNotMatch(html, /shell-more/);
  assert.doesNotMatch(html, /More of Crow/);
  assert.match(html, /<h3 class="shell-heading" id="shell-drawer-title">Projects<\/h3>/);
  assert.match(html, /href="\/dashboard\/project\/garden"/);
  assert.match(html, /href="\/dashboard\/project\/kitchen"/);
});

test("the current project shows a tick AND the word Current (en) / Actual (es)", () => {
  const en = shellDrawer({ scope: { projectId: 7 }, projects: PROJECTS, lang: "en" });
  const row = en.match(/href="\/dashboard\/project\/kitchen".*?<\/a>/s)[0];
  assert.match(row, /class="shell-project-sub shell-project-current"/);
  assert.match(row, /class="shell-project-tick" aria-hidden="true"><svg /, "a tick, drawn");
  assert.match(row, />Current</, "and the word");
  assert.match(row, /aria-current="true"/);
  const other = en.match(/href="\/dashboard\/project\/garden".*?<\/a>/s)[0];
  assert.doesNotMatch(other, /shell-project-current/, "only the current one");
  const es = shellDrawer({ scope: { projectId: 7 }, projects: PROJECTS, lang: "es" });
  assert.match(es.match(/href="\/dashboard\/project\/kitchen".*?<\/a>/s)[0], />Actual</);
});

test("the desktop rail is projects only too, and marks the current one the same way", () => {
  const html = shellTabsNav({ tab: "chat", scope: { projectId: 7 }, projects: PROJECTS, lang: "en", getPanel });
  assert.doesNotMatch(html, /shell-more/);
  assert.doesNotMatch(html, /shell-apps/);
  assert.match(html, /href="\/dashboard\/project\/kitchen" class="shell-project is-current"[^>]*>[\s\S]*?shell-project-current[\s\S]*?>Current</);
});

test("the Apps page body is the grid and then More of Crow, shown open", () => {
  const apps = { scope: "project", projectSlug: "kitchen", apps: [{ id: "studio", label: "Studio", kind: "page", href: "/dashboard/studio", icon: "<svg></svg>" }], tiles: [] };
  const navGroups = [{ id: "home", name: "Home", collapsed: false, panels: [{ id: "nest", name: "Nest", route: "/dashboard/nest" }, { id: "messages", name: "Messages", route: "/dashboard/messages" }] }];
  const html = appsPageHtml({ apps, lang: "en", getPanel, forYouOwner: false, navGroups });
  assert.match(html, /<section class="shell-apps"[^>]*>[\s\S]*data-apps-view="project" aria-pressed="true">This project</);
  assert.match(html, /data-app-id="studio"/);
  const more = html.indexOf('id="shell-more-title"');
  const grid = html.indexOf('id="shell-apps-title"');
  assert.ok(grid > 0 && more > grid, "More of Crow comes after the grid");
  assert.doesNotMatch(html, /<details/, "shown open, not collapsed");
  assert.match(html, /<div class="shell-more">/);
});