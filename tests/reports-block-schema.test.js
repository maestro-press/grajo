// The report builder's field schema, on its own: the schema agrees with every block's own `validate`
// (a settings object built from the required fields passes it; removing a required field names it; every
// token a v1 field can produce is a schema field name; a list at its cap passes and one more is refused),
// the form / Advanced-only classification covers the registry exactly, `unknown_block` refuses a type the
// registry lacks, `isFormEditable` refuses an unknown settings key and every Advanced-only type, and the
// copy table holds exactly the label / help / choice keys the schema reads, carrying the approved English
// and Spanish lines.
import { test } from "node:test";
import assert from "node:assert/strict";

const {
  FORM_BLOCK_TYPES,
  ADVANCED_ONLY_BLOCK_TYPES,
  blockSchema,
  formBlocks,
  advancedOnlyBlocks,
  isFormEditable,
} = await import("../servers/gateway/reports/block-schema.js");
const { BLOCK_SCHEMA_COPY, BLOCK_SCHEMA_COPY_FINAL } = await import(
  "../servers/gateway/reports/block-schema-copy.js",
);
const { BLOCKS, validateRecipe } = await import("../servers/gateway/reports/blocks/index.js");

/**
 * The builder's own order: get data, shape, show. `chart` sits with the show blocks for its PLAIN settings
 * (chart type, the two columns, how values combine); a chart block carrying a raw `spec` is Advanced-only
 * by `isFormEditable`, because `spec` is no form field.
 */
const FORM_ORDER = Object.freeze([
  "rss", "http_csv", "http_json", "mail_alerts", "workspace_file",
  "filter", "sort", "dedupe_seen", "diff_last",
  "text", "table", "cards", "chart", "map", "ai_commentary",
]);

/** The Advanced-only types, written out here so an unclassified new registry type fails this file. */
const ADVANCED_ORDER = Object.freeze([
  "custom", "layered_map", "choropleth", "dataset", "enrich_lookup", "link_template", "annotate",
]);

const FIELD_KINDS = new Set(["text", "url", "number", "choice", "data_field", "list", "bool"]);
const FIELD_KEYS = new Set([
  "name", "kind", "required", "choices", "min", "max", "maxLength", "items", "maxItems", "label", "help",
  "integer", "notBlank",
]);
/** The keys a list's entry description may carry. */
const ITEM_KEYS = new Set(["kind", "choices", "maxLength", "notBlank"]);

/**
 * The one settings rule the field model cannot express that changes what a VALID sample looks like:
 * `mail_alerts` takes exactly one of `label` and `folder` (`oneOf`, exercised on its own below), so the
 * sample names a label and leaves the folder out (the form shows both and the server decides).
 */
const SAMPLE_OMIT = Object.freeze({ mail_alerts: Object.freeze(["folder"]) });

/** The schema of a type this test expects to have one. */
function schemaOf(type) {
  const schema = blockSchema(type);
  assert.equal(schema.ok, true, `${type} has a schema`);
  return schema;
}

/** The field names of a type, in order. */
function fieldNames(type) {
  return schemaOf(type).fields.map((field) => field.name);
}

/** One sample entry for a list field, by what its entries are. */
function entrySample(items) {
  if (items.choices) return items.choices[0].value;
  if (items.kind === "data_field") return "title";
  return "sample";
}

/** A valid sample for one field: the first choice, the smallest number, a real URL, a field name, a list. */
function sampleValue(field) {
  if (field.kind === "choice") return field.choices[0].value;
  if (field.kind === "number") return field.min ?? 1;
  if (field.kind === "url") return "https://example.com/feed.xml";
  if (field.kind === "data_field") return "title";
  if (field.kind === "list") return [entrySample(field.items)];
  return "sample";
}

/** The settings a form would build for one type: every field's sample, minus the pair rule above. */
function buildSettings(type) {
  const omit = new Set(SAMPLE_OMIT[type] ?? []);
  const settings = {};
  for (const field of schemaOf(type).fields) {
    if (!omit.has(field.name)) settings[field.name] = sampleValue(field);
  }
  return settings;
}

