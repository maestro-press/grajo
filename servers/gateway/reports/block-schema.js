/**
 * The field schema for the report builder: what each block type's settings ARE, as form fields.
 *
 * `blockSchema(type)` answers one block type's form — `{ok, type, kind, group, advancedOnly, fields}` — or
 * `{ok:false, code:"unknown_block"}` for a type the block registry (`blocks/index.js`) does not have, so a
 * caller never has to guess whether a type is real. `formBlocks()` and `advancedOnlyBlocks()` answer the
 * two type-name lists the page and the read tools use, and `isFormEditable(block)` answers whether one
 * stored block can be edited by a form at all.
 *
 * THIS MODULE IS THE ONLY PLACE `advancedOnly` LIVES. It is derived, never stored: a type is Advanced-only
 * when it is not in `FORM_BLOCK_TYPES`, so a block type added to the registry tomorrow is Advanced-only
 * (read-only, JSON-edited) until somebody designs its form — a new block can never reach a form that does
 * not know its settings. `FORM_BLOCK_TYPES` and `ADVANCED_ONLY_BLOCK_TYPES` are the declared sets;
 * `tests/reports-block-schema.test.js` pins that they cover the registry exactly, so a new registry type
 * fails the suite until it is classified.
 *
 * A FORM NEVER DROPS A KEY IT DOES NOT KNOW. `isFormEditable` refuses a block whose settings carry any key
 * the schema does not describe, which is how a settings key left out of a v1 schema (`tiles`, `columns`,
 * `spec`, `all`, a legacy `text`) turns its block into an Advanced card instead of losing data on save.
 *
 * EVERY FIELD, ITS KIND, ITS REQUIRED FLAG AND ITS BOUNDS ARE READ FROM THE BLOCK'S OWN `validate`
 * (`blocks/**`), and the agreement is pinned by tests rather than trusted: for every form block, a
 * settings object built from the required fields passes that block's `validate`, removing each required
 * field yields a token naming that field, and every token a v1 field can produce is a schema field name.
 * A field is `{name, kind, required, choices?, min?, max?, maxLength?, integer?, notBlank?, items?,
 * maxItems?, label, help}`, and a block may state `oneOf` (groups of field names of which exactly ONE
 * must be set) or `requiredUnless` (pairs of a field and the condition that excuses it: the field must be
 * SET unless that condition holds, and must be ABSENT when it does — the smaller construct for a field a
 * second setting decides, like `chart`'s `y`, which counting items does not take). `integer` says the
 * validator refuses a fraction, and `notBlank` says it refuses a value that is empty after trimming; the
 * agreement tests drive each flag, so neither can drift from the validator it restates.
 *
 * The choice lists and numeric caps are restated here from their validator (they are module-local there)
 * and the same test drives a value outside each choice and a value past each bound.
 *
 * WHAT THIS MODEL CANNOT CARRY, and so what is NOT in a v1 schema (a block carrying one is Advanced-only,
 * unless noted):
 *   - `chart`'s SPEC shape (`spec`, an arbitrary Vega-Lite object) is not expressible: an object is not a
 *     field kind, and a form must not hand the owner a raw spec. So a chart carrying `spec` is Advanced
 *     (read-only) while the block's PLAIN shape — chart type, the two columns, how values combine, an
 *     optional series column, the kind of x values and a title — is the form. Nothing converts one shape
 *     into the other: a spec holds more than a form can, so the conversion only loses things. A chart is
 *     Advanced-only when its settings carry `spec`, and also when they carry `dataFrom` (both shapes take
 *     it, and no form field describes it, so a form never drops it).
 *   - `http_csv`: `method`, `userAgent`, `minIntervalMs`, `credential`, `tiles` and `dedupeColumn` (v1 is
 *     `url` only). `tiles` is an array of objects; the rest is left out to keep the first form small.
 *   - `http_json`: `method`, `userAgent`, `minIntervalMs`, `credential` and `columns` (an object; v1 is
 *     `url` and `itemsPath`). Its `columns.itemsPath` token is about a key no form sets.
 *   - `filter`: `all` (an array of condition objects) is not expressible, so a multi-condition filter is
 *     Advanced-only. `value`'s shape depends on `op`: a 1-to-50 entry list only for `in`/`not_in`, any
 *     value for the rest. The schema states `list` with `items {kind:"text", maxLength:200}` and
 *     `maxItems:50`, which is exactly what the validator enforces for those two ops, and marks it required
 *     although `exists` needs no value. A list entry may also be a finite NUMBER, which `text` items cannot
 *     say.
 *   - `mail_alerts`: exactly ONE of `label`/`folder` is a block-level `oneOf` (both inputs are shown and
 *     the server decides); a value must not be blank after trim (`notBlank`). `sinceDays` is a whole
 *     number (`integer`).
 *   - `workspace_file`: the path shape (relative, no drive letter, no backslash, no control character, no
 *     `..` or empty or `.` segment) is a rule only the validator can apply; the schema states its
 *     `maxLength`. The `.csv`/`.json` extension is a run-time rule, not a `validate` one.
 *   - `text`: the legacy `text` body key is left out (v1 is `content` and `heading`), so a block still
 *     carrying it is Advanced-only. Empty content is valid, so `content` is not required.
 *   - `table`/`cards`: a column or field name must not be blank after trim (`items.notBlank`), `maxRows`
 *     is a whole number (`integer`), and the validator caps neither list's length, so the schema states
 *     no `maxItems`.
 *   - `dedupe_seen`: `refreshFields` entries must be non-blank strings; no cap exists, so none is stated.
 *   - `ai_commentary`: `modelRole` (`role:<id>`) would need the role list, which lives in the database and
 *     this module is pure, and a `text` field cannot state its shape — so it is left out and a block that
 *     names a role is Advanced-only. The block's form is a card with no inputs.
 *   - `url` fields are `kind: "url"` (absolute http/https, no credentials in it) because that is the
 *     intent a form input carries; the exact rule is the server's `httpUrlOf`.
 *   - Several validators ignore unknown keys (`text`, `table`, `cards`, `map`, `sort`, `dedupe_seen`,
 *     `diff_last`, `filter`, `ai_commentary`) and several refuse them (`rss`, `http_csv`, `http_json`,
 *     `workspace_file`). `isFormEditable` applies ONE rule to all of them: a key the schema does not
 *     describe makes the block Advanced-only, so a form save can never drop it.
 *
 * PURE: no database, no network, no new dependency. The only imports are the block registry (for the types
 * it really has) and the copy table.
 */
