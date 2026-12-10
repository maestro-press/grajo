/**
 * Box files, phase 2a: the owner's approval page and its two writes
 * (`servers/gateway/routes/box-files-pending.js`, `servers/gateway/box-files/approve.js`).
 *
 * A Box write an AI turn asks for is only STAGED (the write tools never call Box). It happens when
 * the OWNER approves it here, on `/dashboard/box-files/pending`, and only then:
 *
 *   - the record is re-read and its seal verified, and the staged `.bin` is re-hashed against the
 *     record's `sha256` — approve acts on exactly the sealed bytes, never on the tool's arguments;
 *   - names on the card come from Box BY ID at display and again at approve, never from the record
 *     (only a new file's or a new folder's own name is the AI's, and it is shown escaped);
 *   - the root folder (id 0) is refused, a lock held by another user is refused, a newer Box version
 *     Crow did not record blocks Approve until "Replace anyway", and the same sha1 is "no change";
 *   - after the write Crow reads the item back and says "Done" only when the read-back matches, else
 *     "check in Box";
 *   - a 403 from Box is reported and never retried.
 *
 * The rails are phase 1's setup page's, in the same order: dashboard session, the dashboard's CSRF
 * rail, an explicit Tailscale-Funnel refusal (whatever the gateway-wide switch says), an explicit
 * refusal of an egress-relayed socket, and the owner rule. Box's own error bodies never reach a page.
 */
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { rmScratch } from "./helpers/safe-rm.js";
import { csrfTokenFor } from "./helpers/csrf-token.mjs";

const REPO = new URL("..", import.meta.url).pathname;
const root = mkdtempSync(join(tmpdir(), "box-files-approve-"));
const CROW_HOME = join(root, "crow");
const DATA = join(root, "data");
mkdirSync(CROW_HOME, { recursive: true });
mkdirSync(DATA, { recursive: true });
process.env.HOME = join(root, "home");
process.env.CROW_HOME = CROW_HOME;
process.env.CROW_DATA_DIR = DATA;
delete process.env.CROW_DB_PATH;
process.env.CROW_TASKS_DB_PATH = join(DATA, "tasks.db");
process.env.CROW_DISABLE_INSTANCE_SYNC = "1";
for (const name of ["CROW_NTFY_URL", "CROW_NTFY_TOPIC", "NTFY_URL", "NTFY_TOPIC"]) delete process.env[name];

after(() => rmScratch(root));

const { default: express } = await import("express");
const { csrfMiddleware } = await import("../servers/gateway/dashboard/shared/csrf.js");
const {
  BOX_FILES_PENDING_COPY, BOX_FILES_PENDING_PATH, boxFilesPendingRouter,
} = await import("../servers/gateway/routes/box-files-pending.js");
const {
  BOX_PENDING_FAILURE_TEXT, BOX_UPLOAD_URL, cleanDisplayName,
} = await import("../servers/gateway/box-files/approve.js");
const store = await import("../servers/gateway/box-files/pending-store.js");
const { translations, t } = await import("../servers/gateway/dashboard/shared/i18n.js");
const { noteSeenVersion, readSeenVersions } = await import("../servers/gateway/box-files/seen.js");
const { createBoxFilesClient, BOX_ENDPOINTS } = await import("../servers/gateway/box-files/client.js");
const { writeBoxFilesSecrets } = await import("../servers/gateway/box-files/secrets.js");
const { ensureKey } = await import("../servers/shared/token-mac.js");

const API = "https://api.box.test/2.0";
const NOW = Date.parse("2099-06-01T12:00:00.000Z");
const RELAY_SOURCE_V4 = "127.0.77.1";
const sha1 = (buf) => createHash("sha1").update(buf).digest("hex");
const sha256 = (buf) => createHash("sha256").update(buf).digest("hex");

const servers = [];
let n = 0;
const COPY = BOX_FILES_PENDING_COPY;

before(async () => {
  execFileSync(process.execPath, ["scripts/init-db.js"], { env: { ...process.env }, stdio: "pipe", cwd: REPO, timeout: 120_000 });
});

after(() => { for (const s of servers) s.close(); });

/* ------------------------------------------------------------------ fixtures */

/** A fresh Crow home: `secrets/` 0700, the token-mac key, and a connected Box credential. */
async function makeHome() {
  const home = join(root, `h${(n += 1)}`);
  mkdirSync(join(home, "secrets"), { recursive: true, mode: 0o700 });
  chmodSync(join(home, "secrets"), 0o700);
  ensureKey({ allowCreate: true, crowHome: home, mirrorConverted: false, h1ValuesExist: false });
  await writeBoxFilesSecrets({
    crowHome: home,
    secrets: {
      clientId: "client-1", clientSecret: "secret-1", accessToken: "access-1", refreshToken: "refresh-1",
      expiresAt: NOW + 3_600_000, account: { id: "42", name: "alex" },
    },
  });
  return home;
}

/**
 * A folder as Box answers it: `path_collection` lists the ANCESTORS only, never the folder itself,
 * so the card's display path has to append `name`.
 */
const FOLDER = (id, name, ancestors = ["All Files"]) => ({
  id,
  type: "folder",
  name,
  path_collection: { total_count: ancestors.length, entries: ancestors.map((entryName, i) => ({ id: String(i), name: entryName })) },
});

/** The fields a folder read may return. */
function projectFolder(folder, fields) {
  if (!fields) return JSON.parse(JSON.stringify(folder));
  const out = { id: folder.id, type: "folder" };
  for (const field of String(fields).split(",").map((f) => f.trim()).filter(Boolean)) {
    if (Object.hasOwn(folder, field)) out[field] = folder[field];
  }
  return out;
}

/**
 * A file as Box answers it: `file_version` is the mini object (`id`, `type`, `sha1` only) and
 * `version_number` / `etag` are TOP-LEVEL fields, present only when the request names them.
 */
function projectFile(file, fields) {
  if (!fields) return JSON.parse(JSON.stringify(file));
  const out = { id: file.id, type: file.type };
  for (const field of String(fields).split(",").map((f) => f.trim()).filter(Boolean)) {
    if (field === "file_version") {
      const version = file.file_version || {};
      out.file_version = { id: version.id, type: "file_version", sha1: version.sha1 };
    } else if (Object.hasOwn(file, field)) {
      out[field] = file[field];
    }
  }
  return out;
}

const folderPath = (folder) => folder.path_collection.entries.map((e) => e.name).join(" / ");

/** The bytes of one multipart part, by the field name its disposition carries. */
function partBytes(body, field) {
  if (!Buffer.isBuffer(body)) return null;
  const at = body.indexOf(Buffer.from(`name="${field}"`));
  if (at < 0) return null;
  const start = body.indexOf(Buffer.from("\r\n\r\n"), at);
  if (start < 0) return null;
  const end = body.indexOf(Buffer.from("\r\n--"), start + 4);
  return body.subarray(start + 4, end < 0 ? body.length : end);
}

/**
 * A fake Box for the four writes: folder and file metadata, the upload host, the new-version
 * endpoint, folder creation, copy, and the read-back GETs that follow each write.
 */
