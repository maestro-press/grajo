/**
 * Report setup P1, part 2: the report page itself — the schedule picker, the Remove area, and what a
 * preview and a go-live press say.
 *
 * Two harnesses in one file, the same two the existing Reports page tests use:
 *   - the page markup (`html.js`) from views this file builds by hand, for every cron shape the picker
 *     is supposed to stand for and for the ones it is not;
 *   - the page's own client (`client.js`) in linkedom + node:vm with fetch stubbed, for the picker's
 *     cron building, the Remove confirm and the go-live answers.
 *
 * Nothing here touches ~/.crow, and no request leaves this machine.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import vm from "node:vm";
import { parseHTML } from "linkedom";

const { projectReportPageHtml } = await import("../servers/gateway/dashboard/panels/project-reports/html.js");
const { projectReportsClientJs, projectReportsDataScript } = await import("../servers/gateway/dashboard/panels/project-reports/client.js");
const { translations, t } = await import("../servers/gateway/dashboard/shared/i18n.js");
const { describeCron } = await import("../servers/shared/schedule-words.js");
const { cronToSchedule } = await import("../servers/shared/report-schedule.js");

const REPO = new URL("..", import.meta.url).pathname;
const PROJECT = { id: 1, slug: "garden", name: "Garden" };
const REPORT_ID = "rpt-0000000000000001";
const PREVIEW_RUN = "rrn-0000000000000001";
const SENDER = "ma-0000000000000001";
const ZONE = "America/Chicago";

/** The owner's report page, from a view this file can shape freely. */
function reportView(over = {}) {
  return {
    project: PROJECT,
    owner: true,
    report: {
      id: REPORT_ID, title: "Weekly listings", status: "draft", live: false, pauseReason: null,
      nextRunText: null,
      schedule: { cron: "0 9 * * 1", tz: ZONE, nextRunText: null, nextRuns: [] },
      instanceZone: ZONE,
      deliveryMode: "email_link", commentTierDefault: "c", commentVisibility: "own",
      commentWindowRuns: 4, aiCommentary: false, recipe: [], sender: null, senderAccountId: SENDER,
      senderOptions: [], recipients: [], steps: [], hosts: [], preview: null, previewFailure: null,
      pending: null, runs: [],
      ...over,
    },
  };
}

const page = (over = {}, lang = "en") => projectReportPageHtml(reportView(over), lang);

/** The schedule section of a page body (from its heading to the end of the section). */
function scheduleSectionOf(html) {
  const start = html.indexOf('<section class="rp-section" id="schedule">');
  assert.ok(start > 0, "the page has a schedule section");
  return html.slice(start, html.indexOf("</section>", start) + "</section>".length);
}

/** The schedule form alone. */
function scheduleFormOf(html) {
  const start = html.indexOf('<form class="rp-form" method="post" data-rp-schedule');
  assert.ok(start > 0, "the schedule form is on the page");
  return html.slice(start, html.indexOf("</form>", start) + "</form>".length);
}

/** The Remove section of a page body, or "". */
function removeSectionOf(html) {
  const start = html.indexOf('<section class="rp-section" id="remove">');
  if (start < 0) return "";
  return html.slice(start, html.indexOf("</section>", start) + "</section>".length);
}

/* ------------------------------------------------------------------- the picker */

/** Every shape the picker must render, and the one form each stored cron stands for. */
const PICKER_CASES = [
  { cron: "0 9 * * *", every: "day", days: [], time: "09:00" },
  { cron: "30 18 * * 1-5", every: "weekdays", days: [], time: "18:30" },
  { cron: "0 9 * * 1", every: "week", days: ["mon"], time: "09:00" },
  { cron: "0 7 * * 1,3,5", every: "week", days: ["mon", "wed", "fri"], time: "07:00" },
  { cron: "0 10 * * 0,6", every: "week", days: ["sun", "sat"], time: "10:00" },
  { cron: "0 13 15 * *", every: "month", days: [], time: "13:00", dayOfMonth: 15 },
  { cron: "0 0 1 * *", every: "month", days: [], time: "00:00", dayOfMonth: 1 },
];