/** A list of `count` sample entries. */
function entriesOf(items, count, entry) {
  const value = entry === undefined ? entrySample(items) : entry;
  return Array.from({ length: count }, () => value);
}

/**
 * The drives that make ONE field invalid, each with the settings that carry it. The two conditional rules
 * a form cannot express are applied here: `filter`'s `value` is a list only for the list ops, and
 * `mail_alerts` takes exactly one of `label` and `folder`.
 */
function invalidDrives(type) {
  const drives = [];
  for (const field of schemaOf(type).fields) {
    const base = () => {
      const settings = buildSettings(type);
      if (type === "filter" && field.name === "value") settings.op = "in";
      if (type === "mail_alerts" && field.name === "folder") delete settings.label;
      return settings;
    };
    const withValue = (value) => ({ ...base(), [field.name]: value });
    if (field.kind === "text" || field.kind === "url" || field.kind === "data_field") {
      drives.push({ field: field.name, why: "a value of the wrong type", settings: withValue(5) });
    }
    if (field.kind === "number") {
      drives.push({ field: field.name, why: "below min", settings: withValue((field.min ?? 1) - 1) });
      if (field.max !== undefined) {
        drives.push({ field: field.name, why: "above max", settings: withValue(field.max + 1) });
      }
    }
    if (field.kind === "choice") {
      drives.push({ field: field.name, why: "a value outside the choices", settings: withValue("not-a-choice") });
    }
    if (field.kind === "list") {
      drives.push({ field: field.name, why: "a value that is not a list", settings: withValue("not-a-list") });
      // An object is never an entry; a NUMBER is, for filter's list entries, so that is not a wrong type.
      drives.push({ field: field.name, why: "an entry of the wrong type", settings: withValue([{}]) });
      if (field.required) {
        drives.push({ field: field.name, why: "an empty list", settings: withValue([]) });
      }
      if (field.items.maxLength !== undefined) {
        drives.push({
          field: field.name,
          why: "an entry over items.maxLength",
          settings: withValue(["a".repeat(field.items.maxLength + 1)]),
        });
      }
      if (field.maxItems !== undefined) {
        drives.push({
          field: field.name,
          why: "maxItems + 1 entries",
          settings: withValue(entriesOf(field.items, field.maxItems + 1)),
        });
      }
    }
    if (field.maxLength !== undefined) {
      drives.push({ field: field.name, why: "over maxLength", settings: withValue("a".repeat(field.maxLength + 1)) });
    }
  }
  return drives;
}

test("the two type lists are frozen, disjoint, and cover the registry exactly", () => {
  assert.ok(Object.isFrozen(FORM_BLOCK_TYPES), "the form list is frozen");
  assert.ok(Object.isFrozen(ADVANCED_ONLY_BLOCK_TYPES), "the Advanced-only list is frozen");
  assert.deepEqual([...formBlocks()], FORM_ORDER);
  assert.deepEqual([...advancedOnlyBlocks()], ADVANCED_ORDER);
  assert.deepEqual([...FORM_BLOCK_TYPES], FORM_ORDER);
  assert.deepEqual([...ADVANCED_ONLY_BLOCK_TYPES], ADVANCED_ORDER);
  for (const type of [...formBlocks(), ...advancedOnlyBlocks()]) {
    assert.equal(typeof type, "string", "a list holds type names, never schema objects");
  }
  const classified = [...FORM_BLOCK_TYPES, ...ADVANCED_ONLY_BLOCK_TYPES];
  assert.equal(new Set(classified).size, classified.length, "each type is classified once");
  assert.deepEqual([...classified].sort(), Object.keys(BLOCKS).sort(), "every registry type is classified");
});

test("unknown_block names a type the registry lacks", () => {
  const unknown = ["nope", "", "RSS", "rss ", " constructor", "constructor", "__proto__", "toString"];
  for (const type of unknown) {
    assert.deepEqual(blockSchema(type), { ok: false, code: "unknown_block" }, `${JSON.stringify(type)}`);
  }
  for (const type of [null, undefined, 5, {}, [], true]) {
    assert.deepEqual(blockSchema(type), { ok: false, code: "unknown_block" }, String(type));
  }
});