import { BLOCKS } from "./blocks/index.js";
import { BLOCK_SCHEMA_COPY } from "./block-schema-copy.js";

/**
 * Whether the field schema's copy is the approved owner-facing wording yet (`false` while any value is
 * still its own key). Re-exported here so a caller of the schema reads the table's state from the same
 * module it reads the fields from, without importing the copy table itself.
 */
export { BLOCK_SCHEMA_COPY_FINAL } from "./block-schema-copy.js";

/** The three groups the builder shows, by the registry kind of the block. */
const GROUP_OF_KIND = Object.freeze({
  source: "data",
  shape: "shape",
  present: "show",
  // A custom step produces the run's items, so it belongs with the sources. Every custom step is
  // Advanced-only, so a form never offers one; the group only decides where its card is listed.
  custom: "data",
});

/**
 * The types a form edits, in the builder's run order: get data, shape, show.
 *
 * `chart` is here for its PLAIN settings (chart type, x and y, how to combine, an optional series column,
 * the kind of x values, a title). A chart block carrying a raw `spec` is Advanced-only anyway, because
 * `spec` is no form field (see the header).
 */
export const FORM_BLOCK_TYPES = Object.freeze([
  // get data
  "rss",
  "http_csv",
  "http_json",
  "mail_alerts",
  "workspace_file",
  // shape
  "filter",
  "sort",
  "dedupe_seen",
  "diff_last",
  // show
  "text",
  "table",
  "cards",
  "chart",
  "map",
  "ai_commentary",
]);

/**
 * The types that are JSON (Advanced) only, declared so the classification is reviewed code rather than an
 * accident of omission: a block type the registry gains and nobody classifies lands in this list anyway
 * (see `ADVANCED_ONLY_BLOCK_TYPES` below), and the test refuses that.
 */
const DECLARED_ADVANCED_TYPES = Object.freeze([
  "custom",
  "layered_map",
  "choropleth",
  "dataset",
  "enrich_lookup",
  "link_template",
  "annotate",
]);

const FORM_TYPE_SET = new Set(FORM_BLOCK_TYPES);

