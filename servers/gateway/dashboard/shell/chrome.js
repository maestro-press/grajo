/**
 * The new shell's chrome (redesign P2): the project chip and avatar button
 * that sit in the dashboard's own .content-header, the Chat / Board / Make
 * tab bar (a bottom bar on phones, a left rail with the project list on
 * desktop), the drawer (projects + "More of Crow") and the avatar sheet.
 *
 * renderLayout({ variant: "shell" }) composes these around the SAME
 * .main-content › .content-header › instance strip › .content-body chain the
 * classic layout renders, so panels, the header bird (tap → tray, long-press
 * → Talk to Crow), the player bar and the toasts all keep working unchanged.
 *
 * Every piece here is plain server-rendered HTML; shell/client.js wires the
 * two <dialog>s. All user-supplied text (project names) is escaped.
 */

import { escapeHtml } from "../shared/components.js";
import { t, fill } from "../shared/i18n.js";
import { crowMarkSvg } from "../shared/crow-mark.js";
import { getPanel as registryGetPanel, getVisiblePanels } from "../panel-registry.js";
import { needsYouLabel } from "../panels/board/needs-you-label.js";
import { forYouEnabled } from "../../for-you/flag.js";
import { mailEnabled } from "../../mail/flag.js";
import { hasFederatedBundleInstalled } from "../panels/fediverse.js";

/**
 * For You's entry points are the OWNER's alone: the page 404s for every other session (an SSO
 * session, a plain-scope one), so a link to it from the drawer or the mascot sheet would only
 * offer a dead end. dashboard/index.js computes isLocalPasswordSessionOn once per request (and
 * only while the flag is on) and renders the page inside withForYouOwner: the render is a
 * synchronous string build, so the flag can never leak into another request's page.
 *
 * shellDrawer / shellTabsNav / shellAvatarSheet also take it as an explicit `forYouOwner` option
 * (default false: never the owner) for a caller that has the flag in hand.
 */
let renderForYouOwner = false;

export function withForYouOwner(value, render) {
  const prev = renderForYouOwner;
  renderForYouOwner = value === true;
  try { return render(); } finally { renderForYouOwner = prev; }
}

/** The owner flag for this render: an explicit boolean wins, else the request's render context. */
function ownerFor(explicit) {
  return typeof explicit === "boolean" ? explicit : renderForYouOwner;
}

// Inline 24px stroke icons, decorative (the label carries the meaning).
const ICON_ATTRS = 'width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" focusable="false"';
const TAB_ICONS = {
  chat: `<svg ${ICON_ATTRS}><path d="M21 12a8 8 0 0 1-11.6 7.1L4 20l1-4.6A8 8 0 1 1 21 12z"/></svg>`,
  board: `<svg ${ICON_ATTRS}><rect x="3" y="4" width="5" height="16" rx="1.5"/><rect x="10" y="4" width="5" height="11" rx="1.5"/><rect x="17" y="4" width="4" height="7" rx="1.5"/></svg>`,
  make: `<svg ${ICON_ATTRS}><path d="M12 3l1.8 4.7L18.5 9.5l-4.7 1.8L12 16l-1.8-4.7L5.5 9.5l4.7-1.8z"/><path d="M19 15l.8 2.2L22 18l-2.2.8L19 21l-.8-2.2L16 18l2.2-.8z"/></svg>`,
  // Build #102: the fourth tab. Four rounded squares, the same stroke family as the rest.
  apps: `<svg ${ICON_ATTRS}><rect x="4" y="4" width="6" height="6" rx="1.5"/><rect x="14" y="4" width="6" height="6" rx="1.5"/><rect x="4" y="14" width="6" height="6" rx="1.5"/><rect x="14" y="14" width="6" height="6" rx="1.5"/></svg>`,
};
const AVATAR_ICON = `<svg ${ICON_ATTRS}><circle cx="12" cy="8" r="4"/><path d="M4 21a8 8 0 0 1 16 0"/></svg>`;
/** The current-item tick (build #102): shape, never colour alone — the word beside it says it too. */
const TICK_ICON = `<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="3" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" focusable="false"><path d="M5 12.5l4.5 4.5L19 7.5"/></svg>`;
const CLOSE_ICON = `<svg ${ICON_ATTRS}><path d="M18 6L6 18M6 6l12 12"/></svg>`;
const CHEVRON = '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true" focusable="false"><polyline points="6 9 12 15 18 9"/></svg>';