function fakeBox({ folders = {}, files = {}, handlers = {}, uploadDelayMs = 0 } = {}) {
  const calls = [];
  const box = {
    folders: { "500": FOLDER("500", "Clients"), ...folders },
    files: { ...files },
    calls,
  };
  const json = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
  const headerOf = (init, name) => {
    const headers = init?.headers || {};
    for (const [key, value] of Object.entries(headers)) {
      if (String(key).toLowerCase() === name) return value;
    }
    return undefined;
  };

  box.impl = async (url, init = {}) => {
    const u = new URL(String(url));
    const method = String(init.method || "GET").toUpperCase();
    const call = { url: String(url), method, pathname: u.pathname, query: u.searchParams, init };
    calls.push(call);
    if (call.url === BOX_ENDPOINTS.tokenUrl) {
      return json({ access_token: "access-1", refresh_token: "refresh-1", expires_in: 3600 });
    }
    // A test's own handler for this call, if any.
    for (const [pattern, handler] of Object.entries(handlers)) {
      if (new RegExp(pattern).test(`${method} ${u.pathname}`)) return handler(call, box, json);
    }
    // POST the upload host: a new file.
    if (call.url === BOX_UPLOAD_URL && method === "POST") {
      if (uploadDelayMs > 0) await new Promise((resolve) => setTimeout(resolve, uploadDelayMs));
      const body = partBytes(init.body, "file");
      const attributes = JSON.parse(String(partBytes(init.body, "attributes")));
      const entry = {
        id: "7001", type: "file", name: attributes.name, size: body.length, sha1: sha1(body),
        parent: { id: attributes.parent.id, type: "folder" },
      };
      box.files["7001"] = {
        ...entry, version_number: 1, etag: "etag-7001-1",
        file_version: { id: "fv-7001-1", type: "file_version", sha1: sha1(body) },
      };
      return json({ total_count: 1, entries: [entry] });
    }
    const fileContent = /^\/2\.0\/files\/([0-9]+)\/content$/.exec(u.pathname);
    if (fileContent && method === "POST") {
      const id = fileContent[1];
      const body = partBytes(init.body, "file");
      const current = box.files[id];
      // `If-Match: <etag>`: 412 when the file changed since the etag Crow was shown.
      const ifMatch = headerOf(init, "if-match");
      if (ifMatch !== undefined && current.etag !== undefined && String(ifMatch) !== String(current.etag)) {
        return json({ code: "precondition_failed" }, 412);
      }
      const version = Number(current.version_number) + 1;
      box.files[id] = {
        ...current, sha1: sha1(body), size: body.length, version_number: version, etag: `etag-${id}-${version}`,
        file_version: { id: `fv-${id}-${version}`, type: "file_version", sha1: sha1(body) },
        modified_by: { id: "42", name: "alex" },
      };
      return json({ total_count: 1, entries: [box.files[id]] });
    }
    const fileCopy = /^\/2\.0\/files\/([0-9]+)\/copy$/.exec(u.pathname);
    if (fileCopy && method === "POST") {
      const payload = JSON.parse(String(init.body));
      const source = box.files[fileCopy[1]];
      const entry = {
        id: "8001", type: "file", name: payload.name || source.name, size: source.size, sha1: source.sha1,
        parent: { id: payload.parent.id, type: "folder" },
      };
      box.files["8001"] = {
        ...entry, version_number: 1, etag: "etag-8001-1",
        file_version: { id: "fv-8001-1", type: "file_version", sha1: source.sha1 },
      };
      return json(entry);
    }
    if (u.pathname === "/2.0/folders" && method === "POST") {
      const payload = JSON.parse(String(init.body));
      const parent = box.folders[payload.parent.id];
      const ancestors = [...(parent.path_collection?.entries || []).map((e) => e.name), parent.name];
      const folder = FOLDER("6001", payload.name, ancestors);
      box.folders["6001"] = folder;
      return json(folder);
    }
    const fileMeta = /^\/2\.0\/files\/([0-9]+)$/.exec(u.pathname);
    if (fileMeta && method === "GET") {
      const found = box.files[fileMeta[1]];
      return found ? json(projectFile(found, u.searchParams.get("fields"))) : json({ code: "not_found" }, 404);
    }
    const folderMeta = /^\/2\.0\/folders\/([0-9]+)$/.exec(u.pathname);
    if (folderMeta && method === "GET") {
      const found = box.folders[folderMeta[1]];
      return found ? json(projectFolder(found, u.searchParams.get("fields"))) : json({ code: "not_found" }, 404);
    }
    return json({ code: "not_found" }, 404);
  };
  return box;
}

/** One listening dashboard stand-in: the real CSRF rail, then the real pending router. */
async function startWorld({ home, box = fakeBox(), ownerCheck = async () => true, notify } = {}) {
  const lines = [];
  const log = { warn: (l) => lines.push(String(l)), error: (l) => lines.push(String(l)) };
  const client = createBoxFilesClient({
    crowHome: home, fetchImpl: box.impl, now: () => NOW, notify: async () => {}, log,
    endpoints: { apiBaseUrl: API },
  });
  const app = express();
  app.use(express.urlencoded({ extended: false }));
  app.use(express.json());
  const sessionGate = (req, _res, next) => {
    const m = /(?:^|;\s*)crow_session=([^;]+)/.exec(String(req.headers.cookie || ""));
    if (m) req.dashboardSession = m[1];
    next();
  };
  const dash = express.Router();
  dash.use("/dashboard", csrfMiddleware);
  dash.use(boxFilesPendingRouter(sessionGate, {
    crowHome: home,
    openDb: () => ({ execute: async () => ({ rows: [] }), close() {} }),
    ownerCheck,
    client,
    log,
    // The same clock the records are staged with: the 7-day expiry is judged against it.
    now: () => NOW,
    ...(notify ? { notify } : {}),
  }));
  app.use(dash);
  const server = await new Promise((resolve) => { const s = app.listen(0, "127.0.0.1", () => resolve(s)); });
  servers.push(server);
  return { port: server.address().port, box, lines, home, client, responses: [] };
}

function call(world, method, path, {
  body, token = "session-a", csrf = true, headers = {}, host = `127.0.0.1:${world.port}`, proto = "http",
  localAddress, cookie = true,
} = {}) {
  const form = body === undefined ? null : (typeof body === "string" ? body : new URLSearchParams(body).toString());
  const h = { host, ...(proto ? { "x-forwarded-proto": proto } : {}), ...headers };
  if (form !== null) {
    h["content-type"] = "application/x-www-form-urlencoded";
    h["content-length"] = Buffer.byteLength(form);
  }
  if (cookie && token) h.cookie = `crow_session=${token}`;
  if (cookie && token && csrf && form !== null) {
    const params = new URLSearchParams(form);
    params.set("_csrf", csrf === true ? csrfTokenFor(token) : String(csrf));
    const withToken = params.toString();
    h["content-length"] = Buffer.byteLength(withToken);
    return send(world, method, path, h, withToken, localAddress);
  }
  return send(world, method, path, h, form, localAddress);
}

function send(world, method, path, headers, payload, localAddress) {
  return new Promise((resolve, reject) => {
    const req = http.request({
      host: "127.0.0.1", port: world.port, method, path, headers, agent: false,
      ...(localAddress ? { localAddress } : {}),
    }, (res) => {
      let text = "";
      res.on("data", (c) => { text += c; });
      res.on("end", () => {
        world.responses.push({ path, status: res.statusCode, text, headers: res.headers });
        resolve({ status: res.statusCode, headers: res.headers, text, location: res.headers.location });
      });
    });
    req.on("error", reject);
    req.end(payload === null ? undefined : payload);
  });
}

const get = (world, path, opts) => call(world, "GET", path, opts);
const post = (world, path, body = {}, opts) => call(world, "POST", path, { body, ...opts });

const reviewUrl = (id) => `${BOX_FILES_PENDING_PATH}/${id}`;
const approved = (world, id, opts) => post(world, `${reviewUrl(id)}/approve`, {}, opts);

/** Stage one upload request, as the tools do. */
async function stageUpload(home, { name = "note.txt", text = "hello box\n", parentId = "500" } = {}) {
  const bytes = Buffer.from(text);
  const staged = await store.stagePendingWrite({
    crowHome: home, op: "upload", target: { parent_id: parentId, name }, bytes,
    requestedBy: { kind: "owner", label: "Box tools" }, now: NOW,
  });
  assert.equal(staged.ok, true, JSON.stringify(staged));
  return { id: staged.id, bytes };
}

/** A file already in the fake Box: `file_version.id` decides the unrecorded-change check. */
const FILE = (over = {}) => ({
  id: "900", type: "file", name: "Contract.docx", size: 11, sha1: sha1(Buffer.from("old content")),
  file_version: { id: "fv-1", type: "file_version", sha1: sha1(Buffer.from("old content")) },
  version_number: 3, etag: "etag-900-3",
  modified_by: { id: "7", name: "Jordan" }, parent: { id: "500", type: "folder" },
  ...over,
});

/* ------------------------------------------------------------------- the rails */

test("only the owner's own session may list, open, approve or discard", async () => {
  const home = await makeHome();
  const { id } = await stageUpload(home);
  const world = await startWorld({ home, ownerCheck: async () => false });

  for (const res of [
    await get(world, BOX_FILES_PENDING_PATH),
    await get(world, reviewUrl(id)),
    await approved(world, id),
    await post(world, `${reviewUrl(id)}/discard`),
  ]) {
    assert.equal(res.status, 403, res.text.slice(0, 200));
  }
  assert.deepEqual(world.box.calls, [], "no Box call for a non-owner");
  assert.equal(store.readPendingRecord({ crowHome: home, id }).record.state, "open");
});

test("the CSRF rail covers approve and discard: a POST without the token writes nothing", async () => {
  const home = await makeHome();
  const { id } = await stageUpload(home);
  const world = await startWorld({ home });

  assert.equal((await approved(world, id, { csrf: null })).status, 403);
  assert.equal((await post(world, `${reviewUrl(id)}/discard`, {}, { csrf: null })).status, 403);
  assert.deepEqual(world.box.calls, []);
  assert.equal(store.readPendingRecord({ crowHome: home, id }).record.state, "open");
});

