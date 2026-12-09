// The builder's copy table: every owner-visible word of the report builder is the owner's approved English
// and Spanish line, and every key the page reads exists in the table (an anti-rot check in both directions,
// so a label added to the page without a key — or a key nothing reads — fails here).
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const REPO = new URL("..", import.meta.url).pathname;
const { BUILDER_COPY, BUILDER_COPY_FINAL, builderCopy, builderCopyKeys, builderStrings } = await import(
  "../servers/gateway/dashboard/panels/project-reports/builder-copy.js"
);
const { blockSchema, formBlocks, advancedOnlyBlocks } = await import("../servers/gateway/reports/block-schema.js");

test("every builder word is the approved line in both languages", () => {
  const keys = builderCopyKeys();
  assert.ok(keys.length >= 40, `the table carries the page's words (${keys.length})`);
  assert.equal(new Set(keys).size, keys.length, "no key is listed twice");
  assert.deepEqual(Object.keys(BUILDER_COPY).sort(), [...keys].sort(), "the table holds exactly the key list");
  assert.ok(Object.isFrozen(BUILDER_COPY), "the table is frozen");
  assert.equal(BUILDER_COPY_FINAL, true, "the table says its words are the approved ones");
  for (const key of keys) {
    const entry = BUILDER_COPY[key];
    assert.deepEqual(Object.keys(entry).sort(), ["en", "es"], `${key} is one line in two languages`);
    assert.ok(Object.isFrozen(entry), `${key} is frozen`);
    assert.equal(typeof entry.en, "string", `${key}: an English line`);
    assert.equal(typeof entry.es, "string", `${key}: a Spanish line`);
    assert.ok(entry.en.length > 0, `${key}: a real English line`);
    assert.ok(entry.es.length > 0, `${key}: a real Spanish line`);
    assert.notEqual(entry.en, key, `${key}: the English is not the key`);
    assert.notEqual(entry.es, key, `${key}: the Spanish is not the key`);
    assert.equal(builderCopy(key, "en"), entry.en);
    assert.equal(builderCopy(key, "es"), entry.es);
  }
  assert.equal(builderCopy("reports.builder.notAKey", "en"), "reports.builder.notAKey",
    "an unknown key answers itself instead of an empty label");
  assert.deepEqual(
    builderStrings("es"),
    Object.fromEntries(keys.map((key) => [key, BUILDER_COPY[key].es])),
    "the client's inert block carries the Spanish lines",
  );
});

test("a sample of ten builder words is the owner's line, character for character", () => {
  const APPROVED = {
    "reports.builder.group.data": { en: "Get data", es: "Obtener datos" },
    "reports.builder.group.shape": { en: "Shape", es: "Ajustar" },
    "reports.builder.type.rss": { en: "News feed (RSS)", es: "Fuente de noticias (RSS)" },
    "reports.builder.type.dedupe_seen": { en: "Skip what was already sent", es: "Omitir lo que ya se envió" },
    "reports.builder.type.annotate": { en: "AI notes on each item", es: "Notas con IA en cada elemento" },
    "reports.builder.cardText.ai_commentary": {
      en: "The model this report uses writes a short summary of its items.",
      es: "El modelo que usa este informe escribe un resumen breve de sus elementos.",
    },
    "reports.builder.checking": { en: "Checking…", es: "Comprobando…" },
    "reports.builder.needGoLive": {
      en: "This changes where the report gets its data, so it will need a new preview and your go-live.",
      es: "Esto cambia de dónde saca los datos el informe, así que necesitará una vista previa nueva y tu aprobación para publicarlo.",
    },
    "reports.builder.pending.startSealed": {
      en: "Start from the version I approved",
      es: "Empezar desde la versión que aprobé",
    },
    "reports.builder.build": { en: "Build it step by step", es: "Crearlo paso a paso" },
  };
  assert.equal(Object.keys(APPROVED).length, 10, "ten sample keys");
  for (const [key, words] of Object.entries(APPROVED)) {
    assert.deepEqual(BUILDER_COPY[key], words, `${key} carries the approved line exactly`);
  }
});

test("every block type the page can draw has a label key, and the page reads no key the table lacks", () => {
  for (const type of [...formBlocks(), ...advancedOnlyBlocks()]) {
    const key = `reports.builder.type.${type}`;
    assert.ok(Object.hasOwn(BUILDER_COPY, key), `${type} has a label key`);
    assert.equal(blockSchema(type).ok, true, `${type} is a registry type`);
  }
  assert.ok(Object.hasOwn(BUILDER_COPY, "reports.builder.type.unknown"), "a type nobody knows still has a word");
  for (const group of ["data", "shape", "show"]) {
    assert.ok(Object.hasOwn(BUILDER_COPY, `reports.builder.group.${group}`), `${group} has a group name`);
  }

  // Every `reports.builder.*` key the two page modules write is in the table (and vice versa): a literal
  // key spelled in code with no table entry would render as its own key on the page, which this refuses.
  const sources = ["html.js", "client.js"].map((file) => readFileSync(
    join(REPO, "servers/gateway/dashboard/panels/project-reports", file), "utf8",
  )).join("\n");
  const used = new Set((sources.match(/reports\.builder\.[a-zA-Z0-9_.]+/g) || [])
    .map((key) => key.replace(/[.]+$/, "")));
  // A template literal's family root (`reports.builder.type.${type}`) is a prefix of real keys, not a key.
  const roots = new Set([
    "reports.builder.type", "reports.builder.group", "reports.builder.change", "reports.builder.cardText",
  ]);
  const missing = [...used].filter((key) => !roots.has(key) && !Object.hasOwn(BUILDER_COPY, key));
  assert.deepEqual(missing, [], `keys used by the page but absent from the table: ${missing.join(", ")}`);
  // The families the page builds from a variable are covered by their whole sets.
  for (const key of builderCopyKeys()) {
    const tail = key.replace(/^reports\.builder\./, "");
    const family = tail.split(".")[0];
    assert.ok(["type", "group", "change", "cardText", "pending", "entryAdd", "entryRemove"].includes(family)
      || family === "pendingChangeFirst"
      || used.has(key), `${key} is either a fixed key the page names or a family member`);
  }
});

test("the server's new refusal sentence is the page's own key", async () => {
  const src = readFileSync(join(REPO, "servers/gateway/routes/reports-api.js"), "utf8");
  assert.ok(src.includes('pending_change_first: "reports.builder.pendingChangeFirst"'),
    "the API's sentence for the refusal is the page's copy key");
  assert.ok(Object.hasOwn(BUILDER_COPY, "reports.builder.pendingChangeFirst"));
});