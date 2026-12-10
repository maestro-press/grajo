/**
 * Box files, phase 2c: the GUIDED setup page (Dashboard → Services → Box).
 *
 * Phase 1 printed three short step paragraphs. The guided page walks the owner through Box's own
 * Developer Console in five numbered steps, each with a "What you should see:" line, and it puts the
 * two values the owner has to hand to Box (the redirect URI, and later the saved Client ID for a
 * managed organisation) behind a Copy button.
 *
 * What this file pins:
 *   - every approved EN and ES guide sentence is on the page VERBATIM (the table below is the
 *     approval, typed out here, so a reworded i18n row fails). The approval's `**bold**` markers
 *     become <strong> on the page, never literal asterisks — Box's own UI words stay in English in
 *     both languages.
 *   - the page is still the phase-1 page around the guide: the approved intro, its notices, the
 *     Client ID / Client secret labels and the Save button are unchanged.
 *   - the CLIENT SECRET never reaches the page, and the managed-organisation box shows the saved
 *     Client ID and nothing else, only once a Client ID is saved.
 *   - the Copy buttons carry the EXACT redirect URI and Client ID, are the page's own inline script
 *     (no external script), swap their word to "Copied" for two seconds, and leave the value
 *     selectable so the page still works with JavaScript off.
 *   - the i18n table carries exactly these `boxFiles.guide.*` keys, with both languages.
 */
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, mkdirSync, mkdtempSync } from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { rmScratch } from "./helpers/safe-rm.js";

const root = mkdtempSync(join(tmpdir(), "box-files-guide-"));
after(() => rmScratch(root));

const { default: express } = await import("express");
const { boxFilesRouter, BOX_FILES_PATH, BOX_FILES_CALLBACK_PATH } = await import("../servers/gateway/routes/box-files.js");
const { createBoxFilesClient } = await import("../servers/gateway/box-files/client.js");
const { writeBoxFilesSecrets } = await import("../servers/gateway/box-files/secrets.js");
const { translations, SUPPORTED_LANGS } = await import("../servers/gateway/dashboard/shared/i18n.js");

const CONFIGURED = "https://crow.example.ts.net";
const CALLBACK = `${CONFIGURED}${BOX_FILES_CALLBACK_PATH}`;
const CLIENT_ID = "client-id-1";
const CLIENT_SECRET = "client-secret-SECRET-VALUE";

/* ------------------------------------------------------- the approved guide */

/**
 * The operator-approved guide copy, keyed without the `boxFiles.guide.` prefix — EN and ES verbatim
 * as approved. `**...**` is the approval's own bold marker (Box's UI words); the page renders it as
 * <strong>.
 */