test("a settings object built from the schema passes each block's own validate", () => {
  for (const type of formBlocks()) {
    const schema = schemaOf(type);
    assert.equal(schema.type, type);
    assert.equal(schema.kind, BLOCKS[type].kind, `${type}: the registry kind`);
    assert.equal(schema.advancedOnly, false, `${type}: a form block`);
    assert.ok(["data", "shape", "show"].includes(schema.group), `${type}: group`);
    assert.ok(Array.isArray(schema.fields), `${type}: fields is always an array`);

    const settings = buildSettings(type);
    const omitted = SAMPLE_OMIT[type] ?? [];
    for (const name of fieldNames(type)) {
      assert.equal(Object.hasOwn(settings, name), !omitted.includes(name), `${type}.${name} in the sample`);
    }
    assert.deepEqual(BLOCKS[type].validate(settings), [], `${type} accepts the form's own settings`);
    assert.deepEqual(
      validateRecipe({ blocks: [{ id: "b1", type, settings }] }),
      [],
      `${type} passes the recipe check`,
    );
  }
});

test("removing a required field makes validate name exactly that field", () => {
  for (const type of formBlocks()) {
    const names = new Set(fieldNames(type));
    for (const field of schemaOf(type).fields) {
      if (!field.required) continue;
      const settings = buildSettings(type);
      delete settings[field.name];
      assert.deepEqual(BLOCKS[type].validate(settings), [field.name], `${type}: without ${field.name}`);
      assert.ok(names.has(field.name), `${type}.${field.name} is a schema field name`);
    }
  }
});

test("every token a v1 field can produce names that field", () => {
  for (const type of formBlocks()) {
    const names = new Set(fieldNames(type));
    const drives = invalidDrives(type);
    // A form block with no inputs at all (`ai_commentary`) has nothing to drive; any other has.
    assert.equal(drives.length > 0, names.size > 0, `${type}: one invalid drive per field`);
    for (const drive of drives) {
      const where = `${type}.${drive.field} (${drive.why})`;
      const tokens = BLOCKS[type].validate(drive.settings);
      assert.ok(tokens.length > 0, `${where} is refused`);
      assert.ok(tokens.includes(drive.field), `${where} -> ${JSON.stringify(tokens)}`);
      for (const token of tokens) {
        assert.ok(names.has(token), `${where}: token ${JSON.stringify(token)} is a schema field name`);
      }
      const paths = validateRecipe({ blocks: [{ id: "b1", type, settings: drive.settings }] });
      assert.ok(paths.includes(`blocks[0].${drive.field}`), `${where} -> ${JSON.stringify(paths)}`);
      for (const path of paths) {
        assert.ok(
          names.has(path.replace(/^blocks\[0\]\./, "")),
          `${where}: path ${JSON.stringify(path)} lands on a schema field`,
        );
      }
    }
  }
});

test("a list at exactly maxItems passes, and one entry more is refused", () => {
  let checked = 0;
  for (const type of formBlocks()) {
    for (const field of schemaOf(type).fields) {
      if (field.kind !== "list" || field.maxItems === undefined) continue;
      checked += 1;
      const settings = buildSettings(type);
      if (type === "filter") settings.op = "in";
      settings[field.name] = entriesOf(field.items, field.maxItems);
      assert.deepEqual(BLOCKS[type].validate(settings), [], `${type}.${field.name}: exactly maxItems passes`);
      settings[field.name] = entriesOf(field.items, field.maxItems + 1);
      assert.deepEqual(
        BLOCKS[type].validate(settings),
        [field.name],
        `${type}.${field.name}: maxItems + 1 is refused`,
      );
    }
  }
  assert.ok(checked > 0, "at least one list field states a maxItems");
});

