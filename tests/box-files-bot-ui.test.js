/**
 * Box phase 3, part 1 (UI): the Bot Builder Abilities card — the "Use Box…" checkbox and the folder
 * picker, in the exact words the owner approved (§6), EN and ES.
 *
 * The picker shows the folders at the top of the Box account, each with "Open" to walk into it and
 * "Back to the top" to come back, and the names are Box's own (every one escaped). A folder that is
 * ticked is posted as `box_folder_<id>`; the ids the page showed ride along in
 * `box_folders_rendered`, so a save never silently drops a folder the page could not show.
 */
import { test } from "node:test";
import assert from "node:assert/strict";

const EN = Object.freeze({
  ability: "Use Box (find, read and propose files)",
  foldersTitle: "Box folders this bot may use",
  foldersHelp: "The bot sees nothing in Box until you pick a folder. It can see everything inside the folders you pick.",
  none: "No folders picked yet.",
  open: "Open",
  backTop: "Back to the top",
  notConnected: "Connect Box first, on the Box page.",
});
const ES = Object.freeze({
  ability: "Usar Box (buscar, leer y proponer archivos)",
  foldersTitle: "Carpetas de Box que este bot puede usar",
  foldersHelp: "El bot no ve nada en Box hasta que elijas una carpeta. Puede ver todo lo que hay dentro de las carpetas que elijas.",
  none: "Todavía no elegiste ninguna carpeta.",
  open: "Abrir",
  backTop: "Volver al inicio",
  notConnected: "Primero conecta Box en la página de Box.",
});

async function card() {
  return import("../servers/gateway/dashboard/panels/bot-builder/box-files-card.js");
}

test("the approved words are the dashboard's own i18n, verbatim in EN and ES", async () => {
  const { t } = await import("../servers/gateway/dashboard/shared/i18n.js");
  assert.equal(t("botbuilder.abBoxFiles", "en"), EN.ability);
  assert.equal(t("botbuilder.abBoxFiles", "es"), ES.ability);
  const keys = {
    foldersTitle: "boxFiles.folders.title",
    foldersHelp: "boxFiles.folders.help",
    none: "boxFiles.folders.none",
    open: "boxFiles.folders.open",
    backTop: "boxFiles.folders.backTop",
    notConnected: "boxFiles.folders.notConnected",
  };
  for (const [name, key] of Object.entries(keys)) {
    assert.equal(t(key, "en"), EN[name], `${key} EN`);
    assert.equal(t(key, "es"), ES[name], `${key} ES`);
  }
});

test("an ungranted bot gets the checkbox and no picker", async () => {
  const { renderBoxFilesCard } = await card();
  const html = renderBoxFilesCard({
    def: {}, lang: "en", botId: "keeper", folders: [],
    picker: { connected: true, folderId: null, path: [], entries: [{ id: "4242", name: "Finance", type: "folder" }] },
  });
  assert.match(html, /name="box_files_grant"/);
  assert.equal(/checked/.test(html), false, "the box starts unticked");
  assert.match(html, /name="box_files_rendered" value="1"/);
  assert.equal(html.includes(EN.foldersTitle), false, "the folders card is shown only once the grant is ticked");
});