const APPROVED = Object.freeze({
  "step1.title": { en: "A Box developer account", es: "Una cuenta de desarrollador de Box" },
  "step1.body": {
    en: "Sign in to the Box Developer Console with your usual Box account. If Box says you can't create apps, sign up for a free Box developer account with the same email.",
    es: "Inicia sesión en la Box Developer Console con tu cuenta de Box de siempre. Si Box dice que no puedes crear apps, regístrate gratis como desarrollador de Box con el mismo correo.",
  },
  "step1.see": { en: "The Developer Console, with a My Apps list.", es: "La Developer Console, con una lista My Apps." },
  "step2.title": { en: "Create the app", es: "Crea la app" },
  "step2.body": {
    en: 'Click **New App**, choose the app type for signing in as a user (OAuth 2.0), name it "Crow", and create it.',
    es: 'Haz clic en **New App**, elige el tipo de app para iniciar sesión como usuario (OAuth 2.0), ponle el nombre "Crow" y créala.',
  },
  "step2.see": { en: "Your new app's page, with tabs along the top.", es: "La página de tu nueva app, con pestañas arriba." },
  "step3.title": { en: "The redirect address", es: "La dirección de redirección" },
  "step3.body": {
    en: "Open the app's **Configuration** tab. Paste the address below into **OAuth 2.0 Redirect URI**. Under **Application Scopes**, tick \"Read all files and folders\" and \"Write all files and folders\", and leave the rest off. Save.",
    es: 'Abre la pestaña **Configuration** de la app. Pega la dirección de abajo en **OAuth 2.0 Redirect URI**. En **Application Scopes**, marca "Read all files and folders" y "Write all files and folders", y deja lo demás sin marcar. Guarda.',
  },
  "step3.see": { en: '"Changes saved" from Box.', es: '"Changes saved" de Box.' },
  "step4.title": { en: "The two codes", es: "Los dos códigos" },
  "step4.body": {
    en: "On the same tab, copy the **Client ID** and the **Client Secret** into the boxes below and press Save. They are the app's name tag and its password; Crow keeps them only on this machine.",
    es: "En la misma pestaña, copia el **Client ID** y el **Client Secret** en los recuadros de abajo y pulsa Guardar. Son la etiqueta con el nombre de la app y su contraseña; Crow los guarda solo en esta máquina.",
  },
  "step4.see": {
    en: '"The client ID and secret are saved." on this page.',
    es: '"El ID de cliente y el secreto están guardados." en esta página.',
  },
  "step5.title": { en: "Connect", es: "Conecta" },
  "step5.body": { en: "Press Connect Box and allow access on Box's page.", es: "Pulsa Conectar Box y permite el acceso en la página de Box." },
  "step5.see": { en: '"Connected as {name}." on this page.', es: '"Conectado como {name}." en esta página.' },
  seeLabel: { en: "What you should see:", es: "Lo que deberías ver:" },
  copy: { en: "Copy", es: "Copiar" },
  copied: { en: "Copied", es: "Copiado" },
  "admin.title": { en: "If your Box is managed by your organisation", es: "Si tu Box lo administra tu organización" },
  "admin.body": {
    en: "It usually works right away. If Box says the app is disabled by your administrator, send your Box admin this Client ID and ask them to enable the app under Admin Console > Apps > Custom Apps Manager (in newer consoles: Platform > Platform Apps > User Authentication Apps).",
    es: "Normalmente funciona enseguida. Si Box dice que el administrador desactivó la app, envía este Client ID al administrador de Box y pídele que active la app en Admin Console > Apps > Custom Apps Manager (en consolas más nuevas: Platform > Platform Apps > User Authentication Apps).",
  },
});

const guideKey = (name) => `boxFiles.guide.${name}`;
/** The approved sentence as the page must SHOW it: bold markers dropped (they become <strong>). */
const shown = (s) => String(s).replace(/\*\*/g, "");

/* ------------------------------------------------------------------ harness */

const servers = [];
let n = 0;

const ORIGINAL_ENV = { gateway: process.env.CROW_GATEWAY_URL, issuer: process.env.CROW_OAUTH_ISSUER_URL };
delete process.env.CROW_OAUTH_ISSUER_URL;
process.env.CROW_GATEWAY_URL = CONFIGURED;
after(() => {
  if (ORIGINAL_ENV.gateway === undefined) delete process.env.CROW_GATEWAY_URL;
  else process.env.CROW_GATEWAY_URL = ORIGINAL_ENV.gateway;
  if (ORIGINAL_ENV.issuer !== undefined) process.env.CROW_OAUTH_ISSUER_URL = ORIGINAL_ENV.issuer;
});

/** A fresh Crow home (secrets/ 0700), optionally carrying a saved app (no sign-in yet). */
async function makeHome({ clientId = null, clientSecret = null } = {}) {
  const home = join(root, `h${(n += 1)}`);
  mkdirSync(join(home, "secrets"), { recursive: true, mode: 0o700 });
  chmodSync(join(home, "secrets"), 0o700);
  if (clientId) await writeBoxFilesSecrets({ crowHome: home, secrets: { clientId, clientSecret } });
  return home;
}

/** One listening stand-in for the dashboard: the real box-files router, the owner checking out. */
async function startApp({ home }) {
  const lines = [];
  const client = createBoxFilesClient({
    crowHome: home,
    fetchImpl: async () => new Response("{}", { status: 500 }),
    now: () => 1_700_000_000_000,
    notify: async () => {},
    log: { warn: (l) => lines.push(String(l)), error: (l) => lines.push(String(l)) },
    recordSecrets: () => {},
    recordDisplaySecrets: () => {},
  });
  const app = express();
  app.use(express.urlencoded({ extended: false }));
  const dash = express.Router();
  dash.use(boxFilesRouter((req, _res, next) => {
    const m = /(?:^|;\s*)crow_session=([^;]+)/.exec(String(req.headers.cookie || ""));
    if (m) req.dashboardSession = m[1];
    next();
  }, {
    crowHome: home,
    openDb: () => ({ execute: async () => ({ rows: [] }), close() {} }),
    ownerCheck: async () => true,
    client,
    recordSecrets: () => {},
    recordDisplaySecrets: () => {},
    log: { warn: (l) => lines.push(String(l)), error: (l) => lines.push(String(l)) },
  }));
  app.use(dash);
  const server = await new Promise((resolve) => { const s = app.listen(0, "127.0.0.1", () => resolve(s)); });
  servers.push(server);
  return { server, port: server.address().port, lines };
}