test("a relayed socket and a Funneled request are both refused", async () => {
  const home = await makeHome();
  const { id } = await stageUpload(home);
  const world = await startWorld({ home });
  const previous = process.env.CROW_DASHBOARD_PUBLIC;
  process.env.CROW_DASHBOARD_PUBLIC = "true";
  try {
    assert.equal((await get(world, reviewUrl(id), { localAddress: RELAY_SOURCE_V4 })).status, 403);
    assert.equal((await approved(world, id, { localAddress: RELAY_SOURCE_V4 })).status, 403);
    assert.equal((await get(world, reviewUrl(id), { headers: { "tailscale-funnel-request": "1" } })).status, 403);
    assert.equal((await approved(world, id, { headers: { "tailscale-funnel-request": "1" } })).status, 403);
  } finally {
    if (previous === undefined) delete process.env.CROW_DASHBOARD_PUBLIC;
    else process.env.CROW_DASHBOARD_PUBLIC = previous;
  }
  assert.deepEqual(world.box.calls, []);
});

/* ------------------------------------------------------------------ the approve */

test("approve uploads exactly the sealed bytes to the upload host, then reads it back", async () => {
  const home = await makeHome();
  const { id, bytes } = await stageUpload(home);
  const staged = store.readPendingWrite({ crowHome: home, id });
  assert.equal(staged.ok, true, `the staged request reads back (${staged.reason})`);
  const world = await startWorld({ home });

  const card = await get(world, reviewUrl(id));
  assert.equal(card.status, 200);
  const sentence = COPY.en.cardUpload.replace("{file}", "note.txt").replace("{folder}", "All Files / Clients");
  assert.ok(card.text.includes(sentence), `sentence missing: ${card.text.slice(card.text.indexOf("<h1>"), card.text.indexOf("<h1>") + 400)}`);
  assert.ok(card.text.includes(COPY.en.approve));
  assert.ok(card.text.includes(COPY.en.notNow));

  const res = await approved(world, id);
  assert.equal(res.status, 303, res.text.slice(0, 400));
  assert.equal(res.location, reviewUrl(id));

  const upload = world.box.calls.find((c) => c.url === BOX_UPLOAD_URL);
  assert.ok(upload, "the upload host was called");
  assert.equal(upload.method, "POST");
  assert.match(String(upload.init.headers["content-type"]), /^multipart\/form-data; boundary=/);
  const sent = partBytes(upload.init.body, "file");
  assert.ok(sent && sent.equals(bytes), "the multipart carries EXACTLY the staged bytes");
  const attributes = JSON.parse(String(partBytes(upload.init.body, "attributes")));
  assert.equal(attributes.name, "note.txt");
  assert.equal(attributes.parent.id, "500");

  const page = await get(world, reviewUrl(id));
  assert.ok(page.text.includes(COPY.en.done), page.text.slice(0, 800));
  assert.equal(store.readPendingRecord({ crowHome: home, id }).record.state, "done");
  assert.equal(existsSync(store.boxPendingBytesPath(home, id)), false, "the staged bytes are gone");
});

test("not now deletes the request and its bytes, and Box is never called", async () => {
  const home = await makeHome();
  const { id } = await stageUpload(home);
  const world = await startWorld({ home });

  const res = await post(world, `${reviewUrl(id)}/discard`);
  assert.equal(res.status, 303);
  assert.equal(res.location, BOX_FILES_PENDING_PATH);
  assert.equal(store.readPendingRecord({ crowHome: home, id }).reason, "not_found");
  assert.equal(existsSync(store.boxPendingBytesPath(home, id)), false);
  assert.deepEqual(world.box.calls, []);
});

test("a file locked in Box by someone else is refused, with their name", async () => {
  const home = await makeHome();
  await noteSeenVersion({ crowHome: home, fileId: "900", versionId: "fv-1", sha1: FILE().sha1, now: NOW });
  const files = { "900": FILE({ lock: { id: "lock-1", created_by: { id: "7", name: "Jordan" }, type: "lock" } }) };
  const world = await startWorld({ home, box: fakeBox({ files }) });
  const staged = await store.stagePendingWrite({
    crowHome: home, op: "new_version", target: { file_id: "900" },
    bytes: Buffer.from("new content\n"), requestedBy: { kind: "owner", label: "Box tools" }, now: NOW,
  });

  const card = await get(world, reviewUrl(staged.id));
  assert.ok(card.text.includes(COPY.en.cardNewVersion.replace("{file}", "Contract.docx")), card.text.slice(0, 900));
  assert.ok(card.text.includes("Jordan"), "who modified it last comes from Box");
  assert.ok(card.text.includes(FILE().sha1.slice(0, 12)), "the current sha1 comes from Box");
  assert.ok(/v3\b/.test(card.text), "the current version number comes from Box");

  const res = await approved(world, staged.id);
  assert.equal(res.status, 303);
  const page = await get(world, reviewUrl(staged.id));
  const locked = COPY.en.locked.replace("{file}", "Contract.docx").replace("{name}", "Jordan");
  assert.ok(page.text.includes(locked), page.text.slice(0, 900));
  assert.equal(world.box.calls.filter((c) => /\/content$/.test(c.pathname)).length, 0, "no upload happened");
});

test("a Box version Crow did not record blocks approve until Replace anyway", async () => {
  const home = await makeHome();
  await noteSeenVersion({ crowHome: home, fileId: "900", versionId: "fv-1", sha1: FILE().sha1, now: NOW });
  // Box has moved on: fv-2 is newer than the fv-1 this Crow last saw.
  const edited = FILE({
    file_version: { id: "fv-2", type: "file_version", sha1: sha1(Buffer.from("edited in box")) },
    version_number: 4, etag: "etag-900-4", sha1: sha1(Buffer.from("edited in box")), size: 13,
  });
  const world = await startWorld({ home, box: fakeBox({ files: { "900": edited } }) });
  const bytes = Buffer.from("crow's version\n");
  const staged = await store.stagePendingWrite({
    crowHome: home, op: "new_version", target: { file_id: "900" },
    bytes, requestedBy: { kind: "owner", label: "Box tools" }, now: NOW,
  });

  const card = await get(world, reviewUrl(staged.id));
  const warning = COPY.en.unrecordedChange.replace("{file}", "Contract.docx");
  assert.ok(card.text.includes(warning), card.text.slice(0, 900));
  assert.ok(card.text.includes(COPY.en.replaceAnyway));
  assert.match(card.text, /<button[^>]*disabled[^>]*>Approve<\/button>/, "Approve is disabled until Replace anyway");

  // The server refuses it too, whatever the button says.
  await approved(world, staged.id);
  assert.equal(world.box.calls.filter((c) => /\/content$/.test(c.pathname)).length, 0);
  assert.equal(store.readPendingRecord({ crowHome: home, id: staged.id }).record.state, "open");

  // Replace anyway goes through, and the new version is read back. It carries the version id the
  // CARD SHOWED (the hidden field): the owner answered the card they actually saw.
  const forced = await post(world, `${reviewUrl(staged.id)}/approve`, { replace_anyway: "1", shown_version_id: "fv-2" });
  assert.equal(forced.status, 303);
  const versions = world.box.calls.filter((c) => /\/content$/.test(c.pathname));
  assert.equal(versions.length, 1, "one new version upload");
  assert.ok(partBytes(versions[0].init.body, "file").equals(bytes));
  const page = await get(world, reviewUrl(staged.id));
  assert.ok(page.text.includes(COPY.en.done), page.text.slice(0, 900));
  // The version Crow just wrote is what it now records.
  const after = readSeenVersions({ crowHome: home });
  assert.equal(after.files["900"].versionId, "fv-900-5", "the version Crow just wrote is what it now records");
});

test("the same sha1 as Box's current version is 'no change'", async () => {
  const home = await makeHome();
  await noteSeenVersion({ crowHome: home, fileId: "900", versionId: "fv-1", sha1: FILE().sha1, now: NOW });
  const world = await startWorld({ home, box: fakeBox({ files: { "900": FILE() } }) });
  const bytes = Buffer.from("old content");
  assert.equal(sha1(bytes), FILE().sha1);
  const staged = await store.stagePendingWrite({
    crowHome: home, op: "new_version", target: { file_id: "900" },
    bytes, requestedBy: { kind: "owner", label: "Box tools" }, now: NOW,
  });

  await approved(world, staged.id);
  assert.equal(world.box.calls.filter((c) => /\/content$/.test(c.pathname)).length, 0);
  const page = await get(world, reviewUrl(staged.id));
  assert.ok(page.text.includes(COPY.en.noChange), page.text.slice(0, 900));
});