test("the picker renders each form for the cron that stands for it", () => {
  for (const row of PICKER_CASES) {
    const html = page({ schedule: { cron: row.cron, tz: ZONE, nextRunText: null, nextRuns: [] } });
    const form = scheduleFormOf(html);
    const label = row.cron;
    assert.match(form, new RegExp(`<option value="${row.every}" selected>`), `${label}: ${row.every} is chosen`);
    const selectedOptions = (form.match(/<option value="[a-z]+" selected>/g) || []);
    assert.equal(selectedOptions.length, 1, `${label}: exactly one repeat is chosen`);
    for (const day of ["mon", "tue", "wed", "thu", "fri", "sat", "sun"]) {
      const checked = row.days.includes(day);
      assert.equal(form.includes(`data-rp-day="${day}"${checked ? " checked" : ""}>`), true,
        `${label}: ${day} is ${checked ? "" : "not "}checked`);
    }
    // The days are only shown for a week, the day of the month only for a month.
    assert.equal(/data-rp-days hidden/.test(form), row.every !== "week", `${label}: the day boxes`);
    assert.equal(/data-rp-dom-row hidden/.test(form), row.every !== "month", `${label}: the day of the month`);
    assert.match(form, new RegExp(`data-rp-time value="${row.time}"`), `${label}: the time`);
    if (row.every === "month") {
      assert.match(form, new RegExp(`data-rp-dom value="${row.dayOfMonth}"`), `${label}: the day of the month`);
    }
    // The Advanced fold holds the very cron that was stored.
    assert.match(form, new RegExp(`data-rp-cron value="${row.cron.replace(/[*]/g, "\\*")}"`), `${label}: the cron field`);
    assert.ok(!form.includes("data-rp-advanced open"), `${label}: Advanced stays closed`);
    // The page says the schedule in words, from the same module the bot Schedule page uses.
    const words = describeCron(row.cron, "en");
    assert.ok(words, `${label}: it has words`);
    assert.ok(scheduleSectionOf(html).includes(escapeOf(words)), `${label}: the words are on the page`);
    assert.ok(!scheduleSectionOf(html).includes("Custom schedule:"), `${label}: not a custom schedule`);
  }
});

test("a cron the picker cannot express reads as Custom schedule, editable under Advanced", () => {
  const cron = "*/15 * * * *";
  const html = page({ schedule: { cron, tz: ZONE, nextRunText: null, nextRuns: [] } });
  const section = scheduleSectionOf(html);
  const form = scheduleFormOf(html);
  assert.ok(section.includes(`Custom schedule: ${cron}`), "the page names the cron it cannot express");
  assert.match(form, /<option value="custom" selected>/, "the picker says Custom");
  assert.match(form, /data-rp-advanced open/, "Advanced is open, where the cron is edited");
  assert.match(form, /data-rp-cron value="\*\/15 \* \* \* \*"/, "the stored cron is the field's value");
  // The day boxes and the day of the month are not offered for a custom schedule.
  assert.match(form, /data-rp-days hidden/);
  assert.match(form, /data-rp-dom-row hidden/);
  // And such a report still shows its next three runs, because the cron is real even if it is not a
  // shape the picker offers.
  assert.ok(section.includes(t("projectReports.schedule.nextRuns", "en")), "the next runs are still shown");
});

test("a report with no schedule opens the picker on a schedule that already works", () => {
  const html = page({ schedule: null, instanceZone: "Europe/Madrid" });
  const form = scheduleFormOf(html);
  assert.match(form, /<option value="day" selected>/, "every day");
  assert.match(form, /data-rp-time value="09:00"/, "at nine");
  // The cron field is filled with the cron those defaults make, so Save works with nothing touched.
  assert.match(form, /data-rp-cron value="0 9 \* \* \*"/);
  // The zone starts at the instance's own zone.
  const start = form.indexOf("data-rp-tz-list");
  const menu = form.slice(form.lastIndexOf("<select", start), form.indexOf("</select>", start));
  assert.match(menu, /<option value="Europe\/Madrid" selected>Madrid<\/option>/);
  // No words and no next runs: there is no schedule to word yet.
  const section = scheduleSectionOf(html);
  assert.ok(section.includes("No schedule yet."), "the report says it has none");
  assert.ok(!section.includes("Custom schedule:"), "and never calls that a custom schedule");
  assert.ok(!section.includes(t("projectReports.schedule.nextRuns", "en")), "no next runs for no schedule");
});

test("the next three runs are on the page, in the schedule's own zone", () => {
  const runs = [
    { iso: "2026-11-02T09:00:00.000Z", text: "Nov 2, 2026, 3:00 AM CST" },
    { iso: "2026-11-09T09:00:00.000Z", text: "Nov 9, 2026, 3:00 AM CST" },
    { iso: "2026-11-16T09:00:00.000Z", text: "Nov 16, 2026, 3:00 AM CST" },
  ];
  const html = page({ schedule: { cron: "0 9 * * 1", tz: ZONE, nextRunText: null, nextRuns: runs } });
  const section = scheduleSectionOf(html);
  assert.ok(section.includes(t("projectReports.schedule.nextRuns", "en")));
  assert.equal((section.match(/class="rp-next-run"/g) || []).length, 3, "three runs");
  for (const run of runs) assert.ok(section.includes(`<time datetime="${run.iso}">${run.text}</time>`), run.text);
});