after(() => { for (const s of servers) s.close(); });

/** One GET, as the owner: a dashboard session cookie, and (optionally) Spanish. */
function get(world, path, { lang = "en" } = {}) {
  const cookie = lang === "es" ? "crow_session=session-a; crow_lang=es" : "crow_session=session-a";
  return new Promise((resolve, reject) => {
    const req = http.request({
      host: "127.0.0.1", port: world.port, method: "GET", path, agent: false,
      headers: { host: `127.0.0.1:${world.port}`, cookie },
    }, (res) => {
      let text = "";
      res.on("data", (c) => { text += c; });
      res.on("end", () => resolve({ status: res.statusCode, headers: res.headers, text }));
    });
    req.on("error", reject);
    req.end();
  });
}

/** The text a person reads: no script/style bodies, no tags, entities decoded, spaces collapsed. */
function visibleText(html) {
  return String(html)
    .replace(/<script[\s\S]*?<\/script>/gi, " ")
    .replace(/<style[\s\S]*?<\/style>/gi, " ")
    .replace(/<[^>]+>/g, "")
    .replace(/&quot;/g, '"')
    .replace(/&#0?39;|&apos;/g, "'")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&amp;/g, "&")
    .replace(/\s+/g, " ")
    .trim();
}

/** The whole opening tag of the Copy button that carries `value`. */
function copyValueFor(html, value) {
  const v = String(value).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const m = new RegExp(`<button[^>]*class="copy"[^>]*data-copy="${v}"[^>]*>`).exec(html)
    || new RegExp(`<button[^>]*data-copy="${v}"[^>]*class="copy"[^>]*>`).exec(html);
  return m ? m[0] : null;
}

/* -------------------------------------------------------------------- tests */

test("the i18n table carries exactly the approved boxFiles.guide.* keys, in both languages", () => {
  const keys = Object.keys(translations).filter((k) => k.startsWith("boxFiles.guide."));
  const expected = Object.keys(APPROVED).map(guideKey).sort();
  assert.deepEqual([...new Set(keys)].sort(), expected, "the guide's keys are the approved ones, no more and no fewer");
  for (const name of Object.keys(APPROVED)) {
    const key = guideKey(name);
    for (const lang of SUPPORTED_LANGS) {
      assert.equal(translations[key][lang], APPROVED[name][lang], `${key} ${lang} is the approved sentence, verbatim`);
    }
    assert.notEqual(translations[key].en, translations[key].es, `${key}: an identical es is a missing translation`);
    const ph = (s) => (s.match(/\{[a-zA-Z0-9_]+\}/g) || []).sort().join(",");
    assert.equal(ph(translations[key].en), ph(translations[key].es), `${key}: placeholder sets match`);
  }
});

for (const lang of SUPPORTED_LANGS) {
  test(`the ${lang.toUpperCase()} page carries every approved guide sentence verbatim`, async () => {
    const world = await startApp({ home: await makeHome({ clientId: CLIENT_ID, clientSecret: CLIENT_SECRET }) });
    const page = await get(world, BOX_FILES_PATH, { lang });
    assert.equal(page.status, 200);
    const text = visibleText(page.text);
    for (const name of Object.keys(APPROVED)) {
      // "Copied" is the button's live state, not a sentence: it lives in the page's own script (the
      // test below reads it there), never in the page's text until someone copies.
      if (name === "copied") continue;
      const want = shown(APPROVED[name][lang]).replace("{name}", "…");
      assert.ok(text.includes(want), `${guideKey(name)} ${lang} is on the page: ${want}`);
    }
    assert.ok(page.text.includes(`"${APPROVED.copied[lang]}"`), `the ${lang} Copied word is in the page's script`);
    // Box's own UI words stay in English in both languages.
    for (const boxWord of ["New App", "Configuration", "OAuth 2.0 Redirect URI", "Application Scopes", "Client ID", "Client Secret"]) {
      assert.ok(text.includes(boxWord), `Box's own UI word "${boxWord}" reaches a ${lang} reader`);
    }
    // The approval's bold markers become <strong>, never literal asterisks.
    assert.ok(page.text.includes("<strong>New App</strong>"), "the bold marker is real emphasis");
    assert.equal(text.includes("**"), false, "no literal asterisks on the page");
    // The "What you should see:" label leads all five lines.
    assert.equal(text.split(shown(APPROVED.seeLabel[lang])).length - 1, 5, "five 'What you should see:' lines");
  });
}

test("the five steps are numbered in order, each with its control where the guide says", async () => {
  const world = await startApp({ home: await makeHome() });
  const page = await get(world, BOX_FILES_PATH);
  const html = page.text;
  const at = (needle) => {
    const i = html.indexOf(needle);
    assert.ok(i >= 0, `the page carries ${needle}`);
    return i;
  };
  const numbers = [1, 2, 3, 4, 5].map((n) => at(`<div class="step">${n}</div>`));
  for (let i = 1; i < numbers.length; i += 1) {
    assert.ok(numbers[i] > numbers[i - 1], `step ${i + 1} comes after step ${i}`);
  }
  const titles = ["step1.title", "step2.title", "step3.title", "step4.title", "step5.title"]
    .map((name) => at(`<h2 class="step-title">${shown(APPROVED[name].en)}</h2>`));
  for (let i = 1; i < titles.length; i += 1) assert.ok(titles[i] > titles[i - 1], `step ${i + 1}'s title follows step ${i}'s`);

  // Step 3: the redirect URI and its Copy button.
  const uri = at(CALLBACK);
  assert.ok(uri > titles[2] && uri < titles[3], "the redirect URI sits in step 3");
  assert.ok(at(`data-copy="${CALLBACK}"`) > titles[2] && at(`data-copy="${CALLBACK}"`) < titles[3], "its Copy button too");
  // Step 4: the existing credentials form, labels and Save button unchanged.
  for (const exact of ['<label for="box-client-id">Client ID</label>', '<label for="box-client-secret">Client secret</label>', '<button type="submit">Save</button>']) {
    assert.ok(html.includes(exact), `the credentials form is unchanged: ${exact}`);
    const i = at(exact);
    assert.ok(i > titles[3] && i < titles[4], `${exact} sits in step 4`);
  }
  // Step 5: the existing Connect Box button.
  assert.ok(at(">Connect Box</button>") > titles[4], "the Connect Box button sits in step 5");
});

test("the phase-1 page around the guide is unchanged", async () => {
  const world = await startApp({ home: await makeHome() });
  const txt = (html) => visibleText(html);
  const page = await get(world, BOX_FILES_PATH);
  assert.ok(txt(page.text).includes(translations["boxFiles.intro"].en), "the approved intro stays");
  assert.ok(txt(page.text).includes(translations["boxFiles.clientIdLabel"].en));
  assert.ok(txt(page.text).includes(translations["boxFiles.save"].en));
  // The phase-1 notices are still reachable by their fixed keys.
  const noAddress = await get(world, `${BOX_FILES_PATH}?boxError=no_address`);
  assert.ok(txt(noAddress.text).includes(translations["boxFiles.noAddress"].en), "the no-address notice stays");
  const saved = await get(world, `${BOX_FILES_PATH}?boxStatus=saved`);
  assert.ok(txt(saved.text).includes(translations["boxFiles.saved"].en), "the saved notice stays");
});

test("the client secret is never on the page, and the managed-organisation box shows the Client ID only", async () => {
  const fresh = await startApp({ home: await makeHome() });
  const noApp = await get(fresh, BOX_FILES_PATH);
  assert.equal(visibleText(noApp.text).includes(shown(APPROVED["admin.title"].en)), false, "no box before an app is saved");

  const world = await startApp({ home: await makeHome({ clientId: CLIENT_ID, clientSecret: CLIENT_SECRET }) });
  const page = await get(world, BOX_FILES_PATH);
  const text = visibleText(page.text);
  assert.ok(text.includes(shown(APPROVED["admin.title"].en)), "the box appears once a Client ID is saved");
  assert.ok(text.includes(shown(APPROVED["admin.body"].en)));
  assert.ok(text.includes(CLIENT_ID), "the saved Client ID is shown");
  assert.equal(page.text.includes(CLIENT_SECRET), false, "the secret is never on the page");
  assert.equal(text.includes(CLIENT_SECRET), false, "the secret is never in the page's text");
  assert.ok(page.text.includes('id="box-client-secret" name="client_secret" type="password" autocomplete="new-password" spellcheck="false" value=""'),
    "the secret field stays empty and says nothing about what is stored");
  // The box comes after the five steps.
  assert.ok(page.text.indexOf(shown(APPROVED["admin.title"].en)) > page.text.indexOf(shown(APPROVED["step5.body"].en)),
    "the managed-organisation box follows the guide");
});

test("the Copy buttons carry the exact redirect URI and Client ID, without an external script", async () => {
  const world = await startApp({ home: await makeHome({ clientId: CLIENT_ID, clientSecret: CLIENT_SECRET }) });
  const page = await get(world, BOX_FILES_PATH);
  const html = page.text;

  const uriButton = copyValueFor(html, CALLBACK);
  assert.ok(uriButton, `a Copy button carries the exact redirect URI ${CALLBACK}`);
  const idButton = copyValueFor(html, CLIENT_ID);
  assert.ok(idButton, `a Copy button carries the exact Client ID ${CLIENT_ID}`);
  assert.equal(copyValueFor(html, CLIENT_SECRET), null, "no Copy button ever carries the secret");

  // The value stays selectable text for a reader with JavaScript off; the button is hidden until the
  // page's own script can act on it.
  assert.ok(html.includes(`<code class="uri" id="box-redirect-uri">${CALLBACK}</code>`), "the redirect URI is selectable text");
  assert.ok(html.includes(`<code class="uri" id="box-admin-client-id">${CLIENT_ID}</code>`), "the Client ID is selectable text");
  for (const button of [uriButton, idButton]) {
    assert.match(button, /\bhidden\b/, "the Copy button is hidden until the script unhides it");
    assert.match(button, /class="copy"/);
  }
  assert.ok(html.includes(`<span class="copy-word"`), "the button carries the word, not only an icon");
  assert.ok(html.includes('aria-hidden="true"'), "the icon is decoration for a screen reader");

  // The page's own inline script: no external script, the word swaps to Copied for two seconds.
  assert.equal(/<script[^>]*\ssrc=/i.test(html), false, "no external script is loaded");
  const script = /<script>([\s\S]*?)<\/script>/.exec(html);
  assert.ok(script, "the page carries its own inline script");
  assert.ok(script[1].includes('"Copied"'), "the script knows the Copied word");
  assert.ok(script[1].includes('"Copy"'), "the script knows the Copy word");
  assert.match(script[1], /setTimeout\([^)]*2000\)/, "the word goes back after two seconds");
  assert.match(script[1], /navigator\.clipboard/, "the script copies through the clipboard API");
  assert.match(script[1], /getSelection|selectNodeContents/, "and selects the value when it cannot copy");
});

