/**
 * Build #102, the Apps page (/dashboard/apps): the fourth tab and the strip's last step. It carries
 * the app grid (This project / All apps) that used to be in the project drop-down, then "More of
 * Crow" shown open under it — and `?project=` scopes it exactly like Board and Make.
 */
import { test, before } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { appsPageHtml, tabTargets, shellDrawer } from "../servers/gateway/dashboard/shell/chrome.js";
import { TAB_OF, STRIP_OF } from "../servers/gateway/dashboard/shell/request.js";
import appsPanel from "../servers/gateway/dashboard/panels/apps.js";

const SOURCE = new URL("../servers/gateway/", import.meta.url);

const PROJECT_APPS = {
  scope: "project",
  projectSlug: "kitchen",
  apps: [
    { id: "studio", label: "Studio", kind: "page", href: "/dashboard/studio", icon: "<svg class=\"i\"></svg>" },
    { id: "browser", label: "Browser", kind: "desktop", href: "/dashboard/extensions", icon: "<svg class=\"i\"></svg>", directPort: 6080, path: "/vnc.html" },
  ],
  tiles: [{ id: "add-service", label: "Add a service", href: "/dashboard/project/kitchen/services", icon: "<svg class=\"i\"></svg>" }],
};
const ALL_APPS = {
  scope: "all",
  projectSlug: null,
  apps: [
    { id: "studio", label: "Studio", kind: "page", href: "/dashboard/studio", icon: "<svg class=\"i\"></svg>" },
    { id: "ntfy", label: "Notifications", kind: "page", href: "/dashboard/extensions", icon: "<svg class=\"i\"></svg>", directPort: 2586, path: "/" },
  ],
  tiles: [],
};
const ALL_PANELS = new Set(["studio", "ntfy", "board", "make", "messages", "memory", "settings", "nest"]);
const getPanel = (id) => (ALL_PANELS.has(id) ? { id, name: id, route: `/dashboard/${id}` } : null);
const navGroups = [{ id: "home", name: "Home", collapsed: false, panels: [
  { id: "nest", name: "Nest", route: "/dashboard/nest" },
  { id: "messages", name: "Messages", route: "/dashboard/messages" },
  { id: "memory", name: "Memory", route: "/dashboard/memory" },
] }];

let page;
before(async () => {
  // The panel's More list reads the real registry (no getPanel seam on the handler), so the test
  // registers the handful of stub panels its nav groups name.
  const { registerPanel } = await import("../servers/gateway/dashboard/panel-registry.js");
  for (const id of ["nest", "messages", "memory"]) registerPanel({ id, name: id, route: `/dashboard/${id}`, handler() {} });
  page = (over = {}) => appsPageHtml({
    apps: PROJECT_APPS, lang: "en", getPanel, forYouOwner: false, navGroups, ...over,
  });
});

test("the panel is registered as a hidden tab page on its own route", () => {
  assert.equal(appsPanel.id, "apps");
  assert.equal(appsPanel.route, "/dashboard/apps");
  assert.equal(appsPanel.hidden, true, "not in the classic sidebar");
  assert.equal(TAB_OF.apps, "apps", "it lights the Apps tab");
  assert.equal(STRIP_OF.apps, "apps", "and is the strip's last page");
  // dashboard/index.js registers it beside the other built-in panels.
  const src = readFileSync(new URL("dashboard/index.js", SOURCE), "utf8");
  assert.match(src, /^import appsPanel from "\.\/panels\/apps\.js";$/m);
  assert.match(src, /registerPanel\(appsPanel\)/);
});

test("the Apps tab's own href carries ?project= like Board and Make", () => {
  const tabs = tabTargets(getPanel, "kitchen");
  assert.deepEqual(tabs.map((t) => t.id), ["chat", "board", "make", "apps"]);
  const apps = tabs.find((t) => t.id === "apps");
  assert.equal(apps.href, "/dashboard/apps?project=kitchen");
  assert.equal(apps.key, "shell.tabApps");
  assert.equal(tabTargets(getPanel, null).find((t) => t.id === "apps").href, "/dashboard/apps");
});