test("the zone menu is a list of city names, never a typed field", () => {
  const form = scheduleFormOf(page());
  const start = form.indexOf("data-rp-tz-list");
  const menu = form.slice(form.lastIndexOf("<select", start), form.indexOf("</select>", start) + "</select>".length);
  assert.match(menu, /^<select class="rp-input" data-rp-tz-list/);
  assert.ok(menu.includes(">Madrid<"), "a city name");
  assert.ok(menu.includes('value="Europe/Madrid"'), "with the zone as the value");
  assert.ok(menu.includes(">New York<"), "underscores are not shown to a person");
  assert.ok(menu.includes(">UTC<"));
  assert.match(menu, /<option value="America\/Chicago" selected>Chicago<\/option>/, "the report's own zone is chosen");
  // The instance zone is offered even when it is not one of the well-known places.
  const unusual = scheduleFormOf(page({
    schedule: { cron: "0 9 * * 1", tz: "", nextRunText: null, nextRuns: [] }, instanceZone: "America/Indiana/Knox",
  }));
  assert.ok(unusual.includes('value="America/Indiana/Knox"'), "an unusual instance zone is still there to pick");
  // The two Advanced text fields are the only typed zone and cron.
  assert.equal((form.match(/data-rp-cron/g) || []).length, 1);
  assert.equal((form.match(/data-rp-tz[ >]/g) || []).length, 1, "one typed zone field, inside Advanced");
  assert.ok(form.indexOf("data-rp-tz-list") < form.indexOf("data-rp-advanced"));
});

test("a live report's picker says a change pauses it, above the Save button", () => {
  const html = page({ status: "live", live: true });
  const form = scheduleFormOf(html);
  const warning = t("projectReports.schedule.liveWarning", "en");
  assert.ok(form.includes(warning), "the warning is in the form");
  assert.ok(form.indexOf("data-rp-schedule-live") < form.indexOf('type="submit"'), "and above Save");
  // A draft says nothing about a pause.
  assert.ok(!scheduleFormOf(page()).includes(warning), "a draft does not warn");
  assert.ok(!scheduleFormOf(page()).includes("data-rp-schedule-live"));
  // ... and the Spanish page says it in Spanish.
  const es = scheduleFormOf(page({ status: "live", live: true }, "es"));
  assert.ok(es.includes(t("projectReports.schedule.liveWarning", "es")));
  assert.ok(!es.includes(warning), "no English line on the Spanish page");
});

/* ------------------------------------------------------------------- the client */

const CLIENT_HTML = projectReportsClientJs();
const CLIENT_JS = CLIENT_HTML.slice(CLIENT_HTML.indexOf("<script>") + "<script>".length, CLIENT_HTML.lastIndexOf("</script>"));

/** A sessionStorage stand-in: the three methods the client uses, over a plain map. */
function memoryStorage(initial = {}) {
  const map = new Map(Object.entries(initial));
  return {
    getItem: (key) => (map.has(key) ? map.get(key) : null),
    setItem: (key, value) => { map.set(key, String(value)); },
    removeItem: (key) => { map.delete(key); },
    get: (key) => (map.has(key) ? map.get(key) : null),
  };
}