test("an Advanced-only type offers no field, so its own token lands on the block", () => {
  for (const type of advancedOnlyBlocks()) {
    const schema = schemaOf(type);
    assert.equal(schema.advancedOnly, true, `${type} is Advanced-only`);
    assert.equal(FORM_BLOCK_TYPES.includes(type), false, `${type} is not a form block`);
    assert.deepEqual([...schema.fields], [], `${type} offers no form field`);
    assert.ok(["source", "shape", "present", "custom"].includes(schema.kind), `${type}: registry kind`);
    const names = new Set(schema.fields.map((field) => field.name));
    for (const token of BLOCKS[type].validate({})) {
      assert.equal(names.has(token), false, `${type}: token ${JSON.stringify(token)} has no form field`);
    }
  }
  // The concrete case: a custom step's own token names the step no form field can carry.
  assert.deepEqual(validateRecipe({ blocks: [{ id: "b1", type: "custom", settings: {} }] }), ["blocks[0].step"]);
});

/**
 * The plain chart shape, which is the one form field set the chart block gained: its fields and choices in
 * the documented order, and the ONE rule the field list cannot carry — `y` is needed unless the chart
 * counts items, and counting takes no `y` — stated as `requiredUnless` and driven in both directions.
 */
test("chart's plain shape is a form, and its y is the one field a second setting excuses", () => {
  const schema = schemaOf("chart");
  assert.equal(schema.advancedOnly, false, "a chart with plain settings is a form block");
  assert.equal(schema.group, "show", "it sits with the blocks that show something");
  assert.deepEqual(fieldNames("chart"), ["kind", "x", "y", "aggregate", "color", "xType", "title"]);

  const byName = new Map(schema.fields.map((field) => [field.name, field]));
  assert.equal(byName.get("kind").kind, "choice");
  assert.equal(byName.get("kind").required, true);
  assert.deepEqual(byName.get("kind").choices.map((choice) => choice.value), ["bar", "line", "point", "area"]);
  assert.equal(byName.get("x").kind, "data_field");
  assert.equal(byName.get("x").required, true);
  assert.equal(byName.get("x").notBlank, true);
  assert.equal(byName.get("x").maxLength, 200);
  assert.equal(byName.get("y").kind, "data_field");
  assert.equal(byName.get("y").required, false, "the block-level rule decides, not the field list");
  assert.equal(byName.get("y").maxLength, 200);
  assert.deepEqual(
    byName.get("aggregate").choices.map((choice) => choice.value),
    ["none", "count", "sum", "mean"],
    "the default is offered first, as every choice list here is",
  );
  assert.equal(byName.get("color").kind, "data_field");
  assert.equal(byName.get("color").required, false);
  assert.deepEqual(
    byName.get("xType").choices.map((choice) => choice.value),
    ["nominal", "temporal", "quantitative"],
  );
  assert.equal(byName.get("title").kind, "text");
  assert.equal(byName.get("title").maxLength, 200);

  // The rule itself: y is needed unless counting, and counting takes no y at all.
  assert.deepEqual(schema.requiredUnless, [{ field: "y", unless: { field: "aggregate", is: "count" } }]);
  assert.ok(Object.isFrozen(schema.requiredUnless) && Object.isFrozen(schema.requiredUnless[0]), "frozen");
  const plain = { kind: "bar", x: "month", y: "sales" };
  assert.deepEqual(BLOCKS.chart.validate(plain), [], "a plain chart with a y is fine");
  assert.deepEqual(BLOCKS.chart.validate({ kind: "bar", x: "month" }), ["y"], "no y is refused");
  const counting = { kind: "bar", x: "month", aggregate: "count" };
  assert.deepEqual(BLOCKS.chart.validate(counting), [], "counting items needs no y");
  assert.deepEqual(BLOCKS.chart.validate({ ...counting, y: "sales" }), ["y"], "and takes none");
  assert.deepEqual(validateRecipe({ blocks: [{ id: "b1", type: "chart", settings: { x: "month" } }] }),
    ["blocks[0].kind", "blocks[0].y"], "the recipe check names both missing fields");

  // Both shapes at once belong to no block: the token names `spec`, which no form field describes.
  assert.deepEqual(BLOCKS.chart.validate({ spec: { mark: "bar" }, kind: "bar", x: "m" }), ["spec"]);
  // A chart that carries a spec stays Advanced-only: the form has no field for it, and a save must never
  // drop it. So does one carrying `dataFrom`, which both shapes take and no field describes.
  assert.equal(isFormEditable({ type: "chart", settings: { spec: { mark: "bar" } } }), false);
  assert.equal(isFormEditable({ type: "chart", settings: { ...plain, dataFrom: "items" } }), false);
  assert.equal(isFormEditable({ type: "chart", settings: plain }), true);
});

