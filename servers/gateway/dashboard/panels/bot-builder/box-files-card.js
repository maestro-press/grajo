/**
 * Bot Builder — the "Use Box" card (Box for bots, phase 3, §6 + Rev 1).
 *
 * A bot gets Box only when the owner grants it (`box_files: {grant, folders}` in the MAC'd
 * definition) and picks at least one folder: the owner's decision, Q2. So the card is two things:
 *
 *   - one checkbox, "Use Box (find, read and propose files)" — the approved label — posted as
 *     `box_files_grant`, with `box_files_rendered=1` saying this form DID render the control (a save
 *     that did not render it must never touch the stored grant);
 *   - once it is ticked, the folders the bot may use: what is picked so far, the help line, and a
 *     PICKER of the folders at the top of the owner's Box account. Every folder row carries its own
 *     checkbox (`box_folder_<id>`) and "Open" (`?box_folder=<id>`) to walk into it, with "Back to the
 *     top" to come back. `box_folders_rendered` lists every id the page showed (picked ones and the
 *     current level's), which is what lets one save both add and remove without dropping a folder the
 *     page could not load. Names are Box's own and every one is escaped.
 *
 * The picker is shown only once Box is connected; until then the card says so, in the owner's words,
 * and offers no folder at all.
 *
 * The page is server-rendered, so "Open" is an ordinary link back to this tab with `box_folder=<id>`;
 * `boxFilesPicker` reads that level from Box through the gateway's own client (the same credential the
 * tools use) and never guesses a name or an id.
 */
import { escapeHtml } from "../../shared/components.js";
import { t } from "../../shared/i18n.js";
import { BOX_FILES_MAX_FOLDERS, boxFilesFolders, boxFilesGranted } from "../../../../shared/box-files-bot-flag.js";
import { cleanDisplayName } from "../../../box-files/approve.js";
import { readJsonCapped } from "../../../box-files/read-json.js";

const e = escapeHtml;

/** A Box id as the page may carry it in a link or a field name: decimals only. */
const ID_RE = /^[1-9][0-9]{0,19}$/;

/** The page's own href back to this tab (never anything the request supplied). */
function hrefFor(botId, folderId) {
  const base = `/dashboard/bot-builder?bot=${encodeURIComponent(String(botId || ""))}&tab=abilities`;
  return folderId ? `${base}&box_folder=${encodeURIComponent(folderId)}#box-folders` : `${base}#box-folders`;
}

/**
 * The card.
 *
 * @param {{def?: object, lang?: string, botId?: string, folders?: string[],
 *   picker?: {connected: boolean, folderId: string|null, path: object[], entries: object[]}}} args
 *   `picker.entries` are Box's own items for the level being shown; only folders are offered.
 * @returns {string} the card's markup
 */
export function renderBoxFilesCard({ def, lang = "en", botId = "", folders = null, picker = null } = {}) {
  const granted = boxFilesGranted(def);
  const picked = Array.isArray(folders) ? folders : boxFilesFolders(def);
  const checkedIds = new Set(picked);
  const level = picker && typeof picker === "object" ? picker : null;
  const folderId = level && typeof level.folderId === "string" && ID_RE.test(level.folderId) ? level.folderId : null;
  const names = new Map();
  for (const step of (level && Array.isArray(level.path) ? level.path : [])) {
    if (step && ID_RE.test(String(step.id)) && typeof step.name === "string") names.set(String(step.id), step.name);
  }
  const entries = level && Array.isArray(level.entries) ? level.entries : [];
  for (const entry of entries) {
    if (entry && entry.type === "folder" && ID_RE.test(String(entry.id)) && typeof entry.name === "string") {
      names.set(String(entry.id), entry.name);
    }
  }
  const labelOf = (id) => names.get(id) || `#${id}`;

  const head = `<div class="btb-src" data-testid="box-files" id="box-files">` +
    `<label class="btb-checkbox btb-check-row"><input type="checkbox" name="box_files_grant"${granted ? " checked" : ""}> ` +
    `${e(t("botbuilder.abBoxFiles", lang))}</label>` +
    `<input type="hidden" name="box_files_rendered" value="1">`;

  if (!granted) return `${head}</div>`;

  const rendered = [];
  for (const id of picked) if (ID_RE.test(id)) rendered.push(id);
  const folderEntries = entries.filter((entry) => entry && entry.type === "folder" && ID_RE.test(String(entry.id)));
  for (const entry of folderEntries) if (!rendered.includes(String(entry.id))) rendered.push(String(entry.id));

  const pickedRows = picked.length
    ? `<ul class="btb-box-folders">` + picked.map((id) => `<li data-folder="${e(id)}">` +
      `<label class="btb-checkbox"><input type="checkbox" name="box_folder_${e(id)}" checked> ${e(labelOf(id))}</label></li>`).join("") + `</ul>`
    : `<p class="btb-hint" data-testid="box-folders-none">${e(t("boxFiles.folders.none", lang))}</p>`;

  let pickerHtml = "";
  if (level && level.connected === true) {
    const rows = folderEntries.map((entry) => {
      const id = String(entry.id);
      return `<li data-folder="${e(id)}">` +
        `<label class="btb-checkbox"><input type="checkbox" name="box_folder_${e(id)}"${checkedIds.has(id) ? " checked" : ""}> ${e(entry.name)}</label> ` +
        `<a class="btb-muted" href="${e(hrefFor(botId, id))}">${e(t("boxFiles.folders.open", lang))}</a></li>`;
    }).join("");
    pickerHtml = `<div class="btb-box-picker" data-level="${e(folderId || "top")}">` +
      (folderId ? `<p><a href="${e(hrefFor(botId, null))}">${e(t("boxFiles.folders.backTop", lang))}</a></p>` : "") +
      (rows ? `<ul class="btb-box-entries">${rows}</ul>` : "") +
      `</div>`;
  } else {
    pickerHtml = `<p class="btb-hint" data-testid="box-folders-not-connected"><a href="/dashboard/box-files">${e(t("boxFiles.folders.notConnected", lang))}</a></p>`;
  }

  return `${head}
<div class="btb-group" data-testid="box-folders">
<span class="btb-group-h">${e(t("boxFiles.folders.title", lang))}</span>
<p class="btb-hint">${e(t("boxFiles.folders.help", lang))}</p>
${pickedRows}
${pickerHtml}
<input type="hidden" name="box_folders_rendered" value="${e(rendered.join(","))}">
</div></div>`;
}