test("a 403 from Box is reported and never retried", async () => {
  const home = await makeHome();
  await noteSeenVersion({ crowHome: home, fileId: "900", versionId: "fv-1", sha1: FILE().sha1, now: NOW });
  const world = await startWorld({
    home,
    box: fakeBox({
      files: { "900": FILE() },
      handlers: { "^POST /2\\.0/files/900/content$": () => new Response("nope", { status: 403 }) },
    }),
  });
  const staged = await store.stagePendingWrite({
    crowHome: home, op: "new_version", target: { file_id: "900" },
    bytes: Buffer.from("new content\n"), requestedBy: { kind: "owner", label: "Box tools" }, now: NOW,
  });
  await approved(world, staged.id);
  assert.equal(world.box.calls.filter((c) => /\/2\.0\/files\/900\/content$/.test(c.pathname)).length, 1, "exactly one attempt");
  const page = await get(world, reviewUrl(staged.id));
  assert.ok(page.text.includes(BOX_PENDING_FAILURE_TEXT.refused), page.text.slice(0, 900));
  assert.equal(store.readPendingRecord({ crowHome: home, id: staged.id }).record.state, "failed");
});

test("a read-back that does not match ends as 'check in Box', never as done", async () => {
  const home = await makeHome();
  const world = await startWorld({
    home,
    box: fakeBox({
      handlers: {
        // The upload succeeds, but what Crow reads back afterwards is a different file.
        "^GET /2\\.0/files/7001$": (_call, _box, json) => json({
          id: "7001", type: "file", name: "note.txt", size: 3, sha1: sha1(Buffer.from("other")),
        }),
      },
    }),
  });
  const { id } = await stageUpload(home);
  await approved(world, id);
  const page = await get(world, reviewUrl(id));
  assert.ok(page.text.includes(COPY.en.checkInBox), page.text.slice(0, 900));
  assert.equal(page.text.includes(COPY.en.done), false, "never 'done' on a mismatch");
  assert.equal(store.readPendingRecord({ crowHome: home, id }).record.state, "check_in_box");
});

test("the names on the card come from Box, never from the request", async () => {
  const home = await makeHome();
  const files = { "900": FILE({ name: "Source.docx" }) };
  const world = await startWorld({ home, box: fakeBox({ files }) });
  const staged = await store.stagePendingWrite({
    crowHome: home, op: "copy",
    target: { file_id: "900", parent_id: "500", name: "Evil.exe" },
    requestedBy: { kind: "owner", label: "Box tools" }, now: NOW,
  });
  const card = await get(world, reviewUrl(staged.id));
  const sentence = COPY.en.cardCopy.replace("{file}", "Source.docx").replace("{folder}", "All Files / Clients");
  assert.ok(card.text.includes(sentence), card.text.slice(0, 900));
  assert.equal(card.text.includes("Evil.exe"), false, "the AI's name is not shown as the file's");
});

test("a new folder's own name is the AI's, shown with control and bidi characters escaped", async () => {
  const home = await makeHome();
  const world = await startWorld({ home });
  const name = `Clients\u202Eevil\u0007`;
  const staged = await store.stagePendingWrite({
    crowHome: home, op: "create_folder", target: { parent_id: "500", name },
    requestedBy: { kind: "owner", label: "Box tools" }, now: NOW,
  });
  const card = await get(world, reviewUrl(staged.id));
  assert.equal(card.text.includes("\u202E"), false, "the raw bidi override never reaches the page");
  assert.ok(card.text.includes("\\u202E"), card.text.slice(0, 900));
  assert.ok(card.text.includes("\\u0007"), "the control character is visible too");
});

test("a request whose record was tampered with writes nothing", async () => {
  const home = await makeHome();
  const { id } = await stageUpload(home);
  const recordPath = store.boxPendingRecordPath(home, id);
  const doc = JSON.parse(readFileSync(recordPath, "utf8"));
  doc.target.parent_id = "999";
  writeFileSync(recordPath, JSON.stringify(doc, null, 2));
  const world = await startWorld({ home });

  const res = await approved(world, id);
  assert.ok(res.status === 303 || res.status === 409, String(res.status));
  assert.deepEqual(world.box.calls, []);
  const page = await get(world, reviewUrl(id));
  assert.equal(page.text.includes(COPY.en.done), false);
});

/* --------------------------------------------------------------- the bell, once */

test("staging rings ONE grouped bell for the list page", async () => {
  const home = await makeHome();
  const { createDbClient } = await import("../servers/db.js");
  // The grouped row is shared with every other staging in this process, so the test measures the
  // DELTA: one row before, one row after, and the count grew by exactly the two it staged.
  const readGroup = async () => {
    const db = createDbClient();
    try {
      const rows = (await db.execute({
        sql: "SELECT * FROM notifications WHERE source = ?",
        args: [store.BOX_PENDING_GROUP_KEY],
      })).rows;
      return rows;
    } finally {
      db.close();
    }
  };
  const before = await readGroup();
  const beforeCount = before.length ? JSON.parse(before[0].metadata).group.count : 0;

  const ring = (item) => store.ringPendingBell({ ...item, deliver: async () => {} });
  await store.stagePendingWrite({
    crowHome: home, op: "create_folder", target: { parent_id: "500", name: "One" },
    requestedBy: { kind: "owner", label: "Box tools" }, now: NOW, notify: ring,
  });
  await store.stagePendingWrite({
    crowHome: home, op: "create_folder", target: { parent_id: "500", name: "Two" },
    requestedBy: { kind: "owner", label: "Box tools" }, now: NOW, notify: ring,
  });

  const rows = await readGroup();
  assert.equal(rows.length, 1, "one bell row, not one per request");
  assert.equal(rows[0].action_url, BOX_FILES_PENDING_PATH);
  const meta = JSON.parse(rows[0].metadata);
  assert.equal(meta.group.count, beforeCount + 2, "both requests are in the one bell");
  assert.equal(rows[0].is_read, 0);
});

/* ------------------------------------------------- round 2: single-use approve */

/** Stage a new-version request for the file "900". */
async function stageNewVersion(home, { text = "crow's version\n" } = {}) {
  const bytes = Buffer.from(text);
  const staged = await store.stagePendingWrite({
    crowHome: home, op: "new_version", target: { file_id: "900" }, bytes,
    requestedBy: { kind: "owner", label: "Box tools" }, now: NOW,
  });
  assert.equal(staged.ok, true, JSON.stringify(staged));
  return { id: staged.id, bytes };
}

test("two concurrent approves make exactly ONE Box write; the second is refused in fixed words", async () => {
  const home = await makeHome();
  const { id, bytes } = await stageUpload(home);
  // A slow upload: both clicks are in flight at the same time, which is the race the claim closes.
  const world = await startWorld({ home, box: fakeBox({ uploadDelayMs: 60 }) });

  const [first, second] = await Promise.all([approved(world, id), approved(world, id)]);
  const uploads = world.box.calls.filter((call) => call.url === BOX_UPLOAD_URL);
  assert.equal(uploads.length, 1, "one Box write for two clicks");
  assert.ok(partBytes(uploads[0].init.body, "file").equals(bytes));
  assert.deepEqual([first.status, second.status].sort(), [303, 409]);
  const refused = first.status === 409 ? first : second;
  assert.ok(refused.text.includes(store.BOX_PENDING_CLAIM_REFUSED_TEXT), refused.text.slice(0, 400));
  assert.equal(store.readPendingRecord({ crowHome: home, id }).record.state, "done");
});

test("a second approve of the same request after it settled writes nothing", async () => {
  const home = await makeHome();
  const { id } = await stageUpload(home);
  const world = await startWorld({ home });
  assert.equal((await approved(world, id)).status, 303);
  const again = await approved(world, id);
  assert.equal(again.status, 303);
  assert.equal(world.box.calls.filter((call) => call.url === BOX_UPLOAD_URL).length, 1, "still one write");
  assert.equal(store.readPendingRecord({ crowHome: home, id }).record.state, "done");
});

test("not now is refused while the request is being approved, and nothing is deleted", async () => {
  const home = await makeHome();
  const { id } = await stageUpload(home);
  const world = await startWorld({
    home,
    box: fakeBox({ handlers: { "^POST https://upload\\.box\\.com": () => new Response("", { status: 200 }) } }),
  });
  // Take the claim the way an approve in flight does, then try to discard underneath it.
  const claimed = store.claimPendingRecord({ crowHome: home, id });
  assert.equal(claimed.ok, true, claimed.reason);
  const res = await post(world, `${reviewUrl(id)}/discard`);
  assert.equal(res.status, 409, res.text.slice(0, 300));
  assert.ok(res.text.includes(store.BOX_PENDING_CLAIM_REFUSED_TEXT));
  assert.equal(store.readPendingRecord({ crowHome: home, id }).ok, true, "the record is still there");
  store.releasePendingClaim({ crowHome: home, id, token: claimed.token });
});