test("isFormEditable refuses an unknown settings key and every Advanced-only type", () => {
  for (const type of formBlocks()) {
    assert.equal(isFormEditable({ type, settings: buildSettings(type) }), true, `${type} is form editable`);
    assert.equal(
      isFormEditable({ type, settings: { ...buildSettings(type), notASetting: 1 } }),
      false,
      `${type}: one unknown key makes the block Advanced`,
    );
  }
  // A block that fails its own validate is still editable: the form is where an owner fixes it.
  assert.equal(isFormEditable({ type: "rss", settings: {} }), true);
  assert.equal(isFormEditable({ type: "ai_commentary", settings: {} }), true);
  for (const type of advancedOnlyBlocks()) {
    assert.equal(isFormEditable({ type, settings: {} }), false, `${type}: Advanced-only`);
    assert.equal(isFormEditable({ type, settings: { url: "https://example.com/x" } }), false, `${type}: Advanced-only`);
  }
  assert.equal(isFormEditable(null), false);
  assert.equal(isFormEditable(undefined), false);
  assert.equal(isFormEditable("rss"), false);
  assert.equal(isFormEditable({ type: "nope", settings: {} }), false);
  for (const settings of [undefined, null, [], "settings", 5]) {
    assert.equal(isFormEditable({ type: "rss", settings }), false, `settings ${JSON.stringify(settings)}`);
  }
});

test("a settings key the v1 schema leaves out is never dropped by a form", () => {
  const tiles = [{ min_lat: 1, max_lat: 2, min_long: 1, max_long: 2 }];
  const csvUrl = "https://example.com/listings.csv";
  const jsonUrl = "https://example.com/data.json";
  // The validator accepts these; it is the SCHEMA that keeps them off a form.
  assert.deepEqual(BLOCKS.http_csv.validate({ url: csvUrl, tiles }), []);
  assert.deepEqual(BLOCKS.http_json.validate({ url: jsonUrl, itemsPath: "items" }), []);

  const notEditable = [
    { type: "http_csv", settings: { url: csvUrl, tiles } },
    { type: "http_csv", settings: { url: csvUrl, dedupeColumn: "id" } },
    { type: "http_csv", settings: { url: csvUrl, userAgent: "Crow" } },
    { type: "http_csv", settings: { url: csvUrl, minIntervalMs: 1000 } },
    { type: "http_json", settings: { url: jsonUrl, columns: { path: "filings.recent" } } },
    { type: "http_json", settings: { url: jsonUrl, itemsPath: "items", credential: { host: "example.com" } } },
    { type: "filter", settings: { all: [{ field: "title", op: "exists" }] } },
    { type: "text", settings: { text: "the legacy body key" } },
    { type: "text", settings: { content: "body", authoredBy: "owner" } },
    { type: "table", settings: { columns: ["title"], spec: {} } },
    { type: "chart", settings: { spec: { mark: "bar" } } },
    { type: "ai_commentary", settings: { modelRole: "role:fast" } },
    { type: "map", settings: { latField: "lat", lonField: "lon", bounds: [0, 0, 1, 1] } },
  ];
  for (const block of notEditable) {
    assert.equal(isFormEditable(block), false, `${block.type}: ${Object.keys(block.settings).join(",")}`);
  }

  const editable = [
    { type: "http_csv", settings: { url: csvUrl } },
    { type: "http_json", settings: { url: jsonUrl, itemsPath: "items" } },
    { type: "text", settings: { content: "body", heading: "Heading" } },
    { type: "table", settings: { columns: ["title", "link"], maxRows: 20, heading: "Latest" } },
    { type: "cards", settings: { fields: ["title"] } },
    { type: "filter", settings: { field: "title", op: "in", value: ["a", "b"] } },
    { type: "sort", settings: { field: "published", direction: "desc" } },
    { type: "map", settings: { latField: "lat", lonField: "lon", labelField: "title" } },
  ];
  for (const block of editable) {
    assert.equal(isFormEditable(block), true, `${block.type}: ${Object.keys(block.settings).join(",")}`);
  }
});