/**
 * Read ONE level of the owner's Box account for the picker: the folders at the top of the account, or
 * the contents of `folderId`. Never throws and never keeps Box's own error text — a refused read is
 * simply "not connected" for the page's purposes (the card then offers no folder).
 *
 * Two rules, the same ones every Box page follows: the JSON is read through `readJsonCapped` (a page is
 * byte-capped WHILE it streams, never buffered and then thrown away), and every NAME goes through
 * `cleanDisplayName`, so a bidi override or a zero-width mark in a folder's name shows as a visible
 * `\uXXXX` instead of reordering what the owner reads. The card escapes the result again for HTML.
 *
 * @param {{client?: object, folderId?: string|null, limit?: number}} args
 * @returns {Promise<{connected: boolean, folderId: string|null, path: object[], entries: object[]}>}
 */
export async function boxFilesPicker({ client, folderId = null, limit = 100 } = {}) {
  const level = typeof folderId === "string" && ID_RE.test(folderId) ? folderId : null;
  const answer = { connected: false, folderId: level, path: [], entries: [] };
  let box = client;
  if (!box) {
    try {
      const { gatewayBoxFilesClient } = await import("../../../box-files/client.js");
      box = gatewayBoxFilesClient();
    } catch {
      return answer;
    }
  }
  try {
    if (box && typeof box.status === "function" && !box.status().connected) return answer;
    const response = await box.boxFetch(
      `/folders/${level || "0"}/items?limit=${Number(limit) || 100}&fields=${encodeURIComponent("id,type,name")}`,
      { method: "GET", headers: { accept: "application/json" } },
    );
    if (!response || !response.ok) return answer;
    const data = await readJsonCapped(response);
    const entries = (Array.isArray(data?.entries) ? data.entries : [])
      .filter((item) => item && ID_RE.test(String(item.id)) && (item.type === "folder" || item.type === "file"))
      .map((item) => ({
        id: String(item.id),
        name: typeof item.name === "string" ? cleanDisplayName(item.name) : "",
        type: item.type,
      }));
    // The trail back to the top, read from the folder's own path_collection (never guessed).
    const path = [];
    if (level) {
      const metaResponse = await box.boxFetch(
        `/folders/${level}?fields=${encodeURIComponent("id,type,name,path_collection")}`,
        { method: "GET", headers: { accept: "application/json" } },
      );
      if (!metaResponse || !metaResponse.ok) return answer;
      const folder = await readJsonCapped(metaResponse);
      const ancestors = Array.isArray(folder?.path_collection?.entries) ? folder.path_collection.entries : [];
      for (const step of ancestors) {
        if (step && ID_RE.test(String(step.id)) && typeof step.name === "string") {
          path.push({ id: String(step.id), name: cleanDisplayName(step.name) });
        }
      }
      if (typeof folder?.name === "string") path.push({ id: level, name: cleanDisplayName(folder.name) });
    }
    return { connected: true, folderId: level, path, entries };
  } catch {
    return answer;
  }
}

/** How many folders one grant may name (the save's cap, exported for the page's own help text). */
export const BOX_FILES_FOLDERS_MAX = BOX_FILES_MAX_FOLDERS;