function boot({ over = {}, lang = "en", fetchImpl, storage = null } = {}) {
  const view = reportView(over);
  const html = projectReportPageHtml(view, lang) + projectReportsDataScript(view, lang);
  const { window, document } = parseHTML(`<html><body class="shell"><main>${html}</main></body></html>`);
  const calls = [];
  let reloads = 0;
  const location = {
    href: "https://crow.example.ts.net/dashboard/project/garden/reports/" + REPORT_ID,
    reload() { reloads++; },
  };
  window.location = location;
  window.crowCsrf = () => "csrf-abc";
  const asked = [];
  window.confirm = (text) => { asked.push(text); return true; };
  const fetchStub = (url, init = {}) => {
    calls.push({ url: String(url), method: init.method, headers: init.headers || {}, body: init.body ?? null });
    const answer = fetchImpl ? fetchImpl(String(url), init) : { status: 200, body: {} };
    if (answer instanceof Error) return Promise.reject(answer);
    return Promise.resolve({
      status: answer.status,
      ok: answer.status >= 200 && answer.status < 300,
      json: () => (answer.body === undefined ? Promise.reject(new Error("no json")) : Promise.resolve(answer.body)),
    });
  };
  const ctx = vm.createContext({
    window, document, location, fetch: fetchStub, URL, confirm: window.confirm,
    console: { log() {}, warn() {}, error() {} },
  });
  if (storage) ctx.sessionStorage = storage;
  vm.runInContext(CLIENT_JS, ctx);
  const click = (el) => el.dispatchEvent(new window.Event("click", { bubbles: true }));
  const change = (el) => el.dispatchEvent(new window.Event("change", { bubbles: true }));
  const submit = (form) => form.dispatchEvent(new window.Event("submit", { bubbles: true, cancelable: true }));
  const settle = async () => { for (let i = 0; i < 8; i++) await new Promise((r) => setImmediate(r)); };
  return { window, document, click, change, submit, settle, calls, asked, reloads: () => reloads, location };
}

/** Move a menu to another value. linkedom's select has no value setter, so the option moves instead. */
function chooseMenu(menu, value) {
  for (const option of menu.querySelectorAll("option")) option.selected = false;
  const chosen = menu.querySelector(`option[value="${value}"]`);
  assert.ok(chosen, `the menu offers ${value}`);
  chosen.setAttribute("selected", "");
  return menu;
}

/** Set a checkbox the way a browser would report it. */
function setBox(box, on) { box.checked = on; return box; }

/** The schedule form of a booted page. */
function scheduleForm(s) {
  const form = s.document.querySelector("[data-rp-schedule]");
  assert.ok(form, "the schedule form is on the page");
  return form;
}

test("the picker writes the cron of the form the owner picked, and the save sends it", async () => {
  const cases = [
    { every: "day", time: "08:15", cron: "15 8 * * *" },
    { every: "weekdays", time: "18:30", cron: "30 18 * * 1-5" },
    { every: "week", days: ["mon", "wed", "fri"], time: "07:00", cron: "0 7 * * 1,3,5" },
    { every: "week", days: ["sun"], time: "23:59", cron: "59 23 * * 0" },
    { every: "month", dayOfMonth: 15, time: "13:00", cron: "0 13 15 * *" },
  ];
  for (const row of cases) {
    const s = boot({ fetchImpl: () => ({ status: 200, body: { report: {} } }) });
    const form = scheduleForm(s);
    form.querySelector("[data-rp-time]").value = row.time;
    if (row.every === "month") form.querySelector("[data-rp-dom]").value = String(row.dayOfMonth);
    if (row.every === "week") {
      for (const box of form.querySelectorAll("[data-rp-day]")) {
        setBox(box, row.days.includes(box.getAttribute("data-rp-day")));
      }
    }
    chooseMenu(form.querySelector("[data-rp-every]"), row.every);
    s.change(form.querySelector("[data-rp-every]"));
    assert.equal(form.querySelector("[data-rp-cron]").value, row.cron, `${row.every}: the cron field follows the picker`);
    chooseMenu(form.querySelector("[data-rp-tz-list]"), "Europe/Madrid");
    s.change(form.querySelector("[data-rp-tz-list]"));
    assert.equal(form.querySelector("[data-rp-tz]").value, "Europe/Madrid", "the Advanced zone follows the menu");
    s.submit(form);
    await s.settle();
    assert.equal(s.calls.length, 1, `${row.every}: one save`);
    assert.equal(s.calls[0].method, "PUT");
    assert.equal(s.calls[0].url, `/dashboard/api/reports/${REPORT_ID}/schedule`);
    assert.equal(s.calls[0].headers["X-Crow-Csrf"], "csrf-abc");
    assert.deepEqual(JSON.parse(s.calls[0].body), { cron: row.cron, tz: "Europe/Madrid" }, `${row.every}: stored cron and zone`);
    assert.equal(s.reloads(), 1, "a schedule that saved re-renders the page");
  }
});

test("a form nobody touched saves exactly what it rendered", async () => {
  // The Advanced fields are the source of truth: a cron typed there is never recomputed from the picker
  // unless the owner actually moved a picker control.
  const s = boot({ fetchImpl: () => ({ status: 200, body: { report: {} } }) });
  const form = scheduleForm(s);
  form.querySelector("[data-rp-cron]").value = "30 7 * * 2";
  form.querySelector("[data-rp-tz]").value = "Europe/Madrid";
  s.submit(form);
  await s.settle();
  assert.deepEqual(JSON.parse(s.calls[0].body), { cron: "30 7 * * 2", tz: "Europe/Madrid" });
});