test("every field states a kind the form knows, with its bounds and copy", () => {
  for (const type of formBlocks()) {
    const schema = schemaOf(type);
    assert.ok(Object.isFrozen(schema), `${type}: the schema is frozen`);
    assert.ok(Object.isFrozen(schema.fields), `${type}: the field list is frozen`);
    const names = schema.fields.map((field) => field.name);
    assert.equal(new Set(names).size, names.length, `${type}: field names are unique`);
    for (const field of schema.fields) {
      const where = `${type}.${field.name}`;
      assert.ok(Object.isFrozen(field), `${where}: the field is frozen`);
      for (const key of Object.keys(field)) assert.ok(FIELD_KEYS.has(key), `${where}: unexpected key ${key}`);
      assert.equal(typeof field.name, "string");
      assert.ok(field.name.length > 0, `${where}: a name`);
      assert.ok(FIELD_KINDS.has(field.kind), `${where}: kind ${JSON.stringify(field.kind)}`);
      assert.equal(typeof field.required, "boolean", `${where}: required is a boolean`);
      assert.equal(Object.hasOwn(field, "choices"), field.kind === "choice", `${where}: choices only on a choice`);
      assert.equal(Object.hasOwn(field, "items"), field.kind === "list", `${where}: items only on a list`);
      for (const key of ["min", "max", "maxLength", "maxItems"]) {
        if (field[key] === undefined) continue;
        assert.equal(typeof field[key], "number", `${where}: ${key} is a number`);
      }
      for (const key of ["integer", "notBlank"]) {
        if (field[key] === undefined) continue;
        assert.equal(field[key], true, `${where}: ${key} is true when it is stated at all`);
      }
      if (field.integer === true) assert.equal(field.kind, "number", `${where}: only a number is a whole number`);
      if (field.notBlank === true) {
        assert.ok(["text", "url", "data_field"].includes(field.kind), `${where}: a text-shaped field`);
      }
      for (const side of ["label", "help"]) {
        assert.equal(typeof field[side].en, "string", `${where}: ${side}.en`);
        assert.equal(typeof field[side].es, "string", `${where}: ${side}.es`);
      }
      if (field.kind === "choice") {
        assert.ok(field.choices.length > 0, `${where}: at least one choice`);
        for (const choice of field.choices) {
          assert.deepEqual(Object.keys(choice).sort(), ["label", "value"], `${where}: a choice is value + label`);
          assert.equal(typeof choice.value, "string");
          assert.equal(typeof choice.label.en, "string");
          assert.equal(typeof choice.label.es, "string");
        }
      }
      if (field.kind === "list") {
        assert.ok(FIELD_KINDS.has(field.items.kind), `${where}: the entry kind`);
        for (const key of Object.keys(field.items)) {
          assert.ok(ITEM_KEYS.has(key), `${where}: unexpected item key ${key}`);
        }
        if (field.items.maxLength !== undefined) {
          assert.equal(typeof field.items.maxLength, "number", `${where}: items.maxLength`);
        }
        if (field.items.notBlank !== undefined) {
          assert.equal(field.items.notBlank, true, `${where}: items.notBlank is true when stated`);
        }
        for (const choice of field.items.choices ?? []) {
          assert.equal(typeof choice.value, "string", `${where}: an entry choice value`);
          assert.equal(typeof choice.label.en, "string", `${where}: an entry choice label`);
          assert.equal(typeof choice.label.es, "string", `${where}: an entry choice label`);
        }
      }
    }
  }
  // The groups are the builder's three, by the registry kind of the block.
  assert.equal(schemaOf("rss").group, "data");
  assert.equal(schemaOf("workspace_file").group, "data");
  assert.equal(schemaOf("filter").group, "shape");
  assert.equal(schemaOf("dedupe_seen").group, "shape");
  assert.equal(schemaOf("text").group, "show");
  assert.equal(schemaOf("ai_commentary").group, "show");
  // An Advanced-only type is still classified by its kind, and a custom step sits with the sources.
  assert.equal(schemaOf("custom").group, "data");
  assert.equal(schemaOf("choropleth").group, "show");
});