/**
 * "More of Crow" follows the owner's navigation settings: the same groups the
 * classic sidebar shows, in the same order and with the same members (see
 * resolveNavGroups). A group left with nothing to show emits no heading. An
 * entry renders only when its panel is registered on this gateway (and its
 * `when`, if any, holds), so the drawer never links to a 404.
 *
 * These two lead the grid, ahead of the nav groups and without a heading of
 * their own: the shell's owner-only pages.
 */
const SHELL_ONLY = [
  // For You v1: only while CROW_FOR_YOU=1 AND this is the owner's own local password session
  // (the page 404s for every other session). `when` gets this render's { forYouOwner }.
  { id: "for-you", fallback: "For You", when: (opts = {}) => forYouEnabled() && ownerFor(opts.forYouOwner) },
  // Crow Mail's reader: the same two gates (CROW_MAIL=1 and the owner's own local password
  // session), because /dashboard/mail 404s for every other session.
  { id: "mail", key: "nav.mail", fallback: "Mail", when: (opts = {}) => mailEnabled() && ownerFor(opts.forYouOwner) },
].map((e) => ({ route: `/dashboard/${e.id}`, key: `nav.${e.id}`, ...e }));

/**
 * Panels the new shell already reaches another way, so More leaves them out:
 * settings (the avatar sheet), projects (the drawer's project list), bot-board
 * (the Board tab) and perch (the Chat tab).
 */
const MOVED_ON_PURPOSE = new Set(["settings", "projects", "bot-board", "perch"]);

/** Per-panel exceptions in More: its own way in, or when it shows at all. */
const MORE_RULES = {
  // The classic home. A bare /dashboard/nest sends a new-mode device to Chat,
  // so this way in asks for the nest explicitly (?open=1).
  nest: { route: "/dashboard/nest?open=1" },
  // Fediverse Admin has no nav.* translation: the label falls through to the
  // registered panel's own manifest name ("Fediverse Admin"). It is listed only
  // while a federated bundle is installed (the panel hides itself the same way).
  fediverse: { when: () => hasFederatedBundleInstalled() },
};

/** The sheet's own close button (Escape and a backdrop tap also close it). */
function closeButton(lang) {
  return `<button type="button" class="shell-sheet-close" aria-label="${escapeHtml(t("common.close", lang))}">${CLOSE_ICON}</button>`;
}

function label(key, fallback, lang) {
  const v = t(key, lang);
  return v === key ? fallback : v;
}

/** The scope's value in the /dashboard/scope form ("all" | "unassigned" | slug). */
function projectValue(p) {
  return p.slug != null && p.slug !== "" ? String(p.slug) : String(p.id);
}

/** The project the scope points at, or null. Accepts parseScope's shape or a slug. */
function scopedProject(scope, projects) {
  if (!scope || scope.all || scope.unassigned) return null;
  return (projects || []).find((p) =>
    (scope.projectId != null && Number(p.id) === Number(scope.projectId)) ||
    (scope.slug != null && p.slug === scope.slug)) || null;
}

/** The chip's text: the project's name, "Everything" or "Unassigned". */
export function scopeLabel(scope, projects, lang) {
  if (scope && scope.unassigned) return t("shell.unassigned", lang);
  const p = scopedProject(scope, projects);
  return p ? String(p.name) : t("shell.everything", lang);
}

/** The value of the scope currently in force ("all" | "unassigned" | slug). */
function currentValue(scope, projects) {
  if (scope && scope.unassigned) return "unassigned";
  const p = scopedProject(scope, projects);
  return p ? projectValue(p) : "all";
}

/**
 * Board, Make and Apps fall back to today's panels until P3/P4 register theirs.
 * Artifacts is a bundle, so with neither make nor artifacts installed the
 * Make tab points at the Extensions page, filtered to it. Apps is this shell's
 * own page (panels/apps.js, build #102), so its href is always its own route.
 */