test("the Spanish page keeps the same controls, with Spanish words", async () => {
  const world = await startApp({ home: await makeHome({ clientId: CLIENT_ID, clientSecret: CLIENT_SECRET }) });
  const page = await get(world, BOX_FILES_PATH, { lang: "es" });
  const text = visibleText(page.text);
  assert.ok(page.text.includes('<label for="box-client-id">ID de cliente</label>'));
  assert.ok(page.text.includes('<label for="box-client-secret">Secreto de cliente</label>'));
  assert.ok(page.text.includes('<button type="submit">Guardar</button>'));
  assert.ok(text.includes(shown(APPROVED.copy.es)), "the Copy word is in Spanish");
  assert.ok(text.includes(shown(APPROVED["admin.title"].es)), "the managed-organisation box speaks Spanish too");
  assert.ok(page.text.includes(`data-copy="${CALLBACK}"`), "the Copy button still carries the exact URI");
  assert.equal(page.text.includes(CLIENT_SECRET), false, "the secret is never on the Spanish page");
});

/* ----------------------------------------------------- phase 2b: the address book */

// The Box page is where the owner keeps the list of people Crow may assign a task to or mention, so it
// carries the way there. The LINK's words are the address book's approved title (no new sentence).
test("the Box page links to the Box address book, in both languages", async () => {
  const world = await startApp({ home: await makeHome() });
  const page = await get(world, BOX_FILES_PATH);
  assert.ok(
    page.text.includes(`<a class="open" href="/dashboard/box-files/people">${translations["boxFiles.people.title"].en}</a>`),
    "the link and its approved words are on the page",
  );
  assert.ok(visibleText(page.text).includes(translations["boxFiles.people.title"].en));

  const spanish = await get(world, BOX_FILES_PATH, { lang: "es" });
  assert.ok(visibleText(spanish.text).includes(translations["boxFiles.people.title"].es), "and in Spanish");
  assert.ok(spanish.text.includes('href="/dashboard/box-files/people"'), "the link is the same in both languages");
});