test("an integer field refuses a fraction and a notBlank field refuses a blank-after-trim value", () => {
  let integers = 0;
  let blanks = 0;
  for (const type of formBlocks()) {
    for (const field of schemaOf(type).fields) {
      const where = `${type}.${field.name}`;
      if (field.integer === true) {
        integers += 1;
        const settings = buildSettings(type);
        settings[field.name] = (field.min ?? 1) + 0.5;
        assert.deepEqual(BLOCKS[type].validate(settings), [field.name], `${where}: a fraction`);
      }
      if (field.notBlank === true) {
        blanks += 1;
        const settings = buildSettings(type);
        if (type === "mail_alerts" && field.name === "folder") delete settings.label;
        settings[field.name] = "   ";
        assert.deepEqual(BLOCKS[type].validate(settings), [field.name], `${where}: blank after trim`);
      }
      if (field.items?.notBlank === true) {
        blanks += 1;
        const settings = buildSettings(type);
        settings[field.name] = ["   "];
        assert.deepEqual(BLOCKS[type].validate(settings), [field.name], `${where}: a blank entry`);
      }
    }
  }
  assert.ok(integers >= 3, `the whole-number fields are stated (${integers})`);
  assert.ok(blanks >= 5, `the trimmed-value fields are stated (${blanks})`);
  // The concrete cases this contract was added for.
  for (const type of ["mail_alerts", "table", "cards"]) {
    assert.equal(schemaOf(type).fields.some((field) => field.integer === true), true, `${type}: a whole number`);
  }
  assert.equal(schemaOf("mail_alerts").fields.find((f) => f.name === "accountId").notBlank, true);
  assert.equal(schemaOf("workspace_file").fields[0].notBlank, true);
  assert.equal(schemaOf("table").fields[0].items.notBlank, true);
});

test("mail_alerts states oneOf: exactly one of label and folder", () => {
  const schema = schemaOf("mail_alerts");
  assert.deepEqual(schema.oneOf, [["label", "folder"]], "the block-level conditional");
  assert.ok(Object.isFrozen(schema.oneOf), "the rule is frozen");
  assert.ok(Object.isFrozen(schema.oneOf[0]), "and so is each group");
  const settings = buildSettings("mail_alerts");
  assert.deepEqual(schema.oneOf[0].filter((name) => Object.hasOwn(settings, name)), ["label"],
    "a form-built block sets one of the group");
  // Both names, and neither, are refused by the block's own validate, naming the same field.
  assert.deepEqual(BLOCKS.mail_alerts.validate({ ...settings, folder: "INBOX" }), ["label"], "both names");
  const neither = { ...settings };
  delete neither.label;
  assert.deepEqual(BLOCKS.mail_alerts.validate(neither), ["label"], "neither name");
  assert.deepEqual(BLOCKS.mail_alerts.validate({ ...neither, folder: "INBOX" }), [], "the folder alone");
  // No other form block states a conditional, so a form never invents one.
  for (const type of formBlocks()) {
    if (type === "mail_alerts") continue;
    assert.equal(Object.hasOwn(schemaOf(type), "oneOf"), false, `${type} states no oneOf`);
  }
  for (const type of advancedOnlyBlocks()) {
    assert.equal(Object.hasOwn(schemaOf(type), "oneOf"), false, `${type} states no oneOf`);
  }
});