test("a picker state that makes no schedule sends nothing and says what to fix", async () => {
  const s = boot();
  const form = scheduleForm(s);
  chooseMenu(form.querySelector("[data-rp-every]"), "week");
  for (const box of form.querySelectorAll("[data-rp-day]")) setBox(box, false);
  s.change(form.querySelector("[data-rp-every]"));
  s.submit(form);
  await s.settle();
  assert.equal(s.calls.length, 0, "nothing was sent");
  assert.equal(
    form.querySelector("[data-rp-schedule-result]").textContent,
    t("projectReports.schedule.pickDay", "en"),
    "the picker's own sentence",
  );

  const other = boot();
  const otherForm = scheduleForm(other);
  otherForm.querySelector("[data-rp-time]").value = "";
  other.change(otherForm.querySelector("[data-rp-time]"));
  other.submit(otherForm);
  await other.settle();
  assert.equal(other.calls.length, 0);
  assert.equal(otherForm.querySelector("[data-rp-schedule-result]").textContent, t("projectReports.schedule.badTime", "en"));
});

test("picking a custom schedule leaves the typed cron alone and opens Advanced", async () => {
  const s = boot({ over: { schedule: { cron: "*/15 * * * *", tz: ZONE, nextRunText: null, nextRuns: [] } } });
  const form = scheduleForm(s);
  chooseMenu(form.querySelector("[data-rp-every]"), "custom");
  s.change(form.querySelector("[data-rp-every]"));
  assert.equal(form.querySelector("[data-rp-cron]").value, "*/15 * * * *", "the typed cron is untouched");
  assert.ok(form.querySelector("[data-rp-advanced]").hasAttribute("open"), "Advanced is opened for the owner");
  assert.ok(form.querySelector("[data-rp-time-row]").hasAttribute("hidden"), "the time is not asked for");
  s.submit(form);
  await s.settle();
  assert.deepEqual(JSON.parse(s.calls[0].body), { cron: "*/15 * * * *", tz: ZONE });
});

/* ------------------------------------------------------------------- removing */

test("only the owner sees the Remove area, and a live report says Pause it first", () => {
  const owner = page();
  const section = removeSectionOf(owner);
  assert.ok(section, "the owner's page has it");
  assert.ok(section.includes(t("projectReports.section.remove", "en")));
  assert.match(section, /data-rp-action="delete" data-rp-report="rpt-0000000000000001" data-rp-title="Weekly listings"/);
  assert.ok(section.includes(t("projectReports.delete.button", "en")));

  // A live report cannot be removed from here: the words stand where the button would be.
  const live = removeSectionOf(page({ status: "live", live: true }));
  assert.ok(live.includes(t("projectReports.delete.pauseFirst", "en")), "Pause it first");
  assert.ok(!live.includes('data-rp-action="delete"'), "no delete button on a live report");
  assert.ok(live.includes(t("projectReports.delete.pauseFirstHint", "en")));

  // A reader's page carries none of it.
  const reader = projectReportPageHtml({ project: PROJECT, owner: false, report: reportView().report }, "en");
  assert.ok(!reader.includes('id="remove"'), "no Remove area for a reader");
  assert.ok(!reader.includes("data-rp-action="));
  assert.ok(!reader.includes(t("projectReports.delete.button", "en")));
});

test("removing asks first, naming the report, then deletes and goes back to the list", async () => {
  const s = boot({ fetchImpl: () => ({ status: 200, body: { ok: true, artifactId: "art-1" } }) });
  const btn = s.document.querySelector('[data-rp-action="delete"]');
  assert.ok(btn, "the Remove button is on the page");
  s.click(btn);
  await s.settle();
  assert.equal(s.asked.length, 1, "one confirmation");
  assert.ok(s.asked[0].includes("Weekly listings"), "it names the report");
  assert.ok(s.asked[0].includes("saved versions and share links stop working"), "and says what stops working");
  assert.equal(s.calls.length, 1);
  assert.equal(s.calls[0].method, "DELETE");
  assert.equal(s.calls[0].url, `/dashboard/api/reports/${REPORT_ID}`);
  assert.equal(s.calls[0].headers["X-Crow-Csrf"], "csrf-abc");
  assert.equal(s.location.href, "/dashboard/project/garden/reports", "the page goes back to the list");
});