/**
 * Every registry type that is not a form block: the declared list first (in its own order), then anything
 * the registry has that nobody has classified — so an unclassified type is read-only rather than offered
 * to a form that does not know it.
 */
export const ADVANCED_ONLY_BLOCK_TYPES = Object.freeze([
  ...DECLARED_ADVANCED_TYPES.filter((type) => Object.hasOwn(BLOCKS, type) && !FORM_TYPE_SET.has(type)),
  ...Object.keys(BLOCKS).filter(
    (type) => !FORM_TYPE_SET.has(type) && !DECLARED_ADVANCED_TYPES.includes(type),
  ),
]);

/** The types a form edits, in builder order (type names, never schema objects). */
export function formBlocks() {
  return FORM_BLOCK_TYPES;
}

/** The types that are Advanced-only, in declared then registry order (type names). */
export function advancedOnlyBlocks() {
  return ADVANCED_ONLY_BLOCK_TYPES;
}

/** One copy entry, or the placeholder shape when the table has none (the key-set test catches that). */
function copyOf(key) {
  const entry = BLOCK_SCHEMA_COPY[key];
  return entry ?? Object.freeze({ en: key, es: key });
}

/**
 * One field. `values` are a choice's values in the validator's own order, each labelled by
 * `<type>.<field>.<value>`; `items` describes a list's entries. Every bound stated here is one the block's
 * `validate` really enforces.
 */
function fieldOf(type, spec) {
  const key = `${type}.${spec.name}`;
  const field = { name: spec.name, kind: spec.kind, required: spec.required };
  if (spec.values) {
    field.choices = Object.freeze(spec.values.map((value) => Object.freeze({
      value,
      label: copyOf(`${key}.${value}`),
    })));
  }
  if (spec.min !== undefined) field.min = spec.min;
  if (spec.max !== undefined) field.max = spec.max;
  if (spec.maxLength !== undefined) field.maxLength = spec.maxLength;
  // A whole number: the validator refuses a fraction, so the input is a number with step 1.
  if (spec.integer === true) field.integer = true;
  // A value the validator requires to be non-empty AFTER trimming (a label, a path, a coordinate field).
  if (spec.notBlank === true) field.notBlank = true;
  if (spec.kind === "list") {
    const items = { kind: spec.items.kind };
    if (spec.items.notBlank === true) items.notBlank = true;
    if (spec.items.values) {
      // An entry choice is labelled like a field's own choice, so no choice is ever unlabelled.
      items.choices = Object.freeze(spec.items.values.map((value) => Object.freeze({
        value,
        label: copyOf(`${key}.${value}`),
      })));
    }
    if (spec.items.maxLength !== undefined) items.maxLength = spec.items.maxLength;
    field.items = Object.freeze(items);
    if (spec.maxItems !== undefined) field.maxItems = spec.maxItems;
  }
  field.label = copyOf(key);
  field.help = copyOf(`${key}.help`);
  return Object.freeze(field);
}

/** `filter`'s ops, in the validator's own order (`blocks/shape/filter.js` OPS). */
const FILTER_OPS = Object.freeze([
  "eq", "ne", "in", "not_in", "contains", "gt", "gte", "lt", "lte", "exists",
]);

/** A folder name or path: `blocks/sources/mail-alerts.js` FOLDER_MAX. */
const FOLDER_MAX = 400;
/** A workspace path: `blocks/sources/workspace-file.js` PATH_MAX. */
const WORKSPACE_PATH_MAX = 400;
/** A filter list: `blocks/shape/filter.js` LIST_MAX and LIST_ENTRY_MAX. */
const FILTER_LIST_MAX = 50;
const FILTER_LIST_ENTRY_MAX = 200;
/** A chart's column name or title: `blocks/present/chart.js` TEXT_MAX. */
const CHART_TEXT_MAX = 200;
/** The plain chart shape's choice lists, in the order the form offers them (each one's default first). */
const CHART_KINDS = Object.freeze(["bar", "line", "point", "area"]);
const CHART_AGGREGATES = Object.freeze(["none", "count", "sum", "mean"]);
const CHART_X_TYPES = Object.freeze(["nominal", "temporal", "quantitative"]);