/* ----------------------------------------- phase 4: the waiting list, and a failed page */

// The Box page is also where the owner is told a Box change is waiting, so it carries the way to the
// review list beside the address book's link. The words are approved EN/ES and live in one i18n key.
const PENDING_LINK = Object.freeze({
  en: "Changes waiting for you",
  es: "Cambios esperando tu aprobación",
});

test("the Box page links to the changes waiting list, in both languages", async () => {
  const { BOX_PENDING_REVIEW_PATH } = await import("../servers/gateway/box-files/pending-store.js");
  assert.equal(BOX_PENDING_REVIEW_PATH, "/dashboard/box-files/pending", "the existing path constant");
  const world = await startApp({ home: await makeHome() });

  for (const lang of ["en", "es"]) {
    const page = await get(world, BOX_FILES_PATH, { lang });
    assert.equal(page.status, 200);
    assert.ok(
      page.text.includes(`<a class="open" href="/dashboard/box-files/pending">${PENDING_LINK[lang]}</a>`),
      `${lang}: the link and its approved words are on the page`,
    );
    assert.ok(visibleText(page.text).includes(PENDING_LINK[lang]), `${lang}: a reader sees the words`);
    assert.ok(page.text.includes('href="/dashboard/box-files/pending"'), `${lang}: the href is the review list`);
    assert.equal(translations["boxFiles.pending.title"][lang], PENDING_LINK[lang], `${lang}: read from the i18n key`);
  }
  // It sits with the address book's link, above the guide, not buried in a step.
  const html = (await get(world, BOX_FILES_PATH)).text;
  const people = html.indexOf('href="/dashboard/box-files/people"');
  const pending = html.indexOf('href="/dashboard/box-files/pending"');
  assert.ok(people > 0 && pending > 0);
  assert.ok(Math.abs(people - pending) < 200, "the two links are placed together");
});

