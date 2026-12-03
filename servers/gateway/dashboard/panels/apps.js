/**
 * The Apps page (build #102): /dashboard/apps, the fourth and last step of the swipe strip
 * (Widgets ← For You ← Chat → Board → Make → Apps) and the fourth tab.
 *
 * It is the app grid (This project / All apps, the same switch and tiles the project drop-down used
 * to carry: apps/launcher.js launcherFor + chrome.js launcherGridHtml) with "More of Crow" shown
 * open underneath it. Both moved here out of the drop-down, which now lists projects only; the For
 * You entry keeps its data-for-you-entry attribute, so the reveal's way in still works from here.
 *
 * `?project=` scopes it exactly like Board and Make: shell/request.js's resolveShellPage reads it
 * into req.crowScope (and the scope cookie) before the handler runs, and hands this page the
 * launcher read it already made (req.crowShellApps). The desktop layout lists projects in the rail
 * and the phone layout in the drawer, so this page never draws a project list of its own.
 *
 * Hidden from the classic sidebar, like Board and Make: classic Crow has its own Extensions page.
 */
import { t } from "../shared/i18n.js";
import { launcherFor } from "../../apps/launcher.js";
import { appsPageHtml } from "../shell/chrome.js";

export default {
  id: "apps",
  name: "Apps",
  icon: "grid",
  route: "/dashboard/apps",
  navOrder: 15.7,
  category: "ai",
  hidden: true, // a tab of the new shell; classic keeps Extensions

  async handler(req, res, { db, layout, lang }) {
    // resolveShellPage's own read, so a page view costs one catalog read; a caller that reached
    // this panel by another path (a test, a future route) gets the fallback.
    let apps = req.crowShellApps;
    if (!apps || typeof apps !== "object") {
      try { apps = await launcherFor(db, req.crowScope || { all: true }, { lang }); }
      catch (err) { console.warn("[apps] app catalog failed:", err.message); apps = null; }
    }
    return layout({
      title: t("shell.tabApps", lang),
      content: appsPageHtml({
        apps,
        lang,
        forYouOwner: req.crowShellForYouOwner === true,
        navGroups: req.crowShellNavGroups,
      }),
    });
  },
};