export function tabTargets(getPanel = registryGetPanel, projectSlug = null) {
  const q = projectSlug ? `?project=${encodeURIComponent(projectSlug)}` : "";
  return [
    { id: "chat", href: projectSlug ? `/dashboard/project/${encodeURIComponent(projectSlug)}` : "/dashboard/perch", key: "shell.tabChat" },
    { id: "board", href: getPanel("board") ? `/dashboard/board${q}` : "/dashboard/bot-board", key: "shell.tabBoard" },
    { id: "make", href: getPanel("make") ? `/dashboard/make${q}` : getPanel("artifacts") ? "/dashboard/artifacts" : "/dashboard/extensions?q=artifacts", key: "shell.tabMake" },
    { id: "apps", href: `/dashboard/apps${q}`, key: "shell.tabApps" },
  ];
}

/**
 * The swipe strip's pages, in order (build #102):
 *   Widgets ← For You ← Chat (or a project home) → Board → Make → Apps.
 * "chat", "board", "make" and "apps" are the four tabs, in the tab bar's order; Widgets and
 * For You are pages reached by their own links (they have no tab).
 */
export const STRIP_ORDER = Object.freeze(["widgets", "for-you", "chat", "board", "make", "apps"]);

/** A strip page's name: the tab's own name where it is a tab, else the page's own title. */
function stripPageName(id, lang) {
  if (id === "widgets") return label("widgets.page.title", "Widgets", lang);
  if (id === "for-you") return label("nav.for-you", "For You", lang);
  return t(`shell.tab${id.charAt(0).toUpperCase()}${id.slice(1)}`, lang);
}

/**
 * The pages this viewer's strip holds, with their hrefs. Widgets and For You are the owner's
 * alone (both pages 404 for every other session), so they join the strip only for the owner with
 * CROW_FOR_YOU=1 and the panel registered — exactly the rule their drawer entry used.
 */
function stripPages({ scope, projects, lang, forYouOwner, getPanel = registryGetPanel }) {
  const sp = scopedProject(scope, projects);
  const tabs = tabTargets(getPanel, sp ? projectValue(sp) : null);
  const byId = new Map(tabs.map((tt) => [tt.id, tt.href]));
  const owner = forYouEnabled() && ownerFor(forYouOwner);
  const pages = [];
  if (owner && getPanel("widgets")) pages.push({ id: "widgets", href: "/dashboard/widgets" });
  if (owner && getPanel("for-you")) pages.push({ id: "for-you", href: "/dashboard/for-you" });
  for (const id of ["chat", "board", "make", "apps"]) pages.push({ id, href: byId.get(id) });
  return pages.map((p, i) => ({ ...p, i: i + 1, n: pages.length, name: stripPageName(p.id, lang) }));
}

/**
 * The position strip (build #102 §2c): under the header, phone width only, on every page of the
 * strip. Each page is a hollow square in strip order and a link to its page (a 44 px hit area); the
 * page you are on is a filled pill carrying its NAME. Shape, word and place — never colour alone.
 * The nav's aria-label is shell.stripPosition for the current page.
 *
 * `strip` is this page's own id (shell.strip, set by shell/request.js), null/undefined off the strip.
 */
export function shellStrip({ strip, scope, projects, lang, forYouOwner, getPanel = registryGetPanel } = {}) {
  if (!strip) return "";
  const pages = stripPages({ scope, projects, lang, forYouOwner, getPanel });
  const at = pages.findIndex((p) => p.id === strip);
  // A page's own id that this viewer's strip does not hold (an owner-only page opened by someone
  // else) draws nothing rather than a strip with no current mark.
  if (at < 0) return "";
  const cur = pages[at];
  const labelFor = (p) => fill(t("shell.stripPosition", lang), { i: p.i, n: p.n, name: p.name });
  const marks = pages.map((p) => {
    const current = p.i === cur.i;
    return `<a href="${escapeHtml(p.href)}" class="shell-strip-mark${current ? " is-current" : ""}" data-shell-strip="${p.id}" aria-label="${escapeHtml(labelFor(p))}"${current ? ' aria-current="page"' : ""}>${current ? `<span class="shell-strip-name">${escapeHtml(p.name)}</span>` : '<span class="shell-strip-dot" aria-hidden="true"></span>'}</a>`;
  }).join("");
  return `<nav class="shell-strip" aria-label="${escapeHtml(labelFor(cur))}">${marks}</nav>`;
}

/**
 * A project's colour: one of six fixed custom properties (defined in css.js,
 * each at least 3:1 against the drawer background in light and dark), chosen
 * by an FNV-1a hash of the slug so a project keeps its colour everywhere.
 */