/* ------------------------------------------- round 2: an unrecorded change fails closed */

test("a new version with NO recorded version counts as unrecorded: the card warns and nothing is sent", async () => {
  const home = await makeHome();
  const world = await startWorld({ home, box: fakeBox({ files: { "900": FILE() } }) });
  const staged = await store.stagePendingWrite({
    crowHome: home, op: "new_version", target: { file_id: "900" }, bytes: Buffer.from("new\n"),
    requestedBy: { kind: "owner", label: "Box tools" }, now: NOW,
  });
  assert.equal(staged.ok, true, JSON.stringify(staged));
  const record = store.readPendingRecord({ crowHome: home, id: staged.id }).record;
  assert.equal(record.target.expected_version_id, null, "no ledger entry, no client: nothing recorded");

  const card = await get(world, reviewUrl(staged.id));
  assert.ok(card.text.includes(COPY.en.unrecordedChange.replace("{file}", "Contract.docx")), card.text.slice(0, 900));
  assert.match(card.text, /<button[^>]*disabled[^>]*>Approve<\/button>/);

  await approved(world, staged.id);
  assert.equal(world.box.calls.filter((call) => /\/content$/.test(call.pathname)).length, 0, "no new version sent");
  assert.equal(store.readPendingRecord({ crowHome: home, id: staged.id }).record.state, "open");
});

/* ------------------------------------------------------ round 2: version read-back */

test("a real new version reads back on file_version.id and version_number: done, and the ledger moves", async () => {
  const home = await makeHome();
  await noteSeenVersion({ crowHome: home, fileId: "900", versionId: "fv-1", sha1: FILE().sha1, now: NOW });
  const world = await startWorld({ home, box: fakeBox({ files: { "900": FILE() } }) });
  const { id } = await stageNewVersion(home);

  const res = await approved(world, id);
  assert.equal(res.status, 303);
  const page = await get(world, reviewUrl(id));
  assert.ok(page.text.includes(COPY.en.done), page.text.slice(0, 900));

  // The metadata the card and the check read must ASK for the top-level fields Box only sends then.
  const contentAt = world.box.calls.findIndex((call) => call.method === "POST" && /\/content$/.test(call.pathname));
  const beforeWrite = world.box.calls.slice(0, contentAt).filter((call) => call.method === "GET" && call.pathname === "/2.0/files/900");
  assert.ok(beforeWrite.length >= 1, "the file was read before the write");
  for (const call of beforeWrite) {
    assert.match(String(call.query.get("fields")), /version_number/);
    assert.match(String(call.query.get("fields")), /etag/);
    assert.match(String(call.query.get("fields")), /file_version/);
  }
  assert.equal(readSeenVersions({ crowHome: home }).files["900"].versionId, "fv-900-4");
});

test("a write Box accepted without a new version is 'check in Box', never done", async () => {
  const home = await makeHome();
  await noteSeenVersion({ crowHome: home, fileId: "900", versionId: "fv-1", sha1: FILE().sha1, now: NOW });
  const newSha1 = sha1(Buffer.from("crow's version\n"));
  const newSize = Buffer.byteLength("crow's version\n");
  const world = await startWorld({
    home,
    box: fakeBox({
      files: { "900": FILE() },
      handlers: {
        // The content lands (new sha1/size) but Box reports the SAME version: the version never moved.
        "^POST /2\\.0/files/900/content$": (_call, box) => {
          box.files["900"] = { ...box.files["900"], sha1: newSha1, size: newSize };
          return new Response(JSON.stringify({ entries: [] }), { status: 200, headers: { "content-type": "application/json" } });
        },
      },
    }),
  });
  const { id } = await stageNewVersion(home);
  await approved(world, id);
  const page = await get(world, reviewUrl(id));
  assert.equal(page.text.includes(COPY.en.done), false, "no new version means no 'done'");
  assert.ok(page.text.includes(COPY.en.checkInBox), page.text.slice(0, 900));
  assert.equal(store.readPendingRecord({ crowHome: home, id }).record.state, "check_in_box");
  assert.equal(readSeenVersions({ crowHome: home }).files["900"].versionId, "fv-1", "the ledger did not move");
});

/* ------------------------------------------------ round 2: no silent overwrite */

test("a new version sends If-Match with Box's etag, and a 412 leaves the request OPEN as unrecorded_change", async () => {
  const home = await makeHome();
  await noteSeenVersion({ crowHome: home, fileId: "900", versionId: "fv-1", sha1: FILE().sha1, now: NOW });
  const world = await startWorld({
    home,
    box: fakeBox({
      files: { "900": FILE() },
      handlers: {
        // Box refuses the write because the file moved after Crow read it — and the file really did:
        // a colleague's new version is there when the card is read again.
        "^POST /2\\.0/files/900/content$": (_call, box) => {
          box.files["900"] = FILE({
            file_version: { id: "fv-2", type: "file_version", sha1: sha1(Buffer.from("edited in box")) },
            version_number: 4, etag: "etag-900-4", sha1: sha1(Buffer.from("edited in box")), size: 13,
          });
          return new Response("", { status: 412 });
        },
      },
    }),
  });
  const { id } = await stageNewVersion(home);

  const res = await approved(world, id);
  assert.equal(res.status, 409, res.text.slice(0, 300));
  assert.ok(res.text.includes(COPY.en.unrecordedChange.replace("{file}", "Contract.docx")), "the 412 comes back as an unrecorded change");
  const post = world.box.calls.find((call) => call.method === "POST" && /\/content$/.test(call.pathname));
  assert.ok(post, "the write was attempted");
  const headers = Object.fromEntries(Object.entries(post.init.headers || {}).map(([k, v]) => [String(k).toLowerCase(), v]));
  assert.equal(headers["if-match"], FILE().etag, "the etag the card showed guards the write");

  const record = store.readPendingRecord({ crowHome: home, id }).record;
  assert.equal(record.state, "open", "a 412 is not a failure: the request can be re-read");
  const page = await get(world, reviewUrl(id));
  assert.ok(page.text.includes(COPY.en.unrecordedChange.replace("{file}", "Contract.docx")), page.text.slice(0, 900));
  assert.ok(page.text.includes(COPY.en.replaceAnyway));
});

test("'Replace anyway' carries the version id the CARD showed, and only that one is accepted", async () => {
  const home = await makeHome();
  await noteSeenVersion({ crowHome: home, fileId: "900", versionId: "fv-1", sha1: FILE().sha1, now: NOW });
  const edited = FILE({
    file_version: { id: "fv-2", type: "file_version", sha1: sha1(Buffer.from("edited in box")) },
    version_number: 4, etag: "etag-900-4", sha1: sha1(Buffer.from("edited in box")), size: 13,
  });
  const world = await startWorld({ home, box: fakeBox({ files: { "900": edited } }) });
  const { id } = await stageNewVersion(home);

  const card = await get(world, reviewUrl(id));
  assert.ok(card.text.includes('name="shown_version_id"'), card.text.slice(0, 900));
  assert.ok(card.text.includes('value="fv-2"'), "the hidden field carries the id the card showed");

  // A stale id (what a card rendered earlier showed) is not accepted: Box moved on again.
  const stale = await post(world, `${reviewUrl(id)}/approve`, { replace_anyway: "1", shown_version_id: "fv-0" });
  assert.equal(stale.status, 409, stale.text.slice(0, 300));
  assert.equal(world.box.calls.filter((call) => /\/content$/.test(call.pathname)).length, 0, "no write on a stale id");
  assert.equal(store.readPendingRecord({ crowHome: home, id }).record.state, "open");

  // The id the card showed is accepted.
  const accepted = await post(world, `${reviewUrl(id)}/approve`, { replace_anyway: "1", shown_version_id: "fv-2" });
  assert.equal(accepted.status, 303);
  assert.equal(world.box.calls.filter((call) => /\/content$/.test(call.pathname)).length, 1);
  const page = await get(world, reviewUrl(id));
  assert.ok(page.text.includes(COPY.en.done), page.text.slice(0, 900));
});

/* ------------------------------------------------------ round 2: the folder path */