test("the copy table holds exactly the keys the schema reads, with the approved words", () => {
  const wanted = new Map();
  const claim = (key, purpose) => {
    assert.equal(wanted.has(key), false, `${key} is claimed twice (${wanted.get(key)}, ${purpose})`);
    wanted.set(key, purpose);
  };
  for (const type of formBlocks()) {
    for (const field of schemaOf(type).fields) {
      const key = `${type}.${field.name}`;
      claim(key, "a label");
      claim(`${key}.help`, "a help line");
      assert.deepEqual(field.label, BLOCK_SCHEMA_COPY[key] ?? { en: key, es: key }, `${key} is the table's label`);
      assert.deepEqual(
        field.help,
        BLOCK_SCHEMA_COPY[`${key}.help`] ?? { en: `${key}.help`, es: `${key}.help` },
        `${key}.help is the table's help line`,
      );
      for (const choice of field.choices ?? []) claim(`${key}.${choice.value}`, "a choice label");
      for (const choice of field.items?.choices ?? []) claim(`${key}.${choice.value}`, "an entry choice label");
    }
  }
  assert.deepEqual([...wanted.keys()].sort(), Object.keys(BLOCK_SCHEMA_COPY).sort(), "no missing or extra key");
  assert.ok(Object.isFrozen(BLOCK_SCHEMA_COPY), "the table is frozen");
  assert.equal(BLOCK_SCHEMA_COPY_FINAL, true, "the table says its words are the approved ones");
  for (const [key, value] of Object.entries(BLOCK_SCHEMA_COPY)) {
    assert.deepEqual(Object.keys(value).sort(), ["en", "es"], `${key} is one line in two languages`);
    assert.ok(Object.isFrozen(value), `${key} is frozen`);
    assert.equal(typeof value.en, "string", `${key}: an English line`);
    assert.equal(typeof value.es, "string", `${key}: a Spanish line`);
    assert.notEqual(value.en, key, `${key}: the approved English is not the key`);
    assert.notEqual(value.es, key, `${key}: the approved Spanish is not the key`);
    // `sort.direction` carries no help line, which the form reads as "show no help".
    if (key === "sort.direction.help") {
      assert.deepEqual(value, { en: "", es: "" }, "the field with no help says so with nothing");
      continue;
    }
    assert.ok(value.en.length > 0, `${key}: a real English line`);
    assert.ok(value.es.length > 0, `${key}: a real Spanish line`);
  }
  assert.ok(Object.values(BLOCK_SCHEMA_COPY).some((value) => /[áéíóúñ«…]/.test(value.es)),
    "the Spanish lines really are Spanish");
  // A sample of the owner's own lines, character for character, in both languages.
  const APPROVED = {
    "rss.url": { en: "Feed address", es: "Dirección de la fuente" },
    "rss.url.help": {
      en: "The web address of the feed, starting with https://.",
      es: "La dirección web de la fuente; empieza por https://.",
    },
    "http_json.itemsPath": { en: "Where the list is", es: "Dónde está la lista" },
    "mail_alerts.label.help": {
      en: "Read emails with this label. Fill in a label or a folder, not both.",
      es: "Lee los correos con esta etiqueta. Rellena una etiqueta o una carpeta, no las dos.",
    },
    "filter.value.help": {
      en: "What to compare with. For \"is one of\", list each value.",
      es: "Con qué se compara. Para «es uno de», pon cada valor.",
    },
    "filter.op.exists": { en: "has a value", es: "tiene un valor" },
    "sort.direction": { en: "Order", es: "Orden" },
    "sort.direction.asc": {
      en: "Lowest first (A to Z, oldest first)",
      es: "De menor a mayor (A a la Z, lo más antiguo primero)",
    },
    "diff_last.keyField.help": {
      en: "A column that is the same each time for the same item. Each item is marked new, changed or the same; items that left are marked gone.",
      es: "Una columna que no cambia para el mismo elemento. Cada elemento se marca como nuevo, cambiado o igual; los que ya no están se marcan como desaparecidos.",
    },
    "map.labelField.help": {
      en: "Optional. The column shown next to each pin.",
      es: "Opcional. La columna que aparece junto a cada marcador.",
    },
  };
  assert.equal(Object.keys(APPROVED).length, 10, "ten sample lines");
  for (const [key, words] of Object.entries(APPROVED)) {
    assert.deepEqual(BLOCK_SCHEMA_COPY[key], words, `${key} carries the approved line exactly`);
  }
});