export function projectColor(slug) {
  let h = 0x811c9dc5;
  for (const byte of Buffer.from(String(slug ?? ""), "utf8")) {
    h ^= byte;
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return `var(--shell-project-c${(h % 6) + 1})`;
}

/** The project chip, rendered inside .content-header (before the header icons). */
export function shellHeaderChip({ scope, projects, lang }) {
  const text = escapeHtml(scopeLabel(scope, projects, lang));
  const switchLabel = escapeHtml(t("shell.switchScope", lang));
  return `<button type="button" class="shell-scope" aria-haspopup="dialog" aria-controls="shell-drawer" title="${switchLabel}" data-shell-open="shell-drawer"><span class="shell-scope-name">${text}</span>${CHEVRON}</button>`;
}

/** The avatar button, the header's last item; opens the avatar sheet. */
export function shellAvatarButton({ lang }) {
  return `<button type="button" class="shell-avatar" aria-haspopup="dialog" aria-controls="shell-avatar" aria-label="${escapeHtml(t("shell.account", lang))}" data-shell-open="shell-avatar">${AVATAR_ICON}</button>`;
}

/**
 * The current row's mark (build #102): a tick and the word "Current" — shape and word, so the state
 * never rests on colour or weight alone. It sits under the row's name, like the count line.
 */
function currentMark(lang) {
  return `<span class="shell-project-sub shell-project-current"><span class="shell-project-tick" aria-hidden="true">${TICK_ICON}</span>${escapeHtml(t("shell.current", lang))}</span>`;
}

/**
 * The project rows, one form POSTing /dashboard/scope for the Everything and
 * Unassigned buttons; each project is a link to its home. `return` is filled
 * by the client with the current path so a scope change lands back here.
 * The hidden _csrf is filled with the server-bound token (window.crowCsrf — the
 * page's meta tag / GET /dashboard/csrf) at submit time for the Turbo-off case
 * (with Turbo on, the layout's submit hook sends the header).
 * The current row (whichever it is) carries a tick and the word "Current".
 */
function projectForm({ scope, projects, lang, counts, homeSlug, extraClass = "" }) {
  const cur = currentValue(scope, projects);
  const btn = (value, text, sub = "") =>
    `<button type="submit" class="shell-project${value === cur ? " is-current" : ""}" name="scope" value="${escapeHtml(value)}"${value === cur ? ' aria-current="true"' : ""}><span class="shell-project-text"><span class="shell-project-name">${escapeHtml(text)}</span>${sub ? `<span class="shell-project-sub">${escapeHtml(sub)}</span>` : ""}${value === cur ? currentMark(lang) : ""}</span></button>`;
  // Projects that share a display name (case-insensitive, trimmed) show their
  // slug as a muted second line so the rows can be told apart.
  const nameKey = (p) => String(p.name ?? "").trim().toLowerCase();
  const nameCount = new Map();
  for (const p of projects || []) nameCount.set(nameKey(p), (nameCount.get(nameKey(p)) || 0) + 1);
  const link = (p) => {
    const slug = projectValue(p);
    const dup = nameCount.get(nameKey(p)) > 1;
    const slugLine = dup ? `<span class="shell-project-sub shell-project-slug">${escapeHtml(slug)}</span>` : "";
    // On a project's home its link is the current page; elsewhere the project
    // the scope points at is marked the same way, as the current item only.
    const open = homeSlug != null && homeSlug === slug;
    const scoped = !open && homeSlug == null && cur === slug;
    const lbl = counts instanceof Map && counts.has(Number(p.id)) ? needsYouLabel(counts.get(Number(p.id)), lang) : null;
    const mark = open ? ' aria-current="page"' : scoped ? ' aria-current="true"' : "";
    return `<a href="/dashboard/project/${encodeURIComponent(slug)}" class="shell-project${open || scoped ? " is-current" : ""}"${mark}><span class="shell-project-dot" style="background:${projectColor(slug)}" aria-hidden="true"></span><span class="shell-project-text"><span class="shell-project-name">${escapeHtml(p.name)}</span>${slugLine}${lbl ? `<span class="shell-project-sub">${lbl === "?" ? `<span aria-hidden="true">?</span><span class="shell-sr">${escapeHtml(t("shell.cantCount", lang))}</span>` : escapeHtml(lbl)}</span>` : ""}${open || scoped ? currentMark(lang) : ""}</span></a>`;
  };
  const edge = (href, text) => `<a href="${href}" class="shell-project shell-project--edge"><span class="shell-project-text"><span class="shell-project-name">${escapeHtml(text)}</span></span></a>`;
  const rows = [
    btn("all", t("shell.everything", lang), t("shell.everythingSub", lang)),
    ...(projects || []).map(link),
    btn("unassigned", t("shell.unassigned", lang)),
    edge("/dashboard/projects?new=1", t("shell.newProject", lang)),
  ].join("");
  return `<form class="shell-projects${extraClass}" method="post" action="/dashboard/scope"><input type="hidden" name="return" value=""><input type="hidden" name="_csrf" value="">${rows}</form>`;
}

/**
 * One More entry: where it links, and the label the classic sidebar would use
 * (the nav.<id> translation, else the panel's own manifest name).
 */
function moreItem(id, panel, lang, route) {
  const rule = MORE_RULES[id];
  return {
    id,
    href: (rule && rule.route) || route || panel.route || `/dashboard/${id}`,
    text: label(`nav.${id}`, panel.name || id, lang),
  };
}

/** Whether a panel's More rule lets it in at all (no rule: always in). */
function moreShows(id) {
  const rule = MORE_RULES[id];
  return !rule || !rule.when || rule.when();
}

/** A group's heading: the nav.group.<id> translation, else the stored name. */
function moreHeading(group, lang) {
  const key = `nav.group.${group.id}`;
  const translated = t(key, lang);
  return `<h4 class="shell-more-heading">${escapeHtml(translated === key ? group.name : translated)}</h4>`;
}

/**
 * "More of Crow" on the Apps page (build #102): the same entries the project drop-down used to hold
 * in a collapsed details row, now always open under the app grid. A group left with nothing to show
 * emits no heading. The For You entry keeps its data-for-you-entry attribute: it is still the way in
 * that shell/client.js's reveal (and its swipe to For You) follows.
 */
export function moreList({ lang, getPanel = registryGetPanel, forYouOwner, navGroups }) {
  const owner = ownerFor(forYouOwner);
  const link = (x) => `<a href="${x.href}" class="shell-more-item"${x.id === "for-you" ? " data-for-you-entry" : ""}>${escapeHtml(x.text)}</a>`;
  // The shell's own pages first, heading-less; a panel they already took is
  // never repeated under its nav group.
  const lead = SHELL_ONLY.filter((e) => getPanel(e.id) && (!e.when || e.when({ forYouOwner: owner })))
    .map((e) => moreItem(e.id, getPanel(e.id), lang, e.route));
  const taken = new Set(lead.map((x) => x.id));
  const wanted = (p) => !MOVED_ON_PURPOSE.has(p.id) && !taken.has(p.id) && getPanel(p.id) && moreShows(p.id);

  const blocks = [];
  if (Array.isArray(navGroups) && navGroups.length) {
    for (const group of navGroups) {
      const items = (Array.isArray(group.panels) ? group.panels : []).filter(wanted)
        .map((p) => moreItem(p.id, getPanel(p.id) || p, lang));
      // A collapsed group still lists its panels: collapsing is a side-menu
      // affordance (the classic sidebar's group header), not a statement about
      // what this page offers. A group left with nothing to show (every panel
      // moved elsewhere on purpose) emits no heading at all.
      if (items.length) blocks.push({ heading: moreHeading(group, lang), items });
    }
  } else {
    // Nav resolution failed, or produced no groups at all (the classic sidebar
    // fell back to one flat list): More falls back to the registry itself, so
    // it is never emptier than that.
    const items = getVisiblePanels().filter(wanted).map((p) => moreItem(p.id, p, lang));
    if (items.length) blocks.push({ heading: "", items });
  }

  const entries = [...lead, ...blocks.flatMap((b) => b.items)];
  if (!entries.length) return "";
  const grid = lead.map(link).join("") + blocks.map((b) => b.heading + b.items.map(link).join("")).join("");
  return `<section class="shell-more-section" aria-labelledby="shell-more-title">
        <h3 class="shell-heading" id="shell-more-title">${escapeHtml(t("shell.more", lang))}</h3>
        <div class="shell-more">${grid}</div>
      </section>`;
}

/** The archived-projects link, the last row. */
function archivedLink(lang) {
  return `<a href="/dashboard/projects?status=archived" class="shell-project shell-project--edge"><span class="shell-project-text"><span class="shell-project-name">${escapeHtml(t("shell.archivedProjects", lang))}</span></span></a>`;
}

/**
 * The Chat / Board / Make / Apps nav, rendered right after </main>. On desktop the rail lists the
 * projects only (build #102: the Apps grid and "More of Crow" live on the Apps page now).
 */
export function shellTabsNav({ tab, scope, projects, lang, counts, homeSlug, getPanel = registryGetPanel }) {
  const sp = scopedProject(scope, projects);
  // "Board · N" counts the scoped project's cards needing you, so it matches
  // the Board; "Chat · N" its chats waiting on you (the counts Map's `.parts`).
  // Without the split (an older Map), the Board shows the total as before.
  // An unknown count or 0 shows none.
  const total = sp && counts instanceof Map ? counts.get(Number(sp.id)) : null;
  const part = sp && counts instanceof Map && counts.parts instanceof Map ? counts.parts.get(Number(sp.id)) : null;
  const badge = { board: part ? part.cards : total, chat: part ? part.chats : null };
  const links = tabTargets(getPanel, sp ? projectValue(sp) : null).map((tt) => {
    const current = tt.id === tab ? ' aria-current="page"' : "";
    const n = badge[tt.id];
    const text = t(tt.key, lang) + (typeof n === "number" && n > 0 ? ` · ${n}` : "");
    return `<a href="${tt.href}" class="shell-tab" data-shell-tab="${tt.id}"${current}>${TAB_ICONS[tt.id]}<span>${escapeHtml(text)}</span></a>`;
  }).join("");
  return `<nav class="shell-tabs" aria-label="Crow">
      <div class="shell-rail-mark">${crowMarkSvg({ size: 32 })}<span>Crow</span></div>
      <div class="shell-tab-list">${links}</div>
      <div class="shell-rail-projects">
        <h3 class="shell-heading">${escapeHtml(t("shell.projects", lang))}</h3>
        ${projectForm({ scope, projects, lang, counts, homeSlug, extraClass: " shell-projects--rail" })}
        ${archivedLink(lang)}
      </div>
    </nav>`;
}

/**
 * One launcher tile: an app (data-app-id/-kind; a desktop app may open as a
 * tile in the open session, shell/client.js) or an extra tile
 * (apps/extra-tiles.js, always a page link). `icon` is trusted markup from
 * shared/app-icons.js. A direct-mode app carries its port and path, and the
 * client points the link at https://<hostname>:<port><path>; the href here is
 * its no-JS fallback. A link out of the dashboard skips Turbo.
 */
export function launcherTileHtml(x, { extra = false } = {}) {
  const href = String(x.href || "/dashboard/extensions");
  const attrs = extra
    ? ` data-launcher-tile="${escapeHtml(x.id)}"`
    : ` data-app-id="${escapeHtml(x.id)}" data-app-kind="${x.kind === "desktop" ? "desktop" : "page"}"` +
      (x.directPort != null ? ` data-direct-port="${escapeHtml(String(x.directPort))}" data-direct-path="${escapeHtml(String(x.path || "/"))}"` : "");
  const turbo = href.startsWith("/dashboard/") ? "" : ' data-turbo="false"';
  return `<a href="${escapeHtml(href)}" class="shell-app${extra ? " shell-app--extra" : ""}"${attrs}${turbo}><span class="shell-app-icon" aria-hidden="true">${x.icon || ""}</span><span class="shell-app-label">${escapeHtml(x.label)}</span></a>`;
}

/** A grid's tiles: the apps, an empty line when there are none, then the extra tiles. */
export function launcherGridHtml({ apps, tiles, view, lang }) {
  const list = Array.isArray(apps) ? apps : [];
  let empty = "";
  if (!list.length) {
    empty = view === "project"
      ? `<p class="shell-apps-empty">${escapeHtml(t("shell.appsEmptyProject", lang))} · <button type="button" class="shell-apps-goto" data-apps-goto="all">${escapeHtml(t("shell.appsAll", lang))}</button></p>`
      : `<p class="shell-apps-empty">${escapeHtml(t("shell.appsEmptyAll", lang))} · <a href="/dashboard/extensions">${escapeHtml(label("nav.extensions", "Extensions", lang))}</a></p>`;
  }
  return list.map((a) => launcherTileHtml(a)).join("") + empty + (Array.isArray(tiles) ? tiles : []).map((x) => launcherTileHtml(x, { extra: true })).join("");
}

/**
 * The launcher's own block (build #102: the Apps page, moved out of the project drop-down): a
 * This project / All apps switch (This project only when the scope is one project) over a
 * 4-column grid, rendered for the current scope (apps/launcher.js launcherFor). All, under a
 * project scope, is fetched on the first switch (GET /dashboard/shell-api/apps).
 */
export function appsSectionHtml({ apps, lang }) {
  if (!apps || typeof apps !== "object") return "";
  const isProject = apps.scope === "project" && apps.projectSlug;
  const view = isProject ? "project" : "all";
  const chip = (v, key, on) =>
    `<button type="button" class="shell-apps-chip" data-apps-view="${v}" aria-pressed="${on ? "true" : "false"}">${escapeHtml(t(key, lang))}</button>`;
  const chips = isProject
    ? `<div class="shell-apps-chips" role="group" aria-label="${escapeHtml(t("shell.appsShow", lang))}">${chip("project", "shell.appsThisProject", true)}${chip("all", "shell.appsAll", false)}</div>`
    : `<div class="shell-apps-chips" role="group" aria-label="${escapeHtml(t("shell.appsShow", lang))}">${chip("all", "shell.appsAll", true)}</div>`;
  const grid = `<div class="shell-apps-grid" data-apps-grid="${view}" data-loaded="1">${launcherGridHtml({ apps: apps.apps, tiles: apps.tiles, view, lang })}</div>`;
  const allGrid = isProject ? '<div class="shell-apps-grid" data-apps-grid="all" hidden></div>' : "";
  return `<section class="shell-apps" aria-labelledby="shell-apps-title" data-apps-loading="${escapeHtml(t("shell.appsLoading", lang))}" data-apps-failed="${escapeHtml(t("shell.appsLoadFailed", lang))}" data-apps-empty-all="${escapeHtml(t("shell.appsEmptyAll", lang))}">
        <h3 class="shell-heading" id="shell-apps-title">${escapeHtml(t("shell.apps", lang))}</h3>
        ${chips}${grid}${allGrid}
      </section>`;
}

/**
 * The Apps page's body (build #102): the app grid (This project / All apps) first, then
 * "More of Crow" shown open. Both used to live in the project drop-down, which now lists projects
 * only. panels/apps.js renders this through layout(), so the strip and the tab bar are the shell's.
 */
export function appsPageHtml({ apps, lang, forYouOwner, navGroups, getPanel = registryGetPanel }) {
  return `<div class="shell-apps-page">${appsSectionHtml({ apps, lang })}${moreList({ lang, getPanel, forYouOwner, navGroups })}</div>`;
}

/** The drawer: the projects (and the archived link), nothing else. */
export function shellDrawer({ scope, projects, lang, counts, homeSlug }) {
  return `<dialog id="shell-drawer" class="shell-sheet shell-drawer" aria-labelledby="shell-drawer-title">
    <div class="shell-sheet-inner">
      ${closeButton(lang)}
      <h3 class="shell-heading" id="shell-drawer-title">${escapeHtml(t("shell.projects", lang))}</h3>
      ${projectForm({ scope, projects, lang, counts, homeSlug })}
      ${archivedLink(lang)}
    </div>
  </dialog>`;
}

/**
 * The account sheet: Settings, Models, What Crow can reach, the classic switch
 * and Log out (and For You first, while CROW_FOR_YOU=1 and the request is the owner's own local
 * password session). With `tray` (the header bird's or bell's notifications tray,
 * notifications.js, trusted server markup) it is the ONE "Notifications and
 * settings" sheet the mascot opens (phone review 2026-10-29): the tray first,
 * then the settings links, and no separate avatar button exists.
 *
 * Logging out is the sheet's last row. With the viewer's `csrf` token in hand
 * it is a POST; without one it is the plain link to the GET confirm page, which
 * changes nothing on its own (a GET logout would be a same-origin image
 * target).
 */
export function shellAvatarSheet({ lang, tray, forYouOwner, getPanel = registryGetPanel, csrf = "" }) {
  const settings = label("nav.settings", "Settings", lang);
  const merged = typeof tray === "string" && tray !== "";
  const name = escapeHtml(t(merged ? "shell.notifSettings" : "shell.account", lang));
  const token = typeof csrf === "string" ? csrf : "";
  const logout = token
    ? `<form method="post" action="/dashboard/logout" data-turbo="false" class="shell-mode-form"><input type="hidden" name="_csrf" value="${escapeHtml(token)}"><button type="submit" class="shell-sheet-link shell-mode-btn">${escapeHtml(t("nav.logout", lang))}</button></form>`
    : `<a href="/dashboard/logout" class="shell-sheet-link" data-turbo="false">${escapeHtml(t("nav.logout", lang))}</a>`;
  return `<dialog id="shell-avatar" class="shell-sheet shell-avatar-sheet${merged ? " shell-crow-sheet" : ""}" aria-label="${name}">
    <div class="shell-sheet-inner">
      ${closeButton(lang)}${merged ? `
      <section class="shell-attention" data-shell-attention></section>
      <h3 class="shell-heading shell-crow-heading">${escapeHtml(t("notif.notifications", lang))}</h3>
      <div class="shell-crow-tray">${tray}</div>
      <hr class="shell-crow-sep">` : ""}
      ${forYouEnabled() && ownerFor(forYouOwner) && getPanel("for-you") ? `<a href="/dashboard/for-you" class="shell-sheet-link" data-for-you-entry>${escapeHtml(label("nav.for-you", "For You", lang))}</a>` : ""}
      <a href="/dashboard/settings" class="shell-sheet-link">${escapeHtml(settings)}</a>
      <a href="/dashboard/settings?section=models" class="shell-sheet-link">${escapeHtml(t("settings.section.models", lang))}</a>
      <a href="/dashboard/settings?section=integrations" class="shell-sheet-link">${escapeHtml(t("shell.reach", lang))}</a>
      <form method="post" action="/dashboard/mode" class="shell-mode-form"><input type="hidden" name="_csrf" value=""><input type="hidden" name="mode" value="classic"><button type="submit" class="shell-sheet-link shell-mode-btn">${escapeHtml(t("shell.useClassic", lang))}</button></form>
      ${logout}
    </div>
  </dialog>`;
}

/**
 * The one-time "Try the new Crow" card, shown above a classic page's content
 * while crow_try_new is "pending". "Try it" switches this device to the new
 * shell; "Not now" dismisses the card for good. The hidden _csrf is filled
 * from the SERVER-BOUND token (window.crowCsrf, filled in at submit time — the
 * Turbo-off path) — never from a cookie.
 */
export function tryNewCardHtml(lang) {
  const fill = "var f=this.querySelector('input[name=_csrf]');if(f)f.value=(window.crowCsrf?window.crowCsrf():'');";
  const style = "display:flex;flex-wrap:wrap;align-items:center;gap:0.75rem 1rem;padding:1rem;margin-bottom:1rem;background:var(--crow-bg-elevated);border:1px solid var(--crow-border);border-radius:var(--crow-radius-card)";
  const btn = "min-height:44px;padding:0 1rem;border-radius:var(--crow-radius-control);font:inherit;cursor:pointer";
  return `<aside class="try-new-card" style="${style}">
    <div style="flex:1;min-width:200px"><strong>${escapeHtml(t("shell.tryTitle", lang))}</strong><div style="color:var(--crow-text-secondary);font-size:0.9rem">${escapeHtml(t("shell.tryBody", lang))}</div></div>
    <form method="post" action="/dashboard/mode" onsubmit="${escapeHtml(fill)}" style="margin:0"><input type="hidden" name="_csrf" value=""><input type="hidden" name="mode" value="new"><button type="submit" style="${btn};background:var(--crow-accent);color:var(--crow-accent-contrast);border:0">${escapeHtml(t("shell.tryNow", lang))}</button></form>
    <form method="post" action="/dashboard/mode/try-dismiss" onsubmit="${escapeHtml(fill + "this.return.value=location.pathname+location.search;")}" style="margin:0"><input type="hidden" name="_csrf" value=""><input type="hidden" name="return" value=""><button type="submit" style="${btn};background:transparent;color:var(--crow-text-secondary);border:1px solid var(--crow-border)">${escapeHtml(t("shell.notNow", lang))}</button></form>
  </aside>`;
}
