import { test } from "node:test";
import assert from "node:assert/strict";
import { shellDrawer, shellTabsNav, projectColor } from "../servers/gateway/dashboard/shell/chrome.js";

const projects = [
  { id: 1, slug: "alpha", name: "Alpha" },
  { id: 2, slug: "beta", name: "Beta" },
  { id: 3, slug: "gamma", name: "Gamma" },
];
const fakePanels = new Set(["messages", "bot-builder", "schedule", "memory", "media", "board", "contacts", "blog"]);
const getPanel = (id) => (fakePanels.has(id) ? { name: id } : null);
const navGroups = [{ id: "workspace", name: "Workspace", collapsed: false, panels: [
  { id: "messages", name: "Messages", route: "/dashboard/messages", navOrder: 1 },
  { id: "memory", name: "Memory", route: "/dashboard/memory", navOrder: 2 },
  { id: "contacts", name: "Contacts", route: "/dashboard/contacts", navOrder: 3 },
  { id: "blog", name: "Blog", route: "/dashboard/blog", navOrder: 4 },
]}];
const base = { scope: { all: true }, projects, lang: "en", getPanel, navGroups };

test("projects render as links to their home with a dot", () => {
  const html = shellDrawer({ ...base, homeSlug: "beta" });
  assert.match(html, /<a href="\/dashboard\/project\/alpha" class="shell-project">/);
  assert.match(html, /<a href="\/dashboard\/project\/beta" class="shell-project is-current" aria-current="page">/);
  assert.match(html, /shell-project-dot" style="background:var\(--shell-project-c[1-6]\)"/);
  assert.match(html, /href="\/dashboard\/projects\?new=1"/);
  assert.match(html, /href="\/dashboard\/projects\?status=archived"/);
});

test("the count label shows, ? for unknown, none for zero", () => {
  const counts = new Map([[1, 3], [2, null], [3, 0]]);
  const html = shellDrawer({ ...base, counts });
  const row = (slug) => html.match(new RegExp(`href="/dashboard/project/${slug}".*?</a>`, "s"))[0];
  assert.match(row("alpha"), /3 need you/);
  assert.match(row("beta"), /<span aria-hidden="true">\?<\/span><span class="shell-sr">Can(?:&#39;|')t count here<\/span>/);
  assert.match(shellDrawer({ ...base, counts, lang: "es" }).match(/href="\/dashboard\/project\/beta".*?<\/a>/s)[0], /shell-sr">No se puede contar aquí</);
  assert.doesNotMatch(row("gamma"), /need you|shell-project-sub/);
});

test("one project needs you (singular), in both languages", () => {
  const counts = new Map([[1, 1], [2, 2]]);
  const en = shellDrawer({ ...base, counts });
  assert.match(en, /1 needs you/);
  assert.match(en, /2 need you/);
  const es = shellDrawer({ ...base, counts, lang: "es" });
  assert.match(es, /1 te necesita</);
  assert.match(es, /2 te necesitan</);
});

test("the shell chrome does not import the Board's data layer", async () => {
  const { readFileSync } = await import("node:fs");
  const src = readFileSync(new URL("../servers/gateway/dashboard/shell/chrome.js", import.meta.url), "utf8");
  assert.doesNotMatch(src, /needs-you\.js/);
  assert.match(src, /needs-you-label\.js/);
});

test("Everything and Unassigned stay scope buttons", () => {
  const html = shellDrawer(base);
  assert.match(html, /<button type="submit" class="shell-project is-current" name="scope" value="all"/);
  assert.match(html, /Across every project/);
  assert.match(html, /name="scope" value="unassigned"/);
});

test("the drawer is the project list only: no Apps grid, no More of Crow (build #102)", () => {
  const html = shellDrawer(base);
  assert.doesNotMatch(html, /shell-apps/, "the Apps grid moved to /dashboard/apps");
  assert.doesNotMatch(html, /shell-more/, "More of Crow moved to /dashboard/apps");
  assert.doesNotMatch(html, /More of Crow/);
  assert.match(html, /<h3 class="shell-heading" id="shell-drawer-title">Projects<\/h3>/);
});

test("More of Crow is an open list on the Apps page, with the For You entry still marked", async () => {
  const { appsPageHtml } = await import("../servers/gateway/dashboard/shell/chrome.js");
  const html = appsPageHtml({ apps: null, lang: "en", getPanel, navGroups });
  assert.doesNotMatch(html, /<details/, "open, never a collapsed row");
  const m = html.match(/<section class="shell-more-section"[^>]*>(.*?)<\/section>/s);
  assert.ok(m, "a More of Crow section");
  assert.match(m[1], /More of Crow/);
  assert.match(m[1], /class="shell-more"/);
  assert.match(m[1], /href="\/dashboard\/messages"/);
});

test("project scope points Chat at the home and Board/Make carry ?project=", () => {
  const scope = { projectId: 2, slug: "beta" };
  const html = shellTabsNav({ ...base, scope, tab: "chat", counts: new Map([[2, 4]]),
    getPanel: (id) => ({ name: id }) });
  assert.match(html, /href="\/dashboard\/project\/beta" class="shell-tab"/);
  assert.match(html, /href="\/dashboard\/board\?project=beta"/);
  assert.match(html, /href="\/dashboard\/make\?project=beta"/);
  assert.match(html, /Board · 4/);
  const all = shellTabsNav({ ...base, tab: "chat", getPanel: (id) => ({ name: id }) });
  assert.match(all, /href="\/dashboard\/perch"/);
  assert.doesNotMatch(all, /Board ·/);
});

test("project names are escaped", () => {
  const html = shellDrawer({ ...base, projects: [{ id: 9, slug: "x", name: '<img src=x onerror=1>"' }] });
  assert.doesNotMatch(html, /<img src=x/);
  assert.match(html, /&lt;img src=x onerror=1&gt;/);
});

test("projectColor is stable and within the six", () => {
  assert.equal(projectColor("alpha"), projectColor("alpha"));
  const seen = new Set();
  for (let i = 0; i < 200; i++) {
    const c = projectColor(`p${i}`);
    assert.match(c, /^var\(--shell-project-c[1-6]\)$/);
    seen.add(c);
  }
  assert.equal(seen.size, 6);
});

test("duplicate names get their slug as a second line; unique names don't", () => {
  const dup = [
    { id: 1, slug: "alpha", name: "Plans" },
    { id: 2, slug: "alpha-2", name: " plans " },
    { id: 3, slug: "gamma", name: "Gamma" },
  ];
  for (const html of [shellDrawer({ ...base, projects: dup }), shellTabsNav({ ...base, projects: dup, tab: "chat" })]) {
    const row = (slug) => html.match(new RegExp(`href="/dashboard/project/${slug}".*?</a>`, "s"))[0];
    assert.match(row("alpha"), /shell-project-slug">alpha</);
    assert.match(row("alpha-2"), /shell-project-slug">alpha-2</);
    assert.doesNotMatch(row("gamma"), /shell-project-slug/);
  }
});