/** The fields of each form block type. An Advanced-only type has none. */
const FIELDS = Object.freeze({
  rss: Object.freeze([
    fieldOf("rss", { name: "url", kind: "url", required: true }),
  ]),
  http_csv: Object.freeze([
    fieldOf("http_csv", { name: "url", kind: "url", required: true }),
  ]),
  http_json: Object.freeze([
    fieldOf("http_json", { name: "url", kind: "url", required: true }),
    fieldOf("http_json", { name: "itemsPath", kind: "text", required: false }),
  ]),
  mail_alerts: Object.freeze([
    fieldOf("mail_alerts", { name: "accountId", kind: "text", required: true, notBlank: true }),
    fieldOf("mail_alerts", {
      name: "label", kind: "text", required: false, notBlank: true, maxLength: FOLDER_MAX,
    }),
    fieldOf("mail_alerts", {
      name: "folder", kind: "text", required: false, notBlank: true, maxLength: FOLDER_MAX,
    }),
    fieldOf("mail_alerts", {
      name: "sinceDays", kind: "number", required: true, integer: true, min: 1, max: 60,
    }),
  ]),
  workspace_file: Object.freeze([
    fieldOf("workspace_file", {
      name: "path", kind: "text", required: true, notBlank: true, maxLength: WORKSPACE_PATH_MAX,
    }),
  ]),
  filter: Object.freeze([
    fieldOf("filter", { name: "field", kind: "data_field", required: true }),
    fieldOf("filter", { name: "op", kind: "choice", required: true, values: FILTER_OPS }),
    fieldOf("filter", {
      name: "value",
      kind: "list",
      required: true,
      items: { kind: "text", maxLength: FILTER_LIST_ENTRY_MAX },
      maxItems: FILTER_LIST_MAX,
    }),
  ]),
  sort: Object.freeze([
    fieldOf("sort", { name: "field", kind: "data_field", required: true }),
    fieldOf("sort", { name: "direction", kind: "choice", required: true, values: ["asc", "desc"] }),
  ]),
  dedupe_seen: Object.freeze([
    fieldOf("dedupe_seen", { name: "keyField", kind: "data_field", required: true }),
    fieldOf("dedupe_seen", {
      name: "refreshFields",
      kind: "list",
      required: false,
      items: { kind: "data_field" },
    }),
  ]),
  diff_last: Object.freeze([
    fieldOf("diff_last", { name: "keyField", kind: "data_field", required: true }),
  ]),
  text: Object.freeze([
    fieldOf("text", { name: "content", kind: "text", required: false }),
    fieldOf("text", { name: "heading", kind: "text", required: false }),
  ]),
  table: Object.freeze([
    fieldOf("table", {
      name: "columns", kind: "list", required: true, items: { kind: "data_field", notBlank: true },
    }),
    fieldOf("table", { name: "maxRows", kind: "number", required: false, integer: true, min: 1 }),
    fieldOf("table", { name: "heading", kind: "text", required: false }),
  ]),
  cards: Object.freeze([
    fieldOf("cards", {
      name: "fields", kind: "list", required: true, items: { kind: "data_field", notBlank: true },
    }),
    fieldOf("cards", { name: "maxRows", kind: "number", required: false, integer: true, min: 1 }),
    fieldOf("cards", { name: "heading", kind: "text", required: false }),
  ]),
  // The plain chart shape. `y` is not `required`: counting items takes no y, so the two directions of that
  // rule are the block-level `requiredUnless` below (the block's own `validate` refuses y either way).
  chart: Object.freeze([
    fieldOf("chart", { name: "kind", kind: "choice", required: true, values: CHART_KINDS }),
    fieldOf("chart", {
      name: "x", kind: "data_field", required: true, notBlank: true, maxLength: CHART_TEXT_MAX,
    }),
    fieldOf("chart", {
      name: "y", kind: "data_field", required: false, notBlank: true, maxLength: CHART_TEXT_MAX,
    }),
    fieldOf("chart", {
      name: "aggregate", kind: "choice", required: false, values: CHART_AGGREGATES,
    }),
    fieldOf("chart", { name: "color", kind: "data_field", required: false, maxLength: CHART_TEXT_MAX }),
    fieldOf("chart", { name: "xType", kind: "choice", required: false, values: CHART_X_TYPES }),
    fieldOf("chart", { name: "title", kind: "text", required: false, maxLength: CHART_TEXT_MAX }),
  ]),
  map: Object.freeze([
    fieldOf("map", { name: "latField", kind: "data_field", required: true, notBlank: true }),
    fieldOf("map", { name: "lonField", kind: "data_field", required: true, notBlank: true }),
    fieldOf("map", { name: "labelField", kind: "data_field", required: false }),
  ]),
  // The block's only setting is a model role, which the field model cannot state (see the header): the
  // form for it is a card with no inputs, and a block that names a role is Advanced-only.
  ai_commentary: Object.freeze([]),
});