test("the card's folder path ends with the target folder's OWN name", async () => {
  const home = await makeHome();
  const folders = { "501": FOLDER("501", "Reports", ["All Files", "Clients"]) };
  const world = await startWorld({ home, box: fakeBox({ folders }) });
  const staged = await store.stagePendingWrite({
    crowHome: home, op: "upload", target: { parent_id: "501", name: "q3.txt" },
    bytes: Buffer.from("q3\n"), requestedBy: { kind: "owner", label: "Box tools" }, now: NOW,
  });
  const sentence = COPY.en.cardUpload.replace("{file}", "q3.txt").replace("{folder}", "All Files / Clients / Reports");
  const card = await get(world, reviewUrl(staged.id));
  assert.ok(card.text.includes(sentence), card.text.slice(0, 900));
});

/* ------------------------------------------------- round 2: the raw Box name */

test("a new version sends NO name attribute: an invisible character in the Box name renames nothing", async () => {
  const home = await makeHome();
  const raw = "Contract\u200B.docx";
  await noteSeenVersion({ crowHome: home, fileId: "900", versionId: "fv-1", sha1: FILE().sha1, now: NOW });
  const world = await startWorld({ home, box: fakeBox({ files: { "900": FILE({ name: raw }) } }) });
  const { id } = await stageNewVersion(home);

  const card = await get(world, reviewUrl(id));
  assert.ok(card.text.includes("Contract\\u200B.docx"), "the card shows the name with the character visible");

  const res = await approved(world, id);
  assert.equal(res.status, 303);
  const post = world.box.calls.filter((call) => call.method === "POST" && /\/content$/.test(call.pathname));
  assert.equal(post.length, 1);
  const attributes = JSON.parse(String(partBytes(post[0].init.body, "attributes")));
  assert.equal(Object.hasOwn(attributes, "name"), false, "a new version carries no name attribute");
  assert.equal(
    String(partBytes(post[0].init.body, "attributes")).includes("\\u200B"),
    false,
    "the escaped DISPLAY name is never sent to Box",
  );
  assert.equal(world.box.files["900"].name, raw, "Box was never asked to rename the file");
  const page = await get(world, reviewUrl(id));
  assert.ok(page.text.includes(COPY.en.done), page.text.slice(0, 900));
});

test("a copy of a file with an invisible character reads back on the RAW name: done", async () => {
  const home = await makeHome();
  const raw = "Contract\u200B.docx";
  const world = await startWorld({ home, box: fakeBox({ files: { "900": FILE({ name: raw }) } }) });
  const staged = await store.stagePendingWrite({
    crowHome: home, op: "copy", target: { file_id: "900", parent_id: "500" },
    requestedBy: { kind: "owner", label: "Box tools" }, now: NOW,
  });
  assert.equal(staged.ok, true, JSON.stringify(staged));

  await approved(world, staged.id);
  const page = await get(world, reviewUrl(staged.id));
  assert.ok(page.text.includes(COPY.en.done), page.text.slice(0, 900));
  assert.equal(store.readPendingRecord({ crowHome: home, id: staged.id }).record.state, "done");
});

/* ---------------------------------------------------------- round 2: escape set */

test("every listed invisible character is escaped, and the cap counts CODE POINTS", async () => {
  const listed = [
    "\u0000", "\u0007", "\u001f", "\u007f", "\u009f", // Cc
    "\u00ad", "\u061c", "\u200b", "\u200e", "\u202a", "\u202e", "\u2060", "\u2069", "\ufeff", // Cf
    "\u2028", "\u2029", // Zl / Zp
    "\u034f", "\u180e", "\ufe00", "\ufe0f", // the extra ranges
    "\udb40\udc01", "\udb40\udc41", "\udb40\udc7f", // tags U+E0001, U+E0041, U+E007F
  ];
  for (const char of listed) {
    const out = cleanDisplayName(`a${char}b`);
    const label = `U+${String(char.codePointAt(0).toString(16).toUpperCase())}`;
    assert.equal(out.includes(char), false, `${label} must be escaped`);
    assert.ok(/\\u(\{)?[0-9A-F]{4,6}(\})?/.test(out), `${label} shows as a visible escape: ${out}`);
    assert.ok(out.startsWith("a") && out.endsWith("b"), label);
  }
  // Capping is by CODE POINT, so a name of astral characters is not cut through a surrogate pair.
  const capped = cleanDisplayName("\ud83d\ude00".repeat(300));
  assert.equal(Array.from(capped).length, 255);
  assert.equal(Array.from(capped).every((char) => char === "\ud83d\ude00"), true, "no split surrogate pair");
});

/* ------------------------------------------------------- round 3: the folder name */

test("a folder whose own name repeats an ancestor's still shows it: '… / Reports / Reports'", async () => {
  const home = await makeHome();
  // Box's `path_collection` holds the ANCESTORS only (never the folder itself), and here the last one
  // happens to have the same name as the folder the file goes into. Both segments are real.
  const folders = { "502": FOLDER("502", "Reports", ["All Files", "Reports"]) };
  const world = await startWorld({ home, box: fakeBox({ folders }) });
  const staged = await store.stagePendingWrite({
    crowHome: home, op: "upload", target: { parent_id: "502", name: "q3.txt" },
    bytes: Buffer.from("q3\n"), requestedBy: { kind: "owner", label: "Box tools" }, now: NOW,
  });
  assert.equal(staged.ok, true, JSON.stringify(staged));

  const card = await get(world, reviewUrl(staged.id));
  assert.equal(card.status, 200);
  const sentence = COPY.en.cardUpload
    .replace("{file}", "q3.txt")
    .replace("{folder}", "All Files / Reports / Reports");
  assert.ok(card.text.includes(sentence), card.text.slice(0, 900));
});

/* ----------------------------------------------------- round 3: a claim left behind */

/** A pid that cannot be alive: a child this test started and reaped. */
const deadPid = () => spawnSync(process.execPath, ["-e", ""], { stdio: "ignore" }).pid;

test("opening the card recovers a claim whose holder is gone: settled 'check in Box', released", async () => {
  const home = await makeHome();
  const { id } = await stageUpload(home);
  // The marker a gateway process left behind when it died between its Box call and its settle.
  writeFileSync(
    store.boxPendingClaimPath(home, id),
    JSON.stringify({ token: "c".repeat(32), pid: deadPid(), start: "1", at: new Date(NOW).toISOString() }),
    { mode: 0o600 },
  );
  assert.equal(store.pendingClaimHeld({ crowHome: home, id }), true);
  const world = await startWorld({ home });

  const card = await get(world, reviewUrl(id));
  assert.equal(card.status, 200);
  assert.ok(card.text.includes(COPY.en.checkInBox), card.text.slice(0, 900));
  assert.equal(card.text.includes(COPY.en.approve), false, "there is nothing left to approve");

  const record = store.readPendingRecord({ crowHome: home, id }).record;
  assert.equal(record.state, "check_in_box");
  assert.equal(record.result.code, "read_back");
  assert.equal(store.pendingClaimHeld({ crowHome: home, id }), false, "the stale claim is released");
  assert.equal(existsSync(store.boxPendingBytesPath(home, id)), false);

  // A later approve finds nothing to do and never calls Box.
  assert.equal((await approved(world, id)).status, 303);
  assert.deepEqual(world.box.calls, []);
});

test("a live holder's claim is left alone when the card is opened", async () => {
  const home = await makeHome();
  const { id } = await stageUpload(home);
  const claimed = store.claimPendingRecord({ crowHome: home, id });
  assert.equal(claimed.ok, true, claimed.reason);
  const world = await startWorld({ home });

  const card = await get(world, reviewUrl(id));
  assert.equal(card.status, 200);
  assert.equal(store.readPendingRecord({ crowHome: home, id }).record.state, "open", "a live holder owns its request");
  assert.equal(store.pendingClaimHeld({ crowHome: home, id }), true);
  assert.ok(card.text.includes(COPY.en.approve));
  store.releasePendingClaim({ crowHome: home, id, token: claimed.token });
});

/* ------------------------------------------------- round 3: a new version needs an etag */