test("a declined Remove confirmation deletes nothing", async () => {
  const s = boot({ fetchImpl: () => ({ status: 200, body: {} }) });
  s.window.confirm = () => false;
  s.click(s.document.querySelector('[data-rp-action="delete"]'));
  await s.settle();
  assert.equal(s.calls.length, 0);
  assert.equal(s.reloads(), 0);
});

test("a delete refused for a report that is already gone says so", async () => {
  const s = boot({ fetchImpl: () => ({ status: 404, body: { error: "not_found", message: "Not found." } }) });
  s.click(s.document.querySelector('[data-rp-action="delete"]'));
  await s.settle();
  const line = s.document.querySelector("[data-rp-delete-status]");
  assert.equal(line.textContent, t("projectReports.delete.gone", "en"));
  assert.ok(line.classList.contains("rp-status--error"));
  assert.equal(s.location.href, "https://crow.example.ts.net/dashboard/project/garden/reports/" + REPORT_ID,
    "the page stays");
});

/* ------------------------------------------------------------ previews and go-live */

test("an empty preview says it can still go live, and the go-live is offered", () => {
  const html = page({ preview: { runId: PREVIEW_RUN, status: "empty" } });
  assert.ok(html.includes(t("projectReports.preview.empty", "en")), "the sentence is on the page");
  assert.match(html, new RegExp(`data-rp-preview="${PREVIEW_RUN}"`), "the empty preview is the usable one");
  assert.match(html, /data-rp-action="go-live"/, "and a draft can go live with it");
  assert.ok(!html.includes("data-rp-preview-failed"));
  // An ok preview says nothing extra.
  const ok = page({ preview: { runId: PREVIEW_RUN, status: "ok" } });
  assert.ok(!ok.includes(t("projectReports.preview.empty", "en")));
  assert.ok(!ok.includes(t("projectReports.preview.failed", "en")));
});

test("a failed preview says why and offers Check the sources", () => {
  const html = page({
    preview: null,
    previewFailure: { code: "sources", text: "Couldn't reach https://example.com/items.xml." },
  });
  assert.ok(html.includes(t("projectReports.preview.failedSources", "en")), "the reason, in the page's words");
  assert.ok(html.includes("Couldn"), "and the run's own line");
  assert.match(html, /<a class="rp-btn" href="#recipe">Check the sources<\/a>/, "the way to them");
  assert.ok(html.includes('data-rp-preview-failed="1"'), "the page knows its preview failed");
  assert.ok(!html.includes(`data-rp-preview="${PREVIEW_RUN}"`), "a failed preview is not one to go live with");
  // A run that never got going says that instead.
  const run = page({ previewFailure: { code: "run_failed", text: null } });
  assert.ok(run.includes(t("projectReports.preview.failed", "en")));
  assert.ok(!run.includes(t("projectReports.preview.failedSources", "en")));
  // A reader's page carries neither.
  const reader = projectReportPageHtml({ project: PROJECT, owner: false, report: reportView({ previewFailure: { code: "sources", text: "x" } }).report }, "en");
  assert.ok(!reader.includes(t("projectReports.preview.failedSources", "en")));
});

test("a report with no schedule shows Set a schedule first, with a link to the picker", () => {
  const html = page({ schedule: null });
  assert.ok(html.includes(t("projectReports.schedule.first", "en")), "the words");
  assert.match(html, /<a class="rp-btn rp-need-schedule" href="#schedule" data-rp-need-schedule="1">Set a schedule first<\/a>/,
    "an anchor to the picker");
  assert.match(html, /data-rp-action="go-live"/, "the go-live control is still the owner's");
  // A report that has a schedule says nothing about needing one.
  assert.ok(!page().includes("data-rp-need-schedule"));
  // Nor does a dashboard, which is never scheduled.
  assert.ok(!page({ schedule: null, deliveryMode: "dashboard" }).includes("data-rp-need-schedule"));
  // A reader's page carries no control at all.
  const reader = projectReportPageHtml({ project: PROJECT, owner: false, report: reportView({ schedule: null }).report }, "en");
  assert.ok(!reader.includes(t("projectReports.schedule.first", "en")));
});

test("a go-live with no schedule says Set a schedule first, and sends nothing", async () => {
  const s = boot({ over: { schedule: null }, fetchImpl: () => ({ status: 200, body: {} }) });
  s.click(s.document.querySelector('[data-rp-action="go-live"]'));
  await s.settle();
  assert.equal(s.calls.length, 0, "nothing was sent");
  assert.equal(s.document.querySelector("[data-rp-status]").textContent, t("projectReports.goLive.noSchedule", "en"));
  assert.ok(s.document.querySelector("[data-rp-status]").classList.contains("rp-status--error"));
});