// Phase 4: the plain-text 500 a failed draw answers is the approved EN/ES line, not invented words.
const PAGE_ERROR = Object.freeze({
  en: "Crow could not show the Box page. Try again.",
  es: "Crow no pudo mostrar la página de Box. Vuelve a intentarlo.",
});

/** The setup page's router, with a client whose `status()` throws (the renderer fails). */
async function startBrokenApp({ home }) {
  const lines = [];
  const app = express();
  app.use(express.urlencoded({ extended: false }));
  const dash = express.Router();
  dash.use(boxFilesRouter((req, _res, next) => {
    const m = /(?:^|;\s*)crow_session=([^;]+)/.exec(String(req.headers.cookie || ""));
    if (m) req.dashboardSession = m[1];
    next();
  }, {
    crowHome: home,
    openDb: () => ({ execute: async () => ({ rows: [] }), close() {} }),
    ownerCheck: async () => true,
    client: { status() { throw new Error("renderer failed"); } },
    recordSecrets: () => {},
    recordDisplaySecrets: () => {},
    log: { warn: (l) => lines.push(String(l)), error: (l) => lines.push(String(l)) },
  }));
  app.use(dash);
  const server = await new Promise((resolve) => { const s = app.listen(0, "127.0.0.1", () => resolve(s)); });
  servers.push(server);
  return { server, port: server.address().port, lines };
}

test("a Box page that cannot be drawn answers the approved line, in the owner's language", async () => {
  const world = await startBrokenApp({ home: await makeHome() });
  for (const lang of ["en", "es"]) {
    const res = await get(world, BOX_FILES_PATH, { lang });
    assert.equal(res.status, 500);
    assert.equal(res.text, PAGE_ERROR[lang], `${lang}: the approved page-error line, verbatim`);
    assert.equal(translations["boxFiles.pageError"][lang], PAGE_ERROR[lang], `${lang}: read from the i18n key`);
    assert.equal(res.text.includes("could not draw"), false, "the old invented sentence is gone");
  }
  assert.ok(world.lines.some((line) => line.startsWith("[box-files]")), "the failure is still logged");
});