test("a project scope: This project is the pressed chip, its apps and the add tile render", () => {
  const html = page();
  assert.match(html, /data-apps-view="project" aria-pressed="true">This project</);
  assert.match(html, /data-apps-view="all" aria-pressed="false">All apps</);
  const grid = html.match(/data-apps-grid="project"[^>]*>(.*?)<\/div>/s)[1];
  assert.deepEqual([...grid.matchAll(/data-(?:app-id|launcher-tile)="([^"]+)"/g)].map((m) => m[1]), ["studio", "browser", "add-service"]);
  assert.match(html, /data-apps-grid="all" hidden><\/div>/, "All is fetched on the switch, as before");
});

test("the Everything scope: only the All apps chip, and the whole catalog", () => {
  const html = page({ apps: ALL_APPS });
  assert.doesNotMatch(html, /data-apps-view="project"/);
  assert.match(html, /data-apps-view="all" aria-pressed="true">All apps</);
  const grid = html.match(/data-apps-grid="all"[^>]*>(.*?)<\/div>/s)[1];
  assert.deepEqual([...grid.matchAll(/data-app-id="([^"]+)"/g)].map((m) => m[1]), ["studio", "ntfy"]);
  assert.match(grid, /data-direct-port="2586"/, "a direct app keeps its port for the client");
});

test("More of Crow is under the grid, open, and still carries the For You entry when it may", () => {
  const html = page();
  const grid = html.indexOf('id="shell-apps-title"');
  const more = html.indexOf('id="shell-more-title"');
  assert.ok(grid > 0 && more > grid, "the grid first, then More of Crow");
  assert.doesNotMatch(html, /<details/);
  assert.deepEqual([...html.matchAll(/class="shell-more-item"[^>]*>([^<]*)</g)].map((m) => m[1]),
    ["Crow's Nest", "Messages", "Memory"], "the owner's nav groups, in order");
  assert.doesNotMatch(html, /data-for-you-entry/, "flags off (or not the owner): no For You entry");
});

test("with CROW_FOR_YOU on and the owner's session, More leads with For You and keeps data-for-you-entry", () => {
  const prev = process.env.CROW_FOR_YOU;
  process.env.CROW_FOR_YOU = "1";
  try {
    const panels = new Set([...ALL_PANELS, "for-you"]);
    const html = page({ forYouOwner: true, getPanel: (id) => (panels.has(id) ? { id, name: id, route: `/dashboard/${id}` } : null) });
    assert.match(html, /<a href="\/dashboard\/for-you" class="shell-more-item" data-for-you-entry>For You<\/a>/);
    const notOwner = page({ forYouOwner: false, getPanel: (id) => (panels.has(id) ? { id, name: id, route: `/dashboard/${id}` } : null) });
    assert.doesNotMatch(notOwner, /data-for-you-entry/, "the owner's alone");
  } finally {
    if (prev === undefined) delete process.env.CROW_FOR_YOU; else process.env.CROW_FOR_YOU = prev;
  }
});

test("the panel renders the page through layout(), reusing the launcher read the shell already made", async () => {
  const seen = [];
  const layout = (opts) => { seen.push(opts); return "PAGE"; };
  const req = { crowScope: { projectId: 7, slug: "kitchen" }, crowShellApps: PROJECT_APPS, crowShellForYouOwner: false, crowShellNavGroups: navGroups };
  const out = await appsPanel.handler(req, {}, { lang: "en", layout, db: { execute: () => { throw new Error("the page must not read the catalog itself"); } } });
  assert.equal(out, "PAGE");
  assert.equal(seen[0].title, "Apps");
  assert.match(seen[0].content, /data-app-id="studio"/);
  assert.match(seen[0].content, /id="shell-more-title">More of Crow</);
});

test("with no launcher read in hand the panel asks for one, and survives a failing catalog", async () => {
  const warn = console.warn; console.warn = () => {};
  const seen = [];
  try {
    const layout = (opts) => { seen.push(opts); return "PAGE"; };
    // A failing launcher leaves no grid, but the page's More list and heading still render.
    await appsPanel.handler({ crowScope: { all: true } }, {}, { lang: "en", layout, db: { execute: async () => { throw new Error("boom"); } } });
    assert.equal(seen[0].title, "Apps");
    assert.match(seen[0].content, /id="shell-more-title">More of Crow</);
  } finally { console.warn = warn; }
});

test("the drawer and the rail no longer carry either section (they live here now)", () => {
  const drawer = shellDrawer({ scope: { projectId: 7 }, projects: [{ id: 7, slug: "kitchen", name: "Kitchen" }], lang: "en", apps: PROJECT_APPS, navGroups, getPanel, forYouOwner: true });
  assert.doesNotMatch(drawer, /shell-apps/);
  assert.doesNotMatch(drawer, /shell-more/);
  assert.match(drawer, /href="\/dashboard\/project\/kitchen"/);
});