/**
 * The conditional rules a form cannot express as one field, per block type: groups of field names of
 * which exactly ONE must be set. `mail_alerts` reads one mailbox location, named either by a label the
 * owner knows or by the folder path the server uses, and its own `validate` refuses both-or-neither by
 * naming `label`. The form shows both inputs and states this rule; the server decides.
 */
const ONE_OF = Object.freeze({
  mail_alerts: Object.freeze([Object.freeze(["label", "folder"])]),
});

/**
 * The conditional rules stated as "this field, unless that setting says otherwise". A field named here must
 * be SET unless its condition holds, and must be ABSENT when it does: `chart`'s `y` is the column of numbers
 * a chart draws, so it is needed — unless the chart counts items, which draws no column and therefore takes
 * no `y` at all. The block's own `validate` refuses both wrong directions, and the agreement test drives
 * them, so the rule cannot drift from the validator.
 */
const REQUIRED_UNLESS = Object.freeze({
  chart: Object.freeze([
    Object.freeze({ field: "y", unless: Object.freeze({ field: "aggregate", is: "count" }) }),
  ]),
});

/** No fields: a frozen empty list, so a caller may rely on `fields` always being an array. */
const NO_FIELDS = Object.freeze([]);

/**
 * One block type's form: its registry kind, the builder group it sits in, whether it is Advanced-only, its
 * fields, and the block-level conditionals it states (`oneOf`, `requiredUnless`). `unknown_block` for a type
 * the registry does not have (a type the registry DOES have but no form describes is Advanced-only with no
 * fields, never unknown).
 *
 * @param {string} type
 * @returns {{ok: true, type: string, kind: string, group: "data"|"shape"|"show", advancedOnly: boolean,
 *   fields: object[], oneOf?: string[][], requiredUnless?: {field: string, unless: object}[]}
 *   |{ok: false, code: "unknown_block"}}
 */
export function blockSchema(type) {
  if (typeof type !== "string" || type === "" || !Object.hasOwn(BLOCKS, type)) {
    return Object.freeze({ ok: false, code: "unknown_block" });
  }
  const entry = BLOCKS[type];
  const schema = {
    ok: true,
    type,
    kind: entry.kind,
    group: GROUP_OF_KIND[entry.kind] ?? "data",
    advancedOnly: !FORM_TYPE_SET.has(type),
    fields: Object.hasOwn(FIELDS, type) ? FIELDS[type] : NO_FIELDS,
  };
  // A block-level conditional (exactly one of a group) is stated only where one exists, so a caller
  // never has to read an empty list.
  if (Object.hasOwn(ONE_OF, type)) schema.oneOf = ONE_OF[type];
  // And so is a field a second setting excuses, with its own condition.
  if (Object.hasOwn(REQUIRED_UNLESS, type)) schema.requiredUnless = REQUIRED_UNLESS[type];
  return Object.freeze(schema);
}

/**
 * Can a form edit this block? Only when its type has one (`blockSchema().ok` and not Advanced-only), its
 * settings are a plain object, and EVERY key in those settings is a schema field — so a settings key the v1
 * schema leaves out (`tiles`, `columns`, `spec`, `all`, a legacy `text`) sends the block to Advanced
 * instead of being dropped by a save.
 *
 * A block that fails its own `validate` (a required field missing, a value past a bound) is still editable:
 * the form is where the owner fixes it. Only the shape of the settings decides.
 *
 * @param {{type?: *, settings?: *}} block
 * @returns {boolean}
 */
export function isFormEditable(block) {
  if (block == null || typeof block !== "object" || Array.isArray(block)) return false;
  const schema = blockSchema(block.type);
  if (!schema.ok || schema.advancedOnly) return false;
  const settings = block.settings;
  if (settings == null || typeof settings !== "object" || Array.isArray(settings)) return false;
  const names = new Set(schema.fields.map((field) => field.name));
  return Object.keys(settings).every((key) => names.has(key));
}