test("a go-live with no preview says which tap comes first, and never starts one", async () => {
  const s = boot({ fetchImpl: () => ({ status: 200, body: {} }) });
  s.click(s.document.querySelector('[data-rp-action="go-live"]'));
  await s.settle();
  assert.equal(s.calls.length, 0, "no preview was started, and no go-live was sent");
  assert.equal(s.document.querySelector("[data-rp-status]").textContent, t("projectReports.goLive.previewMissing", "en"));
  // With a failed preview on the page it says that instead.
  const failed = boot({ over: { previewFailure: { code: "sources", text: "x" } } });
  failed.click(failed.document.querySelector('[data-rp-action="go-live"]'));
  await failed.settle();
  assert.equal(failed.calls.length, 0);
  assert.equal(failed.document.querySelector("[data-rp-status]").textContent, t("projectReports.goLive.previewFailed", "en"));
});

/** Every refusal the go-live path can answer, and the sentence the page shows for it. */
const GO_LIVE_REFUSALS = [
  ["preview_missing", "projectReports.goLive.previewMissing"],
  ["preview_stale", "projectReports.goLive.previewStale"],
  ["preview_failed", "projectReports.goLive.previewFailed"],
  ["no_schedule", "projectReports.goLive.noSchedule"],
  ["sender_not_ready", "projectReports.goLive.senderNotReady"],
  ["model_unresolved", "projectReports.goLive.modelUnresolved"],
  ["link_unavailable", "projectReports.goLive.linkUnavailable"],
  ["conflict", "projectReports.goLive.conflict"],
  ["recipient_changed", "projectReports.goLive.conflict"],
  ["source_changed", "projectReports.goLive.conflict"],
  ["step_changed", "projectReports.goLive.conflict"],
  ["host_changed", "projectReports.goLive.conflict"],
  ["credential_changed", "projectReports.goLive.conflict"],
  ["go_live_needed", "projectReports.error.goLiveNeeded"],
  ["bad_seal_field", "projectReports.goLive.sealFailed"],
  ["keychain_key_missing", "projectReports.goLive.sealFailed"],
  ["private_project_full_email", "projectReports.goLive.private"],
  ["private_project_public_tier", "projectReports.goLive.private"],
  ["private_list_unusable", "projectReports.goLive.private"],
  ["dashboard_no_schedule", "projectReports.goLive.dashboard"],
  ["dashboard_no_recipients", "projectReports.goLive.dashboard"],
  ["dashboard_has_schedule", "projectReports.goLive.dashboard"],
  ["dashboard_has_recipients", "projectReports.goLive.dashboard"],
  ["bad_input", "projectReports.goLive.badInput"],
  ["bad_recipe", "projectReports.goLive.badInput"],
  ["not_found", "projectReports.goLive.badInput"],
  ["owner_only", "projectReports.goLive.badInput"],
];

test("every go-live refusal ends in its own sentence", async () => {
  for (const [code, key] of GO_LIVE_REFUSALS) {
    const s = boot({
      over: { preview: { runId: PREVIEW_RUN, status: "ok" } },
      fetchImpl: () => ({ status: 409, body: { error: code, message: "API English sentence" } }),
    });
    s.click(s.document.querySelector('[data-rp-action="go-live"]'));
    await s.settle();
    const line = s.document.querySelector("[data-rp-status]");
    assert.equal(line.textContent, t(key, "en"), `${code} shows ${key}`);
    assert.ok(!line.textContent.includes("API English sentence"), `${code} is not the raw API text`);
    assert.ok(line.classList.contains("rp-status--error"), `${code} reads as an error`);
    assert.equal(s.reloads(), 0, `${code} keeps the page`);
  }
  // A refusal with a code the page does not know still says something, in the page's words.
  const unknown = boot({
    over: { preview: { runId: PREVIEW_RUN, status: "ok" } },
    fetchImpl: () => ({ status: 500, body: { error: "something_new" } }),
  });
  unknown.click(unknown.document.querySelector('[data-rp-action="go-live"]'));
  await unknown.settle();
  assert.equal(unknown.document.querySelector("[data-rp-status]").textContent, t("projectReports.goLive.failed", "en"));
});