test("a granted bot sees its folders, and 'none picked yet' until the owner picks one", async () => {
  const { renderBoxFilesCard } = await card();
  const none = renderBoxFilesCard({
    def: { box_files: { grant: true, folders: [] } }, lang: "en", botId: "keeper", folders: [],
    picker: { connected: true, folderId: null, path: [], entries: [] },
  });
  assert.match(none, /name="box_files_grant" checked/);
  assert.ok(none.includes(EN.foldersTitle), "the folders card is there");
  assert.ok(none.includes(EN.foldersHelp));
  assert.ok(none.includes(EN.none));

  const some = renderBoxFilesCard({
    def: { box_files: { grant: true, folders: ["4242"] } }, lang: "en", botId: "keeper", folders: ["4242"],
    picker: { connected: true, folderId: null, path: [], entries: [{ id: "4242", name: "Finance", type: "folder" }] },
  });
  assert.equal(some.includes(EN.none), false);
  assert.match(some, /data-folder="4242"/);
  assert.match(some, /name="box_folder_4242" checked/, "the picked folder is ticked");
  assert.match(some, /box_folders_rendered" value="4242"/);
});

test("the picker walks into a folder and back to the top, with Box's own names escaped", async () => {
  const { renderBoxFilesCard } = await card();
  const top = renderBoxFilesCard({
    def: { box_files: { grant: true, folders: [] } }, lang: "en", botId: "keeper", folders: [],
    picker: {
      connected: true, folderId: null, path: [],
      entries: [
        { id: "4242", name: "Finance <b>", type: "folder" },
        { id: "5150", name: "a file", type: "file" },
      ],
    },
  });
  assert.ok(top.includes(EN.open), "every folder has Open");
  assert.match(top, /Finance &lt;b&gt;/, "a Box name is escaped, never markup");
  assert.equal(/name="box_folder_5150"/.test(top), false, "a file is not a folder to pick");
  assert.match(top, /box_folder=4242/, "Open carries the folder id");

  const inside = renderBoxFilesCard({
    def: { box_files: { grant: true, folders: [] } }, lang: "en", botId: "keeper", folders: [],
    picker: { connected: true, folderId: "4242", path: [{ id: "4242", name: "Finance" }], entries: [] },
  });
  assert.ok(inside.includes(EN.backTop));
  assert.match(inside, /data-level="4242"/, "the picker knows which level it is showing");
  assert.equal(/box_folder=4242/.test(inside), false, "the way back to the top carries no folder id");
});

test("Box not connected: the picker says so and no folder is offered", async () => {
  const { renderBoxFilesCard } = await card();
  const html = renderBoxFilesCard({
    def: { box_files: { grant: true, folders: [] } }, lang: "en", botId: "keeper", folders: [],
    picker: { connected: false, folderId: null, path: [], entries: [] },
  });
  assert.ok(html.includes(EN.notConnected));
  assert.equal(/name="box_folder_/.test(html), false, "nothing to tick when Box is not connected");
});

test("the Spanish page renders the Spanish words", async () => {
  const { renderBoxFilesCard } = await card();
  const html = renderBoxFilesCard({
    def: { box_files: { grant: true, folders: [] } }, lang: "es", botId: "keeper", folders: [],
    picker: { connected: true, folderId: "4242", path: [{ id: "4242", name: "Finanzas" }], entries: [] },
  });
  for (const word of [ES.ability, ES.foldersTitle, ES.foldersHelp, ES.none, ES.backTop]) {
    assert.ok(html.includes(word), `missing: ${word}`);
  }
});

test("the Abilities tab renders the card, once, inside its own form", async () => {
  const src = (await import("node:fs")).readFileSync(
    new URL("../servers/gateway/dashboard/panels/bot-builder/tab-abilities.js", import.meta.url), "utf8",
  );
  assert.match(src, /renderBoxFilesCard/);
  assert.match(src, /boxFilesPicker/);
});

/* -------------------------------------------------- the picker shows Box's names as text */

/** A Box client whose folder names are whatever a test says, and whose pages go through readJsonCapped. */
function pickerClient({ entries = [], path = [], folderName = null, pageBytes = null } = {}) {
  const calls = [];
  const impl = async (url) => {
    const u = new URL(String(url), "https://api.box.test");
    calls.push(u.pathname);
    if (pageBytes !== null && u.pathname.endsWith("/items")) {
      return new Response(pageBytes, { status: 200, headers: { "content-type": "application/json" } });
    }
    const json = (body) => new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });
    if (/\/items$/.test(u.pathname)) return json({ entries, total_count: entries.length });
    if (/^\/folders\/[0-9]+$/.test(u.pathname)) {
      return json({ id: u.pathname.split("/").pop(), type: "folder", name: folderName, path_collection: { entries: path, total_count: path.length } });
    }
    return new Response("{}", { status: 404 });
  };
  return { client: { status: () => ({ connected: true }), boxFetch: impl }, calls };
}

test("a folder name carrying a bidi override shows as a visible escape on the picker", async () => {
  const { boxFilesPicker, renderBoxFilesCard } = await card();
  const evil = "inv\u202Etxt";
  const world = pickerClient({
    entries: [{ id: "4242", type: "folder", name: evil }],
    path: [{ id: "7", type: "folder", name: "All Files" }],
    folderName: `outer\u202Ename`,
  });
  const picker = await boxFilesPicker({ client: world.client, folderId: "4242" });
  assert.equal(picker.connected, true);
  // The trail and the level's entries are Box's own words, so both are cleaned the same way.
  assert.deepEqual(picker.entries.map((entry) => entry.name), ["inv\\u202Etxt"], "a U+202E is a visible escape, not an invisible character");
  assert.deepEqual(picker.path.map((step) => step.name), ["All Files", "outer\\u202Ename"]);

  const html = renderBoxFilesCard({
    def: { box_files: { grant: true, folders: [] } }, lang: "en", botId: "keeper", folders: [], picker,
  });
  assert.ok(html.includes("inv\\u202Etxt"), "the page shows the escape");
  assert.equal(html.includes("\u202E"), false, "the raw override never reaches the page");
});

test("a Box page over the JSON cap is 'not connected', never a buffered body", async () => {
  const { boxFilesPicker } = await card();
  const { BOX_JSON_MAX_BYTES } = await import("../servers/gateway/box-files/read-json.js");
  const huge = JSON.stringify({ entries: [{ id: "4242", type: "folder", name: "x".repeat(BOX_JSON_MAX_BYTES) }], total_count: 1 });
  const world = pickerClient({ pageBytes: huge });
  const picker = await boxFilesPicker({ client: world.client });
  assert.equal(picker.connected, false, "an oversized page is refused, not parsed");
  assert.deepEqual(picker.entries, []);
});