test("a new version with NO etag from Box is refused: left open as an unrecorded change, nothing uploaded", async () => {
  const home = await makeHome();
  await noteSeenVersion({ crowHome: home, fileId: "900", versionId: "fv-1", sha1: FILE().sha1, now: NOW });
  // Box answers the file WITHOUT an etag, so there is no `If-Match` Crow could send with the write.
  const { etag: _withoutEtag, ...noEtag } = FILE();
  const world = await startWorld({ home, box: fakeBox({ files: { "900": noEtag } }) });
  const { id } = await stageNewVersion(home);

  const warning = COPY.en.unrecordedChange.replace("{file}", "Contract.docx");
  const card = await get(world, reviewUrl(id));
  assert.ok(card.text.includes(warning), card.text.slice(0, 900));
  assert.match(card.text, /<button[^>]*disabled[^>]*>Approve<\/button>/, "Approve is disabled for a write it cannot guard");

  const res = await approved(world, id);
  assert.equal(res.status, 409, res.text.slice(0, 300));
  assert.ok(res.text.includes(warning), res.text.slice(0, 900));
  assert.equal(world.box.calls.filter((call) => /\/content$/.test(call.pathname)).length, 0, "no upload without an etag");
  assert.equal(store.readPendingRecord({ crowHome: home, id }).record.state, "open", "the request stays open");

  // "Replace anyway" is refused too: without an etag there is no conditional write to make.
  const forced = await post(world, `${reviewUrl(id)}/approve`, { replace_anyway: "1", shown_version_id: "fv-1" });
  assert.equal(forced.status, 409, forced.text.slice(0, 300));
  assert.equal(world.box.calls.filter((call) => /\/content$/.test(call.pathname)).length, 0);
  assert.equal(store.readPendingRecord({ crowHome: home, id }).record.state, "open");
});

/* -------------------------------------- round 3: a settled outcome is never overwritten */

test("a late second approve never rewrites a settled 'done' (the bytes are gone, the outcome stands)", async () => {
  const home = await makeHome();
  const { id } = await stageUpload(home);
  const world = await startWorld({ home });

  assert.equal((await approved(world, id)).status, 303);
  assert.equal(store.readPendingRecord({ crowHome: home, id }).record.state, "done");
  assert.equal(existsSync(store.boxPendingBytesPath(home, id)), false, "a settle removes the staged bytes");

  // The request is settled, so its .bin is gone: that must never read as a corrupt request and settle
  // it "failed" over the "done".
  assert.equal((await approved(world, id)).status, 303);
  const record = store.readPendingRecord({ crowHome: home, id }).record;
  assert.equal(record.state, "done", "the 'done' stands");
  assert.equal(record.result.code, "done");
  assert.equal(world.box.calls.filter((call) => call.url === BOX_UPLOAD_URL).length, 1, "still one write");
});

/* ------------------------- round 4: a file Crow never recorded is UNRECORDED, not "unchanged" */

// The rule: with NO entry in the seen ledger for the file, staging seals `expected_version_id: null`
// and never reads Box's current version. Null is what the card shows as an unrecorded change, so plain
// Approve is refused and only "Replace anyway" — bound to the version id the CARD showed — writes.
test("a new version on a file Crow never downloaded warns, and plain approve writes nothing", async () => {
  const home = await makeHome();
  const world = await startWorld({ home, box: fakeBox({ files: { "900": FILE() } }) });
  // Staged WITH the real client the write tools hand over: the ledger is empty, so the sealed expected
  // version is NULL and that client is never used to read Box's current version.
  const staged = await store.stagePendingWrite({
    crowHome: home, op: "new_version", target: { file_id: "900" }, bytes: Buffer.from("crow's version\n"),
    requestedBy: { kind: "owner", label: "Box tools" }, now: NOW, client: world.client,
  });
  assert.equal(staged.ok, true, JSON.stringify(staged));
  assert.equal(
    store.readPendingRecord({ crowHome: home, id: staged.id }).record.target.expected_version_id,
    null,
    "no ledger entry seals null, never Box's current version id",
  );
  assert.deepEqual(world.box.calls, [], "staging read nothing from Box");

  const warning = COPY.en.unrecordedChange.replace("{file}", "Contract.docx");
  const card = await get(world, reviewUrl(staged.id));
  assert.ok(card.text.includes(warning), card.text.slice(0, 900));
  assert.match(card.text, /<button[^>]*disabled[^>]*>Approve<\/button>/, "Approve is disabled until Replace anyway");
  assert.ok(card.text.includes('name="shown_version_id"'), card.text.slice(0, 900));
  assert.ok(card.text.includes('value="fv-1"'), "the hidden field carries the id the card showed");

  // Plain Approve: the unrecorded-change card comes back and Box sees no write.
  const plain = await approved(world, staged.id);
  assert.equal(plain.status, 409, plain.text.slice(0, 300));
  assert.ok(plain.text.includes(warning), plain.text.slice(0, 900));
  assert.equal(world.box.calls.filter((call) => /\/content$/.test(call.pathname)).length, 0, "no new version sent");
  assert.equal(store.readPendingRecord({ crowHome: home, id: staged.id }).record.state, "open");

  // "Replace anyway", bound to the id the card showed: exactly one write, and Crow records what it wrote.
  const forced = await post(world, `${reviewUrl(staged.id)}/approve`, { replace_anyway: "1", shown_version_id: "fv-1" });
  assert.equal(forced.status, 303, forced.text.slice(0, 300));
  const versions = world.box.calls.filter((call) => /\/content$/.test(call.pathname));
  assert.equal(versions.length, 1, "exactly one new version upload");
  assert.equal(store.readPendingRecord({ crowHome: home, id: staged.id }).record.state, "done");
  assert.equal(readSeenVersions({ crowHome: home }).files["900"].versionId, "fv-900-4", "the version Crow wrote is recorded");
});

test("a file Crow DID download still approves plainly: the recorded version is the sealed one", async () => {
  const home = await makeHome();
  await noteSeenVersion({ crowHome: home, fileId: "900", versionId: "fv-1", sha1: FILE().sha1, now: NOW });
  const world = await startWorld({ home, box: fakeBox({ files: { "900": FILE() } }) });
  const staged = await store.stagePendingWrite({
    crowHome: home, op: "new_version", target: { file_id: "900" }, bytes: Buffer.from("crow's version\n"),
    requestedBy: { kind: "owner", label: "Box tools" }, now: NOW, client: world.client,
  });
  assert.equal(staged.ok, true, JSON.stringify(staged));
  assert.equal(
    store.readPendingRecord({ crowHome: home, id: staged.id }).record.target.expected_version_id,
    "fv-1",
    "the version Crow last SAW is sealed",
  );
  assert.deepEqual(world.box.calls, [], "staging read nothing from Box: the ledger answered");

  const warning = COPY.en.unrecordedChange.replace("{file}", "Contract.docx");
  const card = await get(world, reviewUrl(staged.id));
  assert.equal(card.text.includes(warning), false, "no unrecorded warning for a file Crow downloaded");

  const res = await approved(world, staged.id);
  assert.equal(res.status, 303, res.text.slice(0, 300));
  assert.equal(world.box.calls.filter((call) => /\/content$/.test(call.pathname)).length, 1, "one write, on plain Approve");
  const page = await get(world, reviewUrl(staged.id));
  assert.ok(page.text.includes(COPY.en.done), page.text.slice(0, 900));
});

/* ---------------------- round 5: the owner-approved lines, rendered in the owner's language */

// The 12 failure reasons the approved table names, and the two other lines (the "someone" in a
// lock line, and the claim refusal). Both sides are written out VERBATIM here, as the owner
// approved them, so the test cannot follow a table back into itself.
const FAILURE_CODES = Object.freeze([
  "refused", "request_failed", "not_connected", "seal", "bytes", "missing", "invalid", "expired",
  "root", "not_found", "store", "read_back",
]);
const APPROVED_EN = Object.freeze({
  refused: "Box refused the save. Crow did not retry.",
  request_failed: "Box did not answer. Check it in Box.",
  not_connected: "Box is not connected. Crow did not save it.",
  seal: "That request could not be verified. Crow did not save it.",
  bytes: "The staged copy of that file is not the one that was approved. Crow did not save it.",
  missing: "The staged copy of that file is gone. Crow did not save it.",
  invalid: "That request could not be read. Crow did not save it.",
  expired: "That request expired. Crow did not save it.",
  root: "Crow does not write to the root folder. Nothing was saved.",
  not_found: "Crow could not find that in Box. Nothing was saved.",
  store: "Crow could not record what happened. Check it in Box.",
  read_back: "Box answered, but what Crow read back is different. Check it in Box.",
});
const APPROVED_ES = Object.freeze({
  refused: "Box rechazó el guardado. Crow no lo volvió a intentar.",
  request_failed: "Box no respondió. Revísalo en Box.",
  not_connected: "Box no está conectado. Crow no lo guardó.",
  seal: "No se pudo verificar esa solicitud. Crow no lo guardó.",
  bytes: "La copia preparada de ese archivo no es la que se aprobó. Crow no lo guardó.",
  missing: "La copia preparada de ese archivo ya no está. Crow no lo guardó.",
  invalid: "No se pudo leer esa solicitud. Crow no lo guardó.",
  expired: "Esa solicitud venció. Crow no lo guardó.",
  root: "Crow no escribe en la carpeta raíz. No se guardó nada.",
  not_found: "Crow no encontró eso en Box. No se guardó nada.",
  store: "Crow no pudo registrar lo que pasó. Revísalo en Box.",
  read_back: "Box respondió, pero lo que Crow leyó después es distinto. Revísalo en Box.",
});
const APPROVED_UNKNOWN_PERSON = Object.freeze({ en: "someone", es: "alguien" });
const APPROVED_CLAIM_REFUSED = Object.freeze({
  en: "Crow is already handling that request. Nothing was sent.",
  es: "Crow ya está atendiendo esa solicitud. No se envió nada.",
});
const OWNER_ONLY = Object.freeze({
  en: "Only the owner, signed in on this Crow, can do that.",
  es: "Solo el propietario, con la sesión iniciada en este Crow, puede hacer eso.",
});