test("a go-live that lands says the report is live, in the page's language", async () => {
  for (const lang of ["en", "es"]) {
    const storage = memoryStorage();
    const s = boot({
      lang,
      storage,
      over: { preview: { runId: PREVIEW_RUN, status: "ok" } },
      fetchImpl: () => ({ status: 200, body: { ok: true, liveRev: 1 } }),
    });
    s.click(s.document.querySelector('[data-rp-action="go-live"]'));
    await s.settle();
    assert.equal(s.calls.length, 1, `${lang}: one go-live`);
    assert.equal(s.calls[0].url, `/dashboard/api/reports/${REPORT_ID}/go-live`);
    assert.deepEqual(JSON.parse(s.calls[0].body), { previewRunId: PREVIEW_RUN, expectedSenderAccountId: SENDER });
    assert.equal(storage.get("rp-golive-msg:" + REPORT_ID), t("projectReports.goLive.live", lang),
      `${lang}: the answer is kept for the page that comes back`);
    assert.equal(s.reloads(), 1, `${lang}: and the page comes back`);
  }
  // The kept answer is shown once, when the page comes back.
  const storage = memoryStorage({ ["rp-golive-msg:" + REPORT_ID]: t("projectReports.goLive.live", "en") });
  const back = boot({ storage });
  assert.equal(back.document.querySelector("[data-rp-status]").textContent, t("projectReports.goLive.live", "en"));
  assert.equal(storage.get("rp-golive-msg:" + REPORT_ID), null, "read once");
});

/* ---------------------------------------------------------------- the words */

test("every schedule, preview, go-live and remove string has English and Spanish, and a different Spanish", () => {
  const keys = Object.keys(translations).filter((k) => /^projectReports\.(schedule|preview|goLive|delete|section\.remove)/.test(k));
  assert.ok(keys.length >= 45, `the block is there (${keys.length} keys)`);
  for (const key of keys) {
    const row = translations[key];
    assert.ok(row && typeof row.en === "string" && row.en.length > 0, `${key} has English`);
    assert.ok(typeof row.es === "string" && row.es.length > 0, `${key} has Spanish`);
    assert.notEqual(row.es, row.en, `${key} is really translated`);
  }
  // The two go-live sentences the API also words are the API's own words, word for word: the page and
  // the route must never disagree about what a refusal says.
  assert.equal(translations["projectReports.goLive.senderNotReady"].en, "Choose a mail account that is ready to send.");
  assert.equal(translations["projectReports.goLive.conflict"].en,
    "That report changed while this request was in flight. Try again.");
});

test("the page's new sentences are what the brief asked for", () => {
  assert.equal(translations["projectReports.preview.empty"].en,
    "The preview found nothing to send this time. It can still go live: runs with nothing new send nothing.");
  assert.equal(translations["projectReports.preview.checkSources"].en, "Check the sources");
  assert.equal(translations["projectReports.schedule.first"].en, "Set a schedule first");
  assert.equal(translations["projectReports.schedule.liveWarning"].en,
    "Changing the schedule pauses the report until you approve it again.");
  assert.equal(translations["projectReports.delete.pauseFirst"].en, "Pause it first");
  assert.equal(translations["projectReports.delete.confirm"].en,
    "Remove {name}? Its runs, saved versions and share links stop working, and the people who get it get nothing more.");
});

test("the client still carries no backtick, no dollar-brace, and no HTML sink", () => {
  const src = readFileSync(join(REPO, "servers/gateway/dashboard/panels/project-reports/client.js"), "utf8");
  assert.ok(!src.includes("`"), "the client's own file carries no backtick");
  assert.ok(!CLIENT_HTML.includes("`"));
  assert.ok(!CLIENT_JS.includes("${"), "no dollar-brace sequence either");
  for (const bad of ["innerHTML", "outerHTML", "document.write"]) {
    assert.ok(!CLIENT_JS.includes(bad), `the client never uses ${bad}`);
  }
  for (const marker of ['"go-live"', '"delete"', "data-rp-picker-touched", "data-rp-need-schedule"]) {
    assert.ok(CLIENT_JS.includes(marker), `the client knows ${marker}`);
  }
});

/** A string as escapeHtml renders it. */
function escapeOf(text) {
  return String(text).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;").replace(/'/g, "&#39;");
}

test("the picker agrees with the module for every cron it shows", () => {
  for (const row of PICKER_CASES) {
    const form = scheduleFormOf(page({ schedule: { cron: row.cron, tz: ZONE, nextRunText: null, nextRuns: [] } }));
    const structured = cronToSchedule(row.cron, ZONE);
    assert.ok(structured, `${row.cron} is a picker form`);
    assert.match(form, new RegExp(`data-rp-time value="${structured.time}"`));
    assert.match(form, new RegExp(`<option value="${structured.every}" selected>`), `${row.cron}: ${structured.every}`);
  }
});