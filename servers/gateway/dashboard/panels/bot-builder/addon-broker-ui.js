/**
 * Bot Builder: the add-on broker's owner switch and per-add-on account grants (design D3b).
 * One reading of "a selected local add-on": the broker door's own `defSelectsAddon` / `localStdio`
 * (imported, not copied), so the page never offers a grant the
 * door would not honour. The keys live in the MAC'd definition and are written only by the
 * existing save handlers through writeBotDef.
 */
import { ADDON_ID_RE } from "../../../../shared/addon-broker-flag.js";
import { defaultReadEntry } from "../../../addon-broker/broker.js";
import { defSelectsAddon, localStdio } from "../../../addon-broker/door.js";
import { resolveCrowHome } from "../../../../../scripts/pi-bots/ext_registry.mjs";

/** The add-on ids a definition selects in `tools.crow_mcp` (`<id>` or `<id>/<tool>`), valid ids only. */
export function selectedAddonIds(def) {
  const list = def && def.tools && def.tools.crow_mcp;
  if (!Array.isArray(list)) return [];
  const ids = new Set();
  for (const s of list) {
    if (typeof s !== "string") continue;
    const i = s.indexOf("/");
    const id = i < 0 ? s : s.slice(0, i);
    if (ADDON_ID_RE.test(id) && defSelectsAddon(def, id)) ids.add(id);
  }
  return [...ids];
}

/** An installed entry with a launch command that runs as a local stdio child (the door's own rule). */
export function isLocalStdioEntry(entry) {
  return !!entry && typeof entry === "object" && typeof entry.command === "string" && entry.command !== "" && localStdio(entry);
}

/** The ids of this definition's selected local add-ons. */
export function selectedLocalAddonIds(def, { crowHome, readEntry } = {}) {
  const read = typeof readEntry === "function" ? readEntry : defaultReadEntry(crowHome || resolveCrowHome());
  return selectedAddonIds(def).filter((id) => {
    try { return isLocalStdioEntry(read(id)); } catch { return false; }
  });
}