/** The Spanish dashboard: the same session, with the login pages' language cookie. */
const SPANISH = Object.freeze({ token: null, headers: { cookie: "crow_session=session-a; crow_lang=es" } });
/** A POST that stays in Spanish: the cookie rides on the session token, the CSRF token is the session's. */
const spanishPost = () => ({ token: "session-a; crow_lang=es", csrf: csrfTokenFor("session-a") });

test("the failure lines and the two other lines are the approved i18n keys, EN and ES verbatim", () => {
  for (const code of FAILURE_CODES) {
    const entry = translations[`boxFiles.failure.${code}`];
    assert.ok(entry, `boxFiles.failure.${code} is missing from the i18n table`);
    assert.equal(entry.en, APPROVED_EN[code], `boxFiles.failure.${code} en`);
    assert.equal(entry.es, APPROVED_ES[code], `boxFiles.failure.${code} es`);
    // The exported constant is the English of the table, so a caller or a log line keeps working.
    assert.equal(BOX_PENDING_FAILURE_TEXT[code], APPROVED_EN[code], `BOX_PENDING_FAILURE_TEXT.${code}`);
  }
  assert.equal(translations["boxFiles.unknownPerson"]?.en, APPROVED_UNKNOWN_PERSON.en);
  assert.equal(translations["boxFiles.unknownPerson"]?.es, APPROVED_UNKNOWN_PERSON.es);
  assert.equal(BOX_PENDING_FAILURE_TEXT.unknown_person, APPROVED_UNKNOWN_PERSON.en, "the exported constant");
  assert.equal(translations["boxFiles.claimRefused"]?.en, APPROVED_CLAIM_REFUSED.en);
  assert.equal(translations["boxFiles.claimRefused"]?.es, APPROVED_CLAIM_REFUSED.es);
  assert.equal(store.BOX_PENDING_CLAIM_REFUSED_TEXT, APPROVED_CLAIM_REFUSED.en, "the exported constant");
  // The 403 body reuses the approved owner-only line, which is already in the table.
  assert.equal(t("fixit.flash.ownerOnly", "en"), OWNER_ONLY.en);
  assert.equal(t("fixit.flash.ownerOnly", "es"), OWNER_ONLY.es);
});

test("every failure reason shows its approved line: English by default, Spanish with the cookie", async () => {
  const home = await makeHome();
  const world = await startWorld({ home });
  for (const code of FAILURE_CODES) {
    const { id } = await stageUpload(home, { name: `${code}.txt` });
    const settled = await store.settlePendingRecord({ crowHome: home, id, state: "failed", code, now: NOW });
    assert.equal(settled.ok, true, `${code}: ${JSON.stringify(settled)}`);

    const english = await get(world, reviewUrl(id));
    assert.equal(english.status, 200);
    assert.ok(english.text.includes(APPROVED_EN[code]), `${code} (en) missing: ${english.text.slice(0, 700)}`);
    assert.equal(english.text.includes(APPROVED_ES[code]), false, `${code}: Spanish in the English card`);

    const spanish = await get(world, reviewUrl(id), SPANISH);
    assert.equal(spanish.status, 200);
    assert.ok(spanish.text.includes(APPROVED_ES[code]), `${code} (es) missing: ${spanish.text.slice(0, 700)}`);
    assert.equal(spanish.text.includes(APPROVED_EN[code]), false, `${code}: English in the Spanish card`);
    assert.match(spanish.text, /<html lang="es">/, `${code}: the page declares Spanish`);
  }
});

test("a request that is not there says the 'gone' line in the owner's language", async () => {
  const home = await makeHome();
  const world = await startWorld({ home });
  const missingId = "a".repeat(32);

  const english = await get(world, reviewUrl(missingId));
  assert.equal(english.status, 404);
  assert.ok(english.text.includes(APPROVED_EN.missing), english.text.slice(0, 500));

  const spanish = await get(world, reviewUrl(missingId), SPANISH);
  assert.equal(spanish.status, 404);
  assert.ok(spanish.text.includes(APPROVED_ES.missing), spanish.text.slice(0, 500));
});

test("the lock line names an unknown person in the owner's language", async () => {
  const home = await makeHome();
  const world = await startWorld({ home });
  const { id } = await stageUpload(home, { name: "locked.txt" });
  const settled = await store.settlePendingRecord({
    crowHome: home, id, state: "failed", code: "locked", file: "Contract.docx", name: null, now: NOW,
  });
  assert.equal(settled.ok, true, JSON.stringify(settled));

  const english = await get(world, reviewUrl(id));
  const enLine = COPY.en.locked.replace("{file}", "Contract.docx").replace("{name}", APPROVED_UNKNOWN_PERSON.en);
  assert.ok(english.text.includes(enLine), english.text.slice(0, 700));

  const spanish = await get(world, reviewUrl(id), SPANISH);
  const esLine = COPY.es.locked.replace("{file}", "Contract.docx").replace("{name}", APPROVED_UNKNOWN_PERSON.es);
  assert.ok(spanish.text.includes(esLine), spanish.text.slice(0, 700));
});

test("a claimed request is refused in the owner's language, on approve and on discard", async () => {
  const home = await makeHome();
  const { id } = await stageUpload(home);
  const world = await startWorld({ home });
  const claimed = store.claimPendingRecord({ crowHome: home, id });
  assert.equal(claimed.ok, true, claimed.reason);
  try {
    const english = await approved(world, id);
    assert.equal(english.status, 409, english.text.slice(0, 300));
    assert.ok(english.text.includes(APPROVED_CLAIM_REFUSED.en), english.text.slice(0, 400));

    const spanish = await approved(world, id, spanishPost());
    assert.equal(spanish.status, 409, spanish.text.slice(0, 300));
    assert.ok(spanish.text.includes(APPROVED_CLAIM_REFUSED.es), spanish.text.slice(0, 400));
    assert.equal(spanish.text.includes(APPROVED_CLAIM_REFUSED.en), false, "no English in the Spanish card");

    const enDiscard = await post(world, `${reviewUrl(id)}/discard`);
    assert.equal(enDiscard.status, 409);
    assert.ok(enDiscard.text.includes(APPROVED_CLAIM_REFUSED.en), enDiscard.text.slice(0, 400));

    const esDiscard = await post(world, `${reviewUrl(id)}/discard`, {}, spanishPost());
    assert.equal(esDiscard.status, 409);
    assert.ok(esDiscard.text.includes(APPROVED_CLAIM_REFUSED.es), esDiscard.text.slice(0, 400));
  } finally {
    store.releasePendingClaim({ crowHome: home, id, token: claimed.token });
  }
  assert.deepEqual(world.box.calls, [], "a claim refusal calls Box for nothing");
});

test("the 403 body is the approved owner-only line, in the owner's language", async () => {
  const home = await makeHome();
  const { id } = await stageUpload(home);
  const world = await startWorld({ home, ownerCheck: async () => false });

  const english = await get(world, BOX_FILES_PENDING_PATH);
  assert.equal(english.status, 403);
  assert.equal(english.text, OWNER_ONLY.en, "the plain-text 403 body is the table's line, verbatim");

  for (const path of [BOX_FILES_PENDING_PATH, reviewUrl(id)]) {
    const spanish = await get(world, path, SPANISH);
    assert.equal(spanish.status, 403);
    assert.equal(spanish.text, OWNER_ONLY.es, "the Spanish 403 body, verbatim");
  }
});

/* The AI-facing tool texts are read only by the AI: they stay English and unchanged. */
test("the AI-facing tool texts are still English and unchanged", async () => {
  const { BOX_PENDING_TOOL_TEXT } = await import("../servers/gateway/box-files/mcp.js");
  assert.equal(BOX_PENDING_TOOL_TEXT.root, "Crow does not write to the root folder. Choose a folder inside it.");
  assert.equal(
    BOX_PENDING_TOOL_TEXT.staged("/dashboard/box-files/pending/x"),
    "Nothing has been written to Box. The owner approves this at /dashboard/box-files/pending/x.",
  );
});