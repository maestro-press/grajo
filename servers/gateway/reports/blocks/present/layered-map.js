/**
 * The `layered_map` present block: up to eight of the owner's boundary sets drawn one over another by
 * PATTERN rather than colour, with shape-coded pins from the run's items on top, one key and a complete
 * pin list under the image, and a PNG copy for the report email.
 *
 * LAYERS ARE BOUNDARY SETS, never a pin's own label. Each entry of `layers` names a set
 * (`boundarySet`, an ID checked against `BOUNDARY_SET_ID_RE`, never a path and never a URL), one of five
 * styles (`outline`, `dashed`, `hatch`, `crosshatch`, `line`), and the owner's own `label` for the key. The set is
 * read from the report's OWN project folder through `ctx.boundaryDir` (`boundaryDirFor(projectId)` in
 * `servers/shared/boundary-sets.js`), the exact folder `choropleth` reads, with the same confined read and
 * the same refusal codes. `labelField` draws a small escaped text at a feature's centroid (a centroid
 * outside the frame is skipped). `styleField` names ONE property and `styleMap` maps its values to styles,
 * so the flood layer can draw the `ZONE_SUBTY` `FLOODWAY` polygons cross-hatched while every value the map
 * does not name keeps the layer's own `style` (hatched, say) — the mapping is exact, never a prefix match.
 * `styleLabels` names, per style, the line the KEY writes after that pattern's word (`crosshatch: "Floodway"`),
 * so a cross-hatched floodway and a hatched floodplain do not both read as the layer's one label; a style
 * with no entry of its own keeps the layer's `label`. Its keys are the five style names and its values the
 * owner's own text (1–120 characters), escaped exactly the way `label` is.
 *
 * LINES ARE THE ONE STYLE GEOMETRY DECIDES. A `line` layer draws a solid, heavier stroke (1.8 px, `BOUNDARY_INK`,
 * no fill) for roads: a `LineString`/`MultiLineString` feature is always an OPEN path (`M … L …`, never a `Z`)
 * painted `fill="none"`, and a POLYGON feature in a `line` layer is drawn as its rings stroked in that same
 * style. A line feature in any of the four AREA styles (hatch, cross-hatch, outline, dashed) is SKIPPED — a line
 * has no area to hatch, and an outline-styled road would read as a boundary — and counted ONCE PER LAYER as
 * `layer_lines_skipped:<boundarySet>:<n>` (a line wholly outside the frame is neither drawn nor counted). A
 * `styleField`/`styleMap` and `styleLabels` work on a line layer as on any layer, but every style a line layer's
 * `styleMap` names must be `line`; any other value is `bad_settings`. Road NAMES are not drawn in this version:
 * a line feature carries no centroid, so `labelField` draws nothing for it. Lines are clipped to the frame box
 * ONE SEGMENT AT A TIME (Liang-Barsky), so a road that runs off the frame and back becomes several pieces of one
 * `MultiLineString` and a piece with fewer than two positions is dropped; a grouped map clips its lines to that
 * group's own box the same way. `featureBox`/`layersBox` measure line positions too, so a line layer frames a
 * `frame: "layers"` map like any other, and the byte budget re-simplifies lines in the same passes as rings.
 * The `line` style is set apart from `outline` and `dashed` by WEIGHT and by its own key word, never by colour
 * (the drawing's ink does not change), which is what keeps a map readable for a colourblind reader.
 *
 * THE FRAME is the box the drawing is fitted to. `frame: "points"` (the default) fits the pins, so a
 * boundary set that misses them is warned as `layer_out_of_view:<id>` and left out — the pins are drawn
 * framed on themselves. `frame: "layers"` fits every loaded layer instead, and a pin outside that frame
 * is dropped and counted (`points_dropped:<n>`). Each layer's rings are CLIPPED to the frame's box
 * BEFORE any simplification (a 473-polygon set costs only what is inside the frame), then the drawing is
 * re-simplified at a doubling tolerance until it fits `MAX_SVG_BYTES`, and past that the layers' features
 * are left out in halves and counted (the shared code `choropleth_regions_dropped:<n>`, whose meaning is
 * the same: regions the byte budget could not keep).
 *
 * PINS come from the items a report's own approved `custom` step marked (`output.marks` in
 * `blocks/custom.js`):
 * `_map_shape` and `_map_label` (or the fields `points.shapeField`/`points.labelField` name). Both are
 * RE-VALIDATED here, because a stored recipe is not a promise about what a step wrote: the shape enum
 * again (`new`, `cut`, `removed`, `other`; anything else is drawn as `other`), and `^[A-Z]{1,3}[0-9]{1,4}$`
 * again — an item whose label is PRESENT but malformed is NOT drawn and is counted in `points_dropped:<n>`,
 * because the label is the pin's whole text and there is no honest way to place a pin that says something it
 * cannot read. An item with NO label at all (absent, `null`, or blank after trim) is not a pin in the first
 * place — the step never marked it — so it is skipped WITHOUT being counted: most items in a report are
 * ordinary rows, and counting them would report a drop that never happened.
 * A position that is not a finite latitude/longitude in range is dropped the same way, and so is a pin
 * past `MAX_POINTS` (300). A pin's SHAPE is its status — ▲ new, ▽ cut, ✕ removed, ● other — and it is
 * never filled by layer: the layers are the boundaries, the pins are the items.
 *
 * LABELS NEVER COLLIDE UNREADABLY. Each pin's label is tried at eight offsets around its marker; when all
 * eight are taken the label moves to the nearest free spot on a ring around the pin and a thin leader line
 * ties it back. The pin LIST under the image names every drawn pin whatever the drawing did, so a crowded
 * map still reads.
 *
 * GROUPS draw one small map per value of an item field (`groupBy`), which is what a report that lists homes
 * ZIP by ZIP wants: that ZIP's own outline, the flood and district layers CLIPPED to it, and only that ZIP's
 * pins. `groupBy.field` is an ITEM field, read by `readItemField` like every other field name; `frameSet` is
 * a boundary set id, checked against `BOUNDARY_SET_ID_RE` and read through `ctx.boundaryDir` exactly the way
 * a layer's set is (same seams, same refusal codes), and `frameKey` is the feature PROPERTY in it whose value
 * equals the group (a plain property name, as `labelField`/`styleField` are). Pins are grouped by
 * `String(value).trim()`; a value must match `GROUP_VALUE_RE` (`[A-Za-z0-9_-]`, 1–32 characters) because it
 * becomes a drawing id and an asset file name, so a pin whose value does not is left out of EVERY group map
 * and counted once (`group_value_refused:<n>`). Groups keep the order their first pin appears in, at most
 * `groupBy.max` of them (`MAX_GROUP_MAPS`, 12, and the default); the rest are counted once
 * (`groups_capped:<n>`). A group whose value matches no feature's `frameKey`, or a feature with no
 * measurable box, is skipped with its own code (`group_frame_missing:<value>`). Each drawn group is its own
 * 320×240 drawing (`GROUP_WIDTH`/`GROUP_HEIGHT`) fitted to that feature's own widened box (`widenBox`):
 * every configured layer clipped to it by the path above, then the frame feature's own OUTLINE painted after
 * the layers (so a hatch pattern never hides the edge that frames the group), then ONLY that group's pins —
 * a pin outside its own frame is dropped and counted in the one `points_dropped:<n>`. The pixel metrics are
 * shared with the full map: the only constants that depend on the width are the plot's usable box and its
 * edge test, so the smaller box is a tighter fit and nothing in the label collision changes. Every group
 * drawing carries its own id part (`lm-<idPart>-<value>-…`, so two drawings in one document never share a
 * pattern id) and its own asset pair `layered-map-<idPart>--<value>.svg`/`.png`, the PNG rendered at
 * `GROUP_WIDTH` through the same seam and kept only within `MAX_GROUP_PNG_BYTES`. The block still leaves ONE
 * section: one `#### <value>` heading, its image line and its pin list per drawn group, then the ONE key
 * (pin shapes and layer patterns) after them all, plus an `outline: <label>` line for the frame outline only
 * when the owner set `groupBy.label`.
 *
 * IT CANNOT FAIL A RUN. Every refusal is a warning with a code word — the codes are `choropleth`'s own
 * where the meaning is the same (`bad_settings`, `workspace_not_available`, `file_not_found`,
 * `path_refused`, `not_a_file`, `too_large`, `bad_json`, `bad_shape`, `read_failed`,
 * `choropleth_regions_dropped:<n>`), plus `layer_out_of_view:<boundarySet>`, `points_dropped:<n>`,
 * `png_not_drawn:<code>`, `private_layer_refused`, and the group codes `group_value_refused:<n>`,
 * `groups_capped:<n>` and `group_frame_missing:<value>` — and the section still goes into the document,
 * carrying ONE honest sentence
 * (`map_not_drawn`) when nothing at all could be drawn, so a reader learns the map is missing instead of
 * the map quietly being absent. A layer that cannot be loaded is left out and its code warned; the layers
 * that did load are still drawn.
 *
 * A PRIVATE LAYER (`servers/shared/boundary-sets.js`: a receipt with `audience: "private"`) is drawn ONLY on
 * a run whose delivery can never mint a public link (`reports/private-layers.js`
 * `deliveryCanMintPublicLink`: `crow_only`/`dashboard`, or a mail whose tier is `c`, the owner's own
 * dashboard page). The run's verified live set (`ctx.live`) is what that judgement is made with when there
 * is one, and only otherwise the report row; anything unknown or unreadable refuses. A refused private layer
 * is left out like a layer that did not load (`private_layer_refused`, once) and the rest of the map is
 * drawn. A private layer that WAS drawn marks the block's own answer `privateLayers: true`, which
 * `blocks/run-recipe.js` carries up to the run's mail seal (`reports/mail-seal.js`) so no public `/r/`
 * token is ever minted for that run; the flag never reaches the document, the key or the drawing.
 *
 * A GATED PREVIEW READS NOTHING: when the owner has not approved this block (`ctx.blockUnapproved`), the
 * block returns its input untouched — no file is opened, no section is added and no warning is recorded.
 *
 * THE DRAWING, and why it is safe: one `<svg>` with a background, one `<g class="lm-layer"
 * data-layer="<index>">` per drawn layer (the index is the layer's position in the SETTINGS, an index and
 * never owner text), the layer's own label as that group's `<title>` FIRST CHILD (escaped: the run pages
 * read it back to label the layer switches, so the switch text is the owner's label and never derived
 * from anything else), one `<path>` per feature, one `<g class="lm-pins">` LAST, and the hatch `<pattern>`
 * defs those layers actually use. Draw order is hatch and cross-hatch layers first, then lines (so a road never
 * hides an edge), then outlines, then dashed outlines, then the pins on top. Every attribute value is written BY THIS MODULE; every text node
 * and data-bearing attribute goes through `escXml`. There is no `<script>`, no `<a>`, no
 * `href`/`xlink:href`, no `<image>`, no `<foreignObject>`, no `<!ENTITY>`, no event attribute, no font or
 * CSS import, and no `url(...)` but a `url(#lm-…)` pattern of the drawing's own — which is what
 * `render/svg-png.js` checks before it renders (a group drawing's id carries the group's value,
 * `lm-<idPart>-<value>-hatch`, so two drawings in one document never share a pattern id). The key and the
 * pin list are markdown: every owner string goes through `escapeRecipeText`, so a bare host in an address
 * stays text instead of becoming a link the recipe never named.
 *
 * THE PNG. Mail clients strip an inline SVG, so the drawing is also rendered through `render/svg-png.js`
 * (at most 640 px wide and 300 KB, and 320 px and `MAX_GROUP_PNG_BYTES` for a group drawing) and carried as
 * `layered-map-<blockId>.png` (`layered-map-<idPart>--<value>.png` for a group's); the document's image line
 * names the PNG when it was drawn and the SVG when it was not, and a refusal is one warning,
 * `png_not_drawn:<code>`. The report still goes out with its SVG.
 *
 * THE COPY lives in `LAYERED_MAP_COPY` (EN and ES, the shape `reports/recipient-copy.js` uses): the four
 * pin key lines, the five pattern words and the one failure sentence, and nothing else — the title, the
 * layer labels and the attribution are the owner's own text. The document writes the EN column today,
 * because no report document anywhere carries a language (every other fixed line is English); the ES
 * column ships complete and pinned so a language field can switch it on without new wording.
 */
import {
  BOUNDARY_SET_ID_RE, loadBoundarySet, simplifyGeometry,
} from "../../../../shared/boundary-sets.js";
import { PRIVATE_LAYER_REFUSED, deliveryCanMintPublicLink } from "../../private-layers.js";
import { MAP_LABEL_FIELD, MAP_SHAPE_FIELD, escapeRecipeText, readItemField } from "../../document.js";
import { MARK_LABEL_RE, MARK_SHAPES } from "../custom.js";
import { svgToPng } from "../../render/svg-png.js";
import { escXml, n2, numberOf } from "./svg-common.js";

/** The plot's own box, the same size `map.js` and `choropleth.js` draw in. */
const WIDTH = 640;
const HEIGHT = 400;

/** One group drawing's box: a small map per group, so a dozen of them still read on one page. */
export const GROUP_WIDTH = 320;
export const GROUP_HEIGHT = 240;

/** The most group drawings one block draws: `groupBy.max`, and what a `groupBy` without one gets. */
export const MAX_GROUP_MAPS = 12;

/** One group drawing's PNG budget: a small bitmap, so a page of group maps still fits an email. */
export const MAX_GROUP_PNG_BYTES = 80_000;

/** A group's value becomes a drawing id and an asset name, so it is letters, digits, `_` and `-` only. */
const GROUP_VALUE_RE = /^[A-Za-z0-9_-]{1,32}$/;

/** The frame's padding, as a fraction of each dimension (the plan's 4%). */
const PAD_FRAC = 0.04;

/** The full map's plot: the box an ungrouped drawing is fitted to. */
const PLOT = Object.freeze({ width: WIDTH, height: HEIGHT });

/** The most layers one map draws (the plan's cap). */
export const MAX_LAYERS = 8;

/** How many pins one map draws. Past the cap the remaining items are left out, and counted. */
export const MAX_POINTS = 300;

/** The asset budget: one SVG is one asset, and a recipient view drops one over 1 MB. */
export const MAX_SVG_BYTES = 400 * 1024;

/** The longest title, attribution and owner-written layer label the settings may carry. */
export const MAX_TITLE = 120;
export const MAX_ATTRIBUTION = 300;
export const MAX_LAYER_LABEL = 60;

/** The longest owner-written name one style's key line may carry (`styleLabels[style]`). */
export const MAX_STYLE_LABEL = 120;

/** The longest item/property field name a setting may carry. */
const MAX_FIELD = 200;

/** The most entries one layer's `styleMap` may carry, and the longest property value it may key. */
const MAX_STYLE_MAP = 64;
const MAX_STYLE_MAP_KEY = 120;

/** How much of a long attribution is drawn inside the image (the key under it carries the whole line). */
const IMAGE_ATTRIBUTION_MAX = 110;

/** A feature label's most characters, and the most labels one layer draws (a readable number of them). */
const LABEL_MAX = 24;
export const MAX_FEATURE_LABELS = 200;

/** How many re-simplification passes the budget may spend before features are left out (as choropleth). */
const MAX_RESIMPLIFY = 4;

/**
 * How many redraws the byte-budget loop may spend IN TOTAL (re-simplification and halving alike), so a
 * run's drawing time has a stated ceiling: one first draw plus at most this many redraws.
 */
const MAX_DRAW_PASSES = 64;

/** The first re-simplification tolerance (degrees), doubled on each further pass. */
const BASE_TOLERANCE = 0.0005;

/** A frame box with no measurable span on an axis is widened to this many degrees, centred on it. */
const MIN_FRAME_SPAN = 0.005;

/** The five layer styles, in the order the settings document them. */
export const LAYER_STYLES = Object.freeze(["outline", "dashed", "hatch", "crosshatch", "line"]);

/**
 * Which style block a layer is drawn in: both hatch patterns first, then lines, then outline, then dashed. A
 * road paints BEFORE an outline, so it never hides the edge that frames the map.
 */
const DRAW_RANK = Object.freeze({ hatch: 0, crosshatch: 0, line: 1, outline: 2, dashed: 3 });

/** The order the key lists a styleMap layer's used styles in (the same order the drawing paints them). */
const LIST_ORDER = Object.freeze(["hatch", "crosshatch", "line", "outline", "dashed"]);

/** The key's word for each style, as `LAYERED_MAP_COPY` spells it. */
const STYLE_COPY = Object.freeze({
  outline: "outline",
  dashed: "dashed_outline",
  hatch: "hatched",
  crosshatch: "cross_hatched",
  line: "line",
});

/** The glyph each shape is drawn and listed with. */
export const SHAPE_GLYPHS = Object.freeze({
  new: "▲",
  cut: "▽",
  removed: "✕",
  other: "●",
});

/** The ink the drawing uses: one dark tone for pins and boundaries, a softer one for hatching. */
const INK = "#1d1d1f";
const BOUNDARY_INK = "#33414f";
const HATCH_INK = "#5b6b7a";
const CROSS_INK = "#3f5b70";
const LABEL_INK = "#22313c";
const FRAME_INK = "#d0d0d0";

/**
 * Every word this block writes into a document, in one table (both languages complete). The four pin key
 * lines and the five pattern words are whole lines and whole words — a caller appends a layer label after a
 * pattern word, and nothing else — and `map_not_drawn` is the one failure sentence. `line` is a line layer's
 * key word: the key line reads `line: <the owner's own layer label>` (`línea: …` in ES), like every other
 * style's, so the word is the only new copy and the label stays the owner's.
 */
export const LAYERED_MAP_COPY = Object.freeze({
  en: Object.freeze({
    new: "▲ new",
    cut: "▽ price cut",
    removed: "✕ removed",
    other: "● other",
    hatched: "hatched",
    cross_hatched: "cross-hatched",
    line: "line",
    dashed_outline: "dashed outline",
    outline: "outline",
    map_not_drawn: "The map could not be drawn this time.",
  }),
  es: Object.freeze({
    new: "▲ nueva",
    cut: "▽ bajó de precio",
    removed: "✕ retirada",
    other: "● otra",
    hatched: "rayado",
    cross_hatched: "rayado cruzado",
    line: "línea",
    dashed_outline: "contorno discontinuo",
    outline: "contorno",
    map_not_drawn: "Esta vez no se pudo dibujar el mapa.",
  }),
});

/** The column the document writes today: no report document carries a language yet. */
const COPY = LAYERED_MAP_COPY.en;

/** The settings this block knows; anything else is `bad_settings` at run time and its own name at save. */
const KNOWN_SETTINGS = Object.freeze(["title", "layers", "points", "frame", "attribution", "groupBy"]);

/** The keys `groupBy` knows: the item field, the frame set and its property, the cap, and a key label. */
const KNOWN_GROUP_SETTINGS = Object.freeze(["field", "frameSet", "frameKey", "max", "label"]);

/** The keys a layer entry knows. */
const KNOWN_LAYER_SETTINGS = Object.freeze([
  "boundarySet", "style", "label", "labelField", "styleField", "styleMap", "styleLabels",
]);

/** The keys `points` knows. */
const KNOWN_POINT_SETTINGS = Object.freeze([
  "latField", "lonField", "shapeField", "labelField", "addressField",
]);

/** The frame modes, and the default. */
const FRAME_MODES = Object.freeze(["points", "layers"]);
const DEFAULT_FRAME = "points";

function isPlainObject(value) {
  return value != null && typeof value === "object" && !Array.isArray(value);
}

/** Is this a usable item field name? A non-empty string within the cap, read by `readItemField`. */
function fieldName(value) {
  return typeof value === "string" && value.trim() !== "" && value.length <= MAX_FIELD;
}

/** Is this a usable property name (the same shape, read from a feature's own `properties`)? */
function propertyName(value) {
  return fieldName(value);
}

/** The field tokens `validate` answers: the setting's own name, never prose. */
function validate(settings) {
  if (!isPlainObject(settings)) return ["settings"];
  const errors = [];
  for (const key of Object.keys(settings)) {
    if (!KNOWN_SETTINGS.includes(key)) errors.push(key);
  }
  if (typeof settings.title !== "string" || !settings.title.trim() || settings.title.length > MAX_TITLE) {
    errors.push("title");
  }

  if (Object.hasOwn(settings, "layers")) {
    if (!Array.isArray(settings.layers)) {
      errors.push("layers");
    } else if (settings.layers.length > MAX_LAYERS) {
      errors.push("layers");
    } else {
      settings.layers.forEach((layer, index) => {
        const path = `layers[${index}]`;
        if (!isPlainObject(layer)) {
          errors.push(path);
          return;
        }
        for (const key of Object.keys(layer)) {
          if (!KNOWN_LAYER_SETTINGS.includes(key)) errors.push(`${path}.${key}`);
        }
        if (typeof layer.boundarySet !== "string" || !BOUNDARY_SET_ID_RE.test(layer.boundarySet)) {
          errors.push(`${path}.boundarySet`);
        }
        if (typeof layer.style !== "string" || !LAYER_STYLES.includes(layer.style)) {
          errors.push(`${path}.style`);
        }
        if (typeof layer.label !== "string" || !layer.label.trim()
          || layer.label.length > MAX_LAYER_LABEL) {
          errors.push(`${path}.label`);
        }
        if (Object.hasOwn(layer, "labelField") && !propertyName(layer.labelField)) {
          errors.push(`${path}.labelField`);
        }
        if (Object.hasOwn(layer, "styleLabels")) {
          const labels = layer.styleLabels;
          if (!isPlainObject(labels)) {
            errors.push(`${path}.styleLabels`);
          } else {
            for (const [style, text] of Object.entries(labels)) {
              // A style name is one of the four, never owner text; the label is the owner's own line.
              if (!LAYER_STYLES.includes(style)
                || typeof text !== "string" || !text.trim() || text.length > MAX_STYLE_LABEL) {
                errors.push(`${path}.styleLabels`);
                break;
              }
            }
          }
        }
        const hasField = Object.hasOwn(layer, "styleField");
        const hasMap = Object.hasOwn(layer, "styleMap");
        if (hasField !== hasMap) {
          // One without the other decides nothing: the pair is the feature's style rule.
          errors.push(`${path}.${hasField ? "styleMap" : "styleField"}`);
        } else if (hasField) {
          if (!propertyName(layer.styleField)) errors.push(`${path}.styleField`);
          const map = layer.styleMap;
          if (!isPlainObject(map)) {
            errors.push(`${path}.styleMap`);
          } else {
            const entries = Object.entries(map);
            if (entries.length > MAX_STYLE_MAP) errors.push(`${path}.styleMap`);
            for (const [key, style] of entries) {
              if (!key.trim() || key.length > MAX_STYLE_MAP_KEY
                || typeof style !== "string" || !LAYER_STYLES.includes(style)) {
                errors.push(`${path}.styleMap`);
                break;
              }
            }
            // A line layer's mapping may only say `line`: a road drawn as an outline would read as a boundary,
            // and a line has no area to hatch.
            if (layer.style === "line" && entries.some(([, style]) => style !== "line")) {
              errors.push(`${path}.styleMap`);
            }
          }
        }
      });
    }
  }

  if (Object.hasOwn(settings, "points")) {
    const points = settings.points;
    if (!isPlainObject(points)) {
      errors.push("points");
    } else {
      for (const key of Object.keys(points)) {
        if (!KNOWN_POINT_SETTINGS.includes(key)) errors.push(`points.${key}`);
      }
      for (const field of ["latField", "lonField"]) {
        if (!fieldName(points[field])) errors.push(`points.${field}`);
      }
      for (const field of ["shapeField", "labelField", "addressField"]) {
        if (Object.hasOwn(points, field) && !fieldName(points[field])) errors.push(`points.${field}`);
      }
    }
  }

  if (Object.hasOwn(settings, "frame")
    && (typeof settings.frame !== "string" || !FRAME_MODES.includes(settings.frame))) {
    errors.push("frame");
  }
  if (Object.hasOwn(settings, "attribution")
    && (typeof settings.attribution !== "string" || settings.attribution.length > MAX_ATTRIBUTION)) {
    errors.push("attribution");
  }

  if (Object.hasOwn(settings, "groupBy")) {
    const group = settings.groupBy;
    if (!isPlainObject(group)) {
      errors.push("groupBy");
    } else {
      for (const key of Object.keys(group)) {
        if (!KNOWN_GROUP_SETTINGS.includes(key)) errors.push(`groupBy.${key}`);
      }
      if (!fieldName(group.field)) errors.push("groupBy.field");
      // The frame set is an ID and its property a plain property name: the same rules layers already obey.
      if (typeof group.frameSet !== "string" || !BOUNDARY_SET_ID_RE.test(group.frameSet)) {
        errors.push("groupBy.frameSet");
      }
      if (!propertyName(group.frameKey)) errors.push("groupBy.frameKey");
      if (Object.hasOwn(group, "max")
        && !(Number.isInteger(group.max) && group.max >= 1 && group.max <= MAX_GROUP_MAPS)) {
        errors.push("groupBy.max");
      }
      if (Object.hasOwn(group, "label")
        && (typeof group.label !== "string" || !group.label.trim()
          || group.label.length > MAX_LAYER_LABEL)) {
        errors.push("groupBy.label");
      }
    }
  }
  return [...new Set(errors)];
}

/** The block id as a drawing's own id part: letters, digits, `_` and `-`, nothing else. */
function idPart(blockId) {
  const cleaned = String(blockId == null ? "" : blockId).replace(/[^A-Za-z0-9_-]/g, "");
  return cleaned || "block";
}

/** Owner text cut for drawing inside the image; the key under it carries the whole line. */
function imageText(value) {
  const text = String(value);
  return text.length > IMAGE_ATTRIBUTION_MAX ? `${text.slice(0, IMAGE_ATTRIBUTION_MAX)}…` : text;
}

/** A drawn label, cut to `LABEL_MAX` characters (the ellipsis is added, never counted). */
function shortLabel(label) {
  const text = String(label);
  return text.length > LABEL_MAX ? `${text.slice(0, LABEL_MAX)}…` : text;
}

/**
 * The test seam this block takes, exactly the way the executor hands its own seams over: a dep is honoured
 * only under `deps.testSeams === true`, so no caller can replace the loader or the renderer in production.
 */
function seamOf(ctx, name, fallback) {
  const deps = ctx?.deps;
  if (deps != null && deps.testSeams === true && typeof deps[name] === "function") return deps[name];
  return fallback;
}

/* --------------------------------------------------------------------------------- the frame box */

/** An empty lon/lat box. */
function emptyBox() {
  return { minLon: Infinity, minLat: Infinity, maxLon: -Infinity, maxLat: -Infinity };
}

/** Grow a box by one position; a non-finite position changes nothing. */
function extendBox(box, lon, lat) {
  if (!Number.isFinite(lon) || !Number.isFinite(lat)) return box;
  if (lon < box.minLon) box.minLon = lon;
  if (lon > box.maxLon) box.maxLon = lon;
  if (lat < box.minLat) box.minLat = lat;
  if (lat > box.maxLat) box.maxLat = lat;
  return box;
}

/** Is this box measurable (it was grown at least once)? */
function boxIsSet(box) {
  return Number.isFinite(box.minLon) && Number.isFinite(box.minLat);
}

/** Does a position sit inside the box (edges included)? */
function insideBox(box, lon, lat) {
  return lon >= box.minLon && lon <= box.maxLon && lat >= box.minLat && lat <= box.maxLat;
}

/** The pins' own bounds, or null when there are none. */
function pointsBox(pins) {
  const box = emptyBox();
  for (const pin of pins) extendBox(box, pin.lon, pin.lat);
  return boxIsSet(box) ? box : null;
}

/** Every ring a Polygon or MultiPolygon carries, as polygons of rings. */
function polygonsOf(geometry) {
  if (!isPlainObject(geometry) || !Array.isArray(geometry.coordinates)) return [];
  if (geometry.type === "Polygon") return [geometry.coordinates];
  if (geometry.type === "MultiPolygon") return geometry.coordinates;
  return [];
}

/**
 * The open lines a LineString/MultiLineString carries, or null for a geometry that is not a line. This is what
 * decides how a feature is drawn: a line is an open path, and an area style skips it.
 */
function linesOf(geometry) {
  if (!isPlainObject(geometry) || !Array.isArray(geometry.coordinates)) return null;
  if (geometry.type === "LineString") return [geometry.coordinates];
  if (geometry.type === "MultiLineString") return geometry.coordinates;
  return null;
}

/** Is this geometry a line (a road) rather than an area? */
function isLineGeometry(geometry) {
  return linesOf(geometry) !== null;
}

/**
 * Every position one geometry carries, line or area, handed to `visit` in the geometry's own order. A line's
 * positions are visited exactly as a ring's are, so a box measured over a line layer is the box over its roads.
 */
function forEachPosition(geometry, visit) {
  const lines = linesOf(geometry);
  if (lines) {
    for (const line of lines) {
      if (!Array.isArray(line)) continue;
      for (const position of line) if (Array.isArray(position)) visit(position);
    }
    return;
  }
  for (const polygon of polygonsOf(geometry)) {
    if (!Array.isArray(polygon)) continue;
    for (const ring of polygon) {
      if (!Array.isArray(ring)) continue;
      for (const position of ring) if (Array.isArray(position)) visit(position);
    }
  }
}

/** The bounds of every feature of every loaded set, or null when there is nothing to measure. */
function layersBox(layers) {
  const box = emptyBox();
  const visit = (position) => {
    extendBox(box, position[0], position[1]);
  };
  for (const layer of layers) {
    for (const feature of layer.set.features) forEachPosition(feature.geometry, visit);
  }
  return boxIsSet(box) ? box : null;
}

/** A box with no measurable span is widened, centred, so the fit and the clip are both defined. */
function widenBox(box) {
  const out = { ...box };
  if (out.maxLon - out.minLon <= 0) {
    const mid = (out.minLon + out.maxLon) / 2;
    out.minLon = mid - MIN_FRAME_SPAN / 2;
    out.maxLon = mid + MIN_FRAME_SPAN / 2;
  }
  if (out.maxLat - out.minLat <= 0) {
    const mid = (out.minLat + out.maxLat) / 2;
    out.minLat = mid - MIN_FRAME_SPAN / 2;
    out.maxLat = mid + MIN_FRAME_SPAN / 2;
  }
  return out;
}

/**
 * The equirectangular fit of a frame box into the plot, corrected by cos(mid latitude) so a degree of
 * longitude is not drawn as long as a degree of latitude. A flat range cannot happen (the box is widened
 * first), so every division here is by a positive number.
 *
 * `plot` is the box the drawing is fitted to: the full map, or one group's small one. It is the only thing a
 * group drawing changes about the fit — the padding stays the same fraction of each dimension.
 *
 * @param {{minLon: number, minLat: number, maxLon: number, maxLat: number}} box
 * @param {{width: number, height: number}} [plot]
 * @returns {(lat: number, lon: number) => {x: number, y: number}}
 */
function makeProjector(box, plot = PLOT) {
  const usableW = plot.width * (1 - 2 * PAD_FRAC);
  const usableH = plot.height * (1 - 2 * PAD_FRAC);
  const midLat = (box.minLat + box.maxLat) / 2;
  const lonK = Math.max(Math.abs(Math.cos((midLat * Math.PI) / 180)), 1e-6);
  const effW = (box.maxLon - box.minLon) * lonK;
  const effH = box.maxLat - box.minLat;
  const scale = Math.min(usableW / Math.max(effW, 1e-9), usableH / Math.max(effH, 1e-9));
  const mapW = effW * scale;
  const mapH = effH * scale;
  const offX = (plot.width - mapW) / 2;
  const offY = (plot.height - mapH) / 2;
  return (lat, lon) => ({
    x: offX + (lon - box.minLon) * lonK * scale,
    y: offY + (box.maxLat - lat) * scale,
  });
}

/* -------------------------------------------------------------------------------------- clipping */

/** One edge of the clip rectangle: inside, and where a crossing segment meets the edge. */
const CLIP_EDGES = Object.freeze([
  {
    inside: (p, box) => p[0] >= box.minLon,
    meet: (from, to, box) => {
      const t = (box.minLon - from[0]) / (to[0] - from[0]);
      return [box.minLon, from[1] + (to[1] - from[1]) * t];
    },
  },
  {
    inside: (p, box) => p[0] <= box.maxLon,
    meet: (from, to, box) => {
      const t = (box.maxLon - from[0]) / (to[0] - from[0]);
      return [box.maxLon, from[1] + (to[1] - from[1]) * t];
    },
  },
  {
    inside: (p, box) => p[1] >= box.minLat,
    meet: (from, to, box) => {
      const t = (box.minLat - from[1]) / (to[1] - from[1]);
      return [from[0] + (to[0] - from[0]) * t, box.minLat];
    },
  },
  {
    inside: (p, box) => p[1] <= box.maxLat,
    meet: (from, to, box) => {
      const t = (box.maxLat - from[1]) / (to[1] - from[1]);
      return [from[0] + (to[0] - from[0]) * t, box.maxLat];
    },
  },
]);

/**
 * One ring clipped to the box (Sutherland-Hodgman, four edges), returned CLOSED, or null when nothing of
 * it is inside. The input is the file's own closed ring; the output's first and last positions are the
 * same numbers, which is what `simplifyGeometry` requires of a ring.
 *
 * @param {number[][]} ring
 * @param {object} box
 * @returns {number[][]|null}
 */
function clipRing(ring, box) {
  if (!Array.isArray(ring) || ring.length < 4) return null;
  let points = ring.slice(0, -1);
  if (!points.length) return null;
  for (const edge of CLIP_EDGES) {
    if (!points.length) return null;
    const out = [];
    for (let index = 0; index < points.length; index += 1) {
      const current = points[index];
      const previous = points[(index - 1 + points.length) % points.length];
      const currentIn = edge.inside(current, box);
      const previousIn = edge.inside(previous, box);
      if (currentIn) {
        if (!previousIn) out.push(edge.meet(previous, current, box));
        out.push(current);
      } else if (previousIn) {
        out.push(edge.meet(previous, current, box));
      }
    }
    points = out;
  }
  if (points.length < 3) return null;
  // Drop a run of identical positions at the seam, then close the ring on its own first position.
  const cleaned = [];
  for (const point of points) {
    const last = cleaned[cleaned.length - 1];
    if (!last || last[0] !== point[0] || last[1] !== point[1]) cleaned.push(point);
  }
  if (cleaned.length && cleaned[0][0] === cleaned[cleaned.length - 1][0]
    && cleaned[0][1] === cleaned[cleaned.length - 1][1]) {
    cleaned.pop();
  }
  if (cleaned.length < 3) return null;
  const closed = cleaned.map((point) => [point[0], point[1]]);
  closed.push([cleaned[0][0], cleaned[0][1]]);
  return closed;
}

/**
 * Liang-Barsky: the parameter range `[t0, t1]` of the segment `from`->`to` that lies inside the box, or null
 * when no part of it does. This is what turns a road that runs off the frame into the pieces inside it.
 *
 * @param {number[]} from
 * @param {number[]} to
 * @param {object} box
 * @returns {{t0: number, t1: number}|null}
 */
function clipSegmentRange(from, to, box) {
  const dx = to[0] - from[0];
  const dy = to[1] - from[1];
  let t0 = 0;
  let t1 = 1;
  // One [p, q] pair per edge: left, right, bottom and top of the box.
  const edges = [
    [-dx, from[0] - box.minLon],
    [dx, box.maxLon - from[0]],
    [-dy, from[1] - box.minLat],
    [dy, box.maxLat - from[1]],
  ];
  for (const [p, q] of edges) {
    if (p === 0) {
      // Parallel to this edge: wholly inside it, or wholly outside the box.
      if (q < 0) return null;
      continue;
    }
    const r = q / p;
    if (p < 0) {
      if (r > t1) return null;
      if (r > t0) t0 = r;
    } else {
      if (r < t0) return null;
      if (r < t1) t1 = r;
    }
  }
  return { t0, t1 };
}

/**
 * One open line clipped to the box: the pieces of it that are inside, each with at least two positions AND at
 * least two DISTINCT ones. A line that leaves the frame and comes back is two pieces, which is what makes one
 * road several `MultiLineString` members; a line that only grazes an edge or a corner is no piece at all.
 */
function clipLine(line, box) {
  const pieces = [];
  let current = [];
  const flush = () => {
    // A piece whose every position is the same one draws nothing: a segment that only TOUCHES the box has
    // `t0 === t1`, so both of its ends are that one touch point, and one point is not a road.
    const first = current[0];
    if (current.length >= 2
      && current.some((point) => point[0] !== first[0] || point[1] !== first[1])) {
      pieces.push(current);
    }
    current = [];
  };
  for (let index = 0; index < line.length - 1; index += 1) {
    const from = line[index];
    const to = line[index + 1];
    const range = clipSegmentRange(from, to, box);
    if (!range) {
      // The segment is wholly outside the box, so the run being built ends here.
      flush();
      continue;
    }
    const at = (t) => [from[0] + (to[0] - from[0]) * t, from[1] + (to[1] - from[1]) * t];
    // A parameter AT AN END keeps the input position itself. `from + (to - from) * 1` is not always the same
    // double as `to`, and ONE ulp of difference is enough for the `last !== start` test below to flush and
    // split a continuous road into fragments. Only a real crossing is interpolated.
    const start = range.t0 === 0 ? [from[0], from[1]] : at(range.t0);
    const end = range.t1 === 1 ? [to[0], to[1]] : at(range.t1);
    const last = current[current.length - 1];
    if (last && (last[0] !== start[0] || last[1] !== start[1])) flush();
    if (!current.length) current.push(start);
    current.push(end);
  }
  flush();
  return pieces;
}

/** One LineString/MultiLineString's lines clipped to the box, as a MultiLineString, or null. */
function clipLines(lines, box) {
  const out = [];
  for (const line of lines) {
    if (!Array.isArray(line) || line.length < 2) continue;
    for (const piece of clipLine(line, box)) out.push(piece);
  }
  if (!out.length) return null;
  return { type: "MultiLineString", coordinates: out };
}

/** One geometry clipped to the box: rings as a MultiPolygon, lines as a MultiLineString, or null. */
function clipGeometry(geometry, box) {
  const lines = linesOf(geometry);
  if (lines) return clipLines(lines, box);
  const polygons = [];
  for (const polygon of polygonsOf(geometry)) {
    if (!Array.isArray(polygon)) continue;
    const rings = [];
    for (const ring of polygon) {
      const clipped = clipRing(ring, box);
      if (clipped) rings.push(clipped);
    }
    if (rings.length) polygons.push(rings);
  }
  if (!polygons.length) return null;
  return { type: "MultiPolygon", coordinates: polygons };
}

/** The bounds of one feature's positions, so a feature far outside the frame is skipped unclipped. */
function featureBox(geometry) {
  const box = emptyBox();
  forEachPosition(geometry, (position) => {
    extendBox(box, position[0], position[1]);
  });
  return boxIsSet(box) ? box : null;
}

/** Do two boxes overlap (a shared edge counts)? */
function boxesTouch(a, b) {
  return a.minLon <= b.maxLon && b.minLon <= a.maxLon && a.minLat <= b.maxLat && b.minLat <= a.maxLat;
}

/** One simplification, kept whole when the geometry refuses one (a drawing always has a shape to draw). */
function simplifySafely(geometry, tolerance) {
  try {
    return simplifyGeometry(geometry, tolerance);
  } catch {
    return geometry;
  }
}

/* ------------------------------------------------------------------------------------ the layers */

/** The style one feature is drawn with: its `styleField` value's mapping, else the layer's own style. */
export function styleFor(properties, layer) {
  if (layer && layer.styleField && isPlainObject(layer.styleMap)
    && isPlainObject(properties) && Object.hasOwn(properties, layer.styleField)) {
    const raw = properties[layer.styleField];
    const key = raw == null ? "" : String(raw).trim();
    if (key && Object.hasOwn(layer.styleMap, key)) {
      const mapped = layer.styleMap[key];
      if (LAYER_STYLES.includes(mapped)) return mapped;
    }
  }
  return layer && LAYER_STYLES.includes(layer.style) ? layer.style : "outline";
}

/** The shoelace area and centroid of a ring of positions (degree units). */
function ringStats(ring) {
  let twiceArea = 0;
  let cx = 0;
  let cy = 0;
  for (let index = 0; index < ring.length - 1; index += 1) {
    const a = ring[index];
    const b = ring[index + 1];
    const cross = a[0] * b[1] - b[0] * a[1];
    twiceArea += cross;
    cx += (a[0] + b[0]) * cross;
    cy += (a[1] + b[1]) * cross;
  }
  const area = twiceArea / 2;
  if (!(Math.abs(area) > 1e-12)) {
    const points = ring.slice(0, -1);
    if (!points.length) return null;
    let sumLon = 0;
    let sumLat = 0;
    for (const point of points) {
      sumLon += point[0];
      sumLat += point[1];
    }
    return { area: 0, lon: sumLon / points.length, lat: sumLat / points.length };
  }
  return { area: Math.abs(area), lon: cx / (6 * area), lat: cy / (6 * area) };
}

/**
 * A feature's label point: the centroid of its largest polygon (by outer-ring area), or the mean of that
 * ring's positions when it has no measurable area. Null when the geometry carries no ring at all.
 */
function centroidOf(geometry) {
  let best = null;
  for (const polygon of polygonsOf(geometry)) {
    const outer = Array.isArray(polygon) ? polygon[0] : null;
    if (!Array.isArray(outer) || outer.length < 4) continue;
    const stats = ringStats(outer);
    if (!stats) continue;
    if (!best || stats.area > best.area) best = stats;
  }
  return best ? { lon: best.lon, lat: best.lat } : null;
}

/**
 * One layer, ready to draw: every feature that survives the clip, with the style it is drawn in and the
 * label (if any) it carries. A feature entirely outside the frame is skipped before any clipping work; an
 * empty answer is what `layer_out_of_view` reports. Labels are capped at `MAX_FEATURE_LABELS` and a label
 * whose feature centroid is outside the frame is skipped, so a label always sits over its own region.
 *
 * GEOMETRY DECIDES HOW A FEATURE DRAWS. A line (road) feature whose style resolves to anything but `line` is
 * SKIPPED and counted in `skippedLines` — the caller warns `layer_lines_skipped:<boundarySet>:<n>` once per
 * layer — because a line has no area to hatch and an outline-styled road would read as a boundary. A line that
 * is wholly outside the frame is not drawn and is NOT counted: nothing was dropped that the frame would show.
 * A line feature whose style is `line` is clipped like any feature and drawn as an open path; a polygon in a
 * `line` layer keeps its rings and is stroked in the line style.
 *
 * @param {object} layer the layer's entry in the settings
 * @param {object} set the loaded boundary set
 * @param {object} box the frame box
 * @returns {{features: object[], skippedLines: number}}
 */
export function prepareLayer(layer, set, box) {
  const features = [];
  let labels = 0;
  let skippedLines = 0;
  for (const feature of set.features) {
    const bounds = featureBox(feature.geometry);
    if (!bounds || !boxesTouch(bounds, box)) continue;
    const style = styleFor(feature.properties, layer);
    if (isLineGeometry(feature.geometry) && style !== "line") {
      skippedLines += 1;
      continue;
    }
    const geometry = clipGeometry(feature.geometry, box);
    if (!geometry) continue;
    let label = "";
    let centroid = null;
    if (layer.labelField && labels < MAX_FEATURE_LABELS) {
      const raw = feature.properties?.[layer.labelField];
      const text = raw == null ? "" : String(raw).trim();
      if (text) {
        const at = centroidOf(feature.geometry);
        if (at && insideBox(box, at.lon, at.lat)) {
          label = shortLabel(text);
          centroid = at;
          labels += 1;
        }
      }
    }
    features.push({ key: feature.key, properties: feature.properties, geometry, style, label, centroid });
  }
  return { features, skippedLines };
}

/* -------------------------------------------------------------------------------------- the pins */

/**
 * Every item as a pin, or dropped and counted.
 *
 * A pin is `{label, shape, lat, lon, address}`. `_map_shape` (or the field the settings name) must be one
 * of the four shapes; anything else is `other`, because the pin still has a place on the map.
 * `_map_label` must match `^[A-Z]{1,3}[0-9]{1,4}$`: an item whose label is present but malformed is NOT
 * drawn and IS counted (the label is the pin's whole text), nor is one without a finite position in range,
 * nor one past `MAX_POINTS`. An item with NO label at all (absent, `null`, or blank after trim) is not a pin
 * — the step never marked it — so it is skipped and is NOT counted.
 *
 * `groupField` is the one optional extra: when the settings name a `groupBy.field`, each pin carries that
 * item's value as `group` (its text, trimmed), and a pin read without one carries no `group` key at all — so
 * an ungrouped map's pins are exactly what they were.
 *
 * @param {*[]} items
 * @param {{latField: string, lonField: string, shapeField: string, labelField: string,
 *   addressField: string}} fields
 * @param {string} [groupField] the item field a grouped map groups by
 * @returns {{pins: object[], dropped: number}}
 */
export function readPins(items, fields, groupField = "") {
  const pins = [];
  let dropped = 0;
  for (const item of items) {
    const rawLabel = readItemField(item, fields.labelField);
    // No label at all is not a pin: the step never marked this item, so nothing was dropped.
    if (rawLabel == null || (typeof rawLabel === "string" && rawLabel.trim() === "")) continue;
    if (typeof rawLabel !== "string" || !MARK_LABEL_RE.test(rawLabel)) {
      dropped += 1;
      continue;
    }
    const lat = numberOf(readItemField(item, fields.latField));
    const lon = numberOf(readItemField(item, fields.lonField));
    if (lat == null || lon == null || lat < -90 || lat > 90 || lon < -180 || lon > 180) {
      dropped += 1;
      continue;
    }
    if (pins.length >= MAX_POINTS) {
      dropped += 1;
      continue;
    }
    const rawShape = readItemField(item, fields.shapeField);
    const shape = typeof rawShape === "string" && MARK_SHAPES.includes(rawShape) ? rawShape : "other";
    const rawAddress = fields.addressField ? readItemField(item, fields.addressField) : undefined;
    const pin = {
      label: rawLabel,
      shape,
      lat,
      lon,
      address: rawAddress == null ? "" : String(rawAddress).trim(),
    };
    if (groupField) {
      // A missing value is NOT the text "undefined": it is no group at all, and is counted as refused.
      const rawGroup = readItemField(item, groupField);
      pin.group = rawGroup == null ? "" : String(rawGroup).trim();
    }
    pins.push(pin);
  }
  return { pins, dropped };
}

/** A pin's label split into its letter prefix and its number, for a readable list order. */
function labelParts(label) {
  const match = /^([A-Z]{1,3})([0-9]{1,4})$/.exec(label);
  return match ? { letters: match[1], number: Number(match[2]) } : { letters: label, number: 0 };
}

/** The pin order the drawing and the list both use: layer letter, then number, then the label itself. */
export function comparePins(a, b) {
  const left = labelParts(a.label);
  const right = labelParts(b.label);
  if (left.letters !== right.letters) return left.letters < right.letters ? -1 : 1;
  if (left.number !== right.number) return left.number - right.number;
  return a.label < b.label ? -1 : (a.label > b.label ? 1 : 0);
}

/* ----------------------------------------------------------------------------------- the drawing */

/** One hatch def, with a white ground so the mat shows on a white map, and its own `lm-`-named id. */
function patternDef(id, style) {
  if (style === "crosshatch") {
    return `<pattern id="${id}" width="7" height="7" patternUnits="userSpaceOnUse">`
      + '<rect x="0" y="0" width="7" height="7" fill="#e4ebf1"/>'
      + `<line x1="0" y1="7" x2="7" y2="0" stroke="${CROSS_INK}" stroke-width="1"/>`
      + `<line x1="0" y1="0" x2="7" y2="7" stroke="${CROSS_INK}" stroke-width="1"/>`
      + "</pattern>";
  }
  return `<pattern id="${id}" width="8" height="8" patternUnits="userSpaceOnUse">`
    + '<rect x="0" y="0" width="8" height="8" fill="#eef3f7"/>'
    + `<line x1="0" y1="8" x2="8" y2="0" stroke="${HATCH_INK}" stroke-width="1.1"/>`
    + "</pattern>";
}

/** How one style is painted: a pattern of the drawing's own, an outline, or a dashed outline. A `line` is the
 *  road style: no fill and a heavier solid stroke, told apart from `outline` by weight and by its key word. */
function paintFor(style, prefix) {
  if (style === "line") {
    return { fill: "none", stroke: BOUNDARY_INK, width: 1.8, dash: "" };
  }
  if (style === "hatch") {
    return { fill: `url(#${prefix}-hatch)`, stroke: HATCH_INK, width: 0.5, dash: "" };
  }
  if (style === "crosshatch") {
    return { fill: `url(#${prefix}-crosshatch)`, stroke: CROSS_INK, width: 0.6, dash: "" };
  }
  if (style === "dashed") {
    return { fill: "none", stroke: BOUNDARY_INK, width: 1.3, dash: ' stroke-dasharray="5 3"' };
  }
  return { fill: "none", stroke: BOUNDARY_INK, width: 0.8, dash: "" };
}

/**
 * One geometry's rings as one path's `d`, with `fill-rule="evenodd"` so a hole stays a hole. A line geometry
 * becomes OPEN subpaths instead — one `M` per line, `L` for every position after it and never a `Z` — so a road
 * is a stroke and never an area.
 */
function pathData(geometry, project) {
  const lines = linesOf(geometry);
  if (lines) {
    let d = "";
    for (const line of lines) {
      if (!Array.isArray(line)) continue;
      for (let index = 0; index < line.length; index += 1) {
        const position = line[index];
        const at = project(position[1], position[0]);
        d += `${index === 0 ? "M" : "L"}${n2(at.x)},${n2(at.y)}`;
      }
    }
    return d;
  }
  let d = "";
  for (const polygon of polygonsOf(geometry)) {
    for (const ring of polygon) {
      if (!Array.isArray(ring)) continue;
      for (let index = 0; index < ring.length; index += 1) {
        const position = ring[index];
        const at = project(position[1], position[0]);
        d += `${index === 0 ? "M" : "L"}${n2(at.x)},${n2(at.y)}`;
      }
      d += "Z";
    }
  }
  return d;
}

/** One pin's marker: the shape that says its status, never filled by layer. */
function pinMarker(pin, at) {
  const x = n2(at.x);
  const y = n2(at.y);
  if (pin.shape === "new") {
    return `<path class="lm-pin lm-pin-new" d="M${x},${n2(at.y - 7)} L${n2(at.x + 6)},${n2(at.y + 5)}`
      + ` L${n2(at.x - 6)},${n2(at.y + 5)} Z" fill="${INK}" stroke="#ffffff" stroke-width="0.9"`
      + ' stroke-linejoin="round"/>';
  }
  if (pin.shape === "cut") {
    return `<path class="lm-pin lm-pin-cut" d="M${x},${n2(at.y + 7)} L${n2(at.x + 6)},${n2(at.y - 5)}`
      + ` L${n2(at.x - 6)},${n2(at.y - 5)} Z" fill="#ffffff" stroke="${INK}" stroke-width="1.6"`
      + ' stroke-linejoin="round"/>';
  }
  if (pin.shape === "removed") {
    // A cross with AREA, so it reads at the same weight as the other markers.
    return `<path class="lm-pin lm-pin-removed" transform="translate(${x} ${y}) rotate(45)"`
      + ' d="M-2.4,-7 L2.4,-7 L2.4,-2.4 L7,-2.4 L7,2.4 L2.4,2.4 L2.4,7 L-2.4,7 L-2.4,2.4'
      + ` L-7,2.4 L-7,-2.4 L-2.4,-2.4 Z" fill="${INK}" stroke="#ffffff" stroke-width="0.8"`
      + ' stroke-linejoin="round"/>';
  }
  // A circle drawn as a path, so every marker in the drawing is a `<path>` this module wrote.
  return `<path class="lm-pin lm-pin-other" d="M${n2(at.x - 5.4)},${y} a5.4,5.4 0 1,1 10.8,0`
    + ` a5.4,5.4 0 1,1 -10.8,0 Z" fill="${INK}" stroke="#ffffff" stroke-width="0.9"/>`;
}

/** A drawn label's box, from its anchor point and its estimated width. */
const LABEL_CHAR_W = 6.1;
const LABEL_H = 12;
const LABEL_INSET = 2;

/** The width a label's box is estimated at, and the box around an anchor. */
function labelWidth(text) {
  return String(text).length * LABEL_CHAR_W + LABEL_INSET * 2;
}

function labelBox(x, y, width) {
  return {
    x0: x - width / 2,
    y0: y - LABEL_H / 2,
    x1: x + width / 2,
    y1: y + LABEL_H / 2,
  };
}

/** Do two label boxes overlap (with a 1 px breathing space)? */
function boxesOverlap(a, b) {
  return !(a.x1 + 1 <= b.x0 || b.x1 + 1 <= a.x0 || a.y1 + 1 <= b.y0 || b.y1 + 1 <= a.y0);
}

/** Is a box fully inside the plot, clear of its edge? */
function insidePlot(box, plot = PLOT) {
  return box.x0 >= 2 && box.y0 >= 2 && box.x1 <= plot.width - 2 && box.y1 <= plot.height - 2;
}

/** The eight offsets a pin's label is tried at first, as unit directions. */
const LABEL_DIRECTIONS = Object.freeze([
  [1, 0], [1, -1], [0, -1], [-1, -1], [-1, 0], [-1, 1], [0, 1], [1, 1],
]);

/** The rings the nearest free spot is then looked for on, and how many angles each is sampled at. */
const LABEL_RING_RADII = Object.freeze([18, 24, 31, 40, 51, 64]);
const LABEL_RING_ANGLES = 24;

/**
 * Where one pin's label goes: the eight offsets around the marker first, then the nearest free spot on a
 * ring around it, which is drawn with a thin leader line back to the marker. When nothing is free (a pin
 * buried under others) the default offset is used anyway: the pin list still names every pin.
 *
 * @returns {{x: number, y: number, box: object, leader: boolean, radius: number}}
 */
export function placeLabel(at, text, occupied, owner, plot = PLOT) {
  const width = labelWidth(text);
  const tryAt = (x, y) => {
    const box = labelBox(x, y, width);
    if (!insidePlot(box, plot)) return null;
    for (const other of occupied) {
      if (other.owner === owner) continue;
      if (boxesOverlap(box, other)) return null;
    }
    return { x, y, box, leader: false, radius: 0 };
  };

  const dx = Math.max(17, width / 2 + 9);
  const dy = 16;
  for (const [ux, uy] of LABEL_DIRECTIONS) {
    const found = tryAt(at.x + dx * ux, at.y + dy * uy);
    if (found) return found;
  }
  for (const radius of LABEL_RING_RADII) {
    for (let step = 0; step < LABEL_RING_ANGLES; step += 1) {
      const angle = (2 * Math.PI * step) / LABEL_RING_ANGLES;
      const found = tryAt(at.x + radius * Math.cos(angle), at.y + radius * Math.sin(angle));
      if (found) return { ...found, leader: true, radius };
    }
  }
  return { x: at.x + dx, y: at.y, box: labelBox(at.x + dx, at.y, width), leader: false, radius: 0 };
}

/** One feature label, drawn where it was placed. */
function textNode(x, y, text, { size = 10, weight = 600, fill = LABEL_INK } = {}) {
  return `<text x="${n2(x)}" y="${n2(y)}" text-anchor="middle" dominant-baseline="central"`
    + ` font-family="sans-serif" font-size="${size}" font-weight="${weight}" fill="${fill}"`
    + ` stroke="#ffffff" stroke-width="3" paint-order="stroke">${escXml(text)}</text>`;
}

/**
 * The whole map as one `<svg>`: a background, one group per drawn layer (in the fixed draw order), one
 * path per feature, the layers' own labels, then — for a group drawing — the frame feature's own outline,
 * then the pins in their own last group, each with its marker and its placed label, then the attribution
 * small at the foot of the image.
 *
 * `width`/`height` are the plot's box: the full map's by default, and one group drawing's small one. Nothing
 * else about the drawing changes with them (see `makeProjector`). `frameLayer` is that group drawing's own
 * frame feature (`{title, features}`); it is painted after EVERY layer, so a hatch pattern never hides the
 * boundary that frames the group, and it carries its own class so the run pages' layer switches never read
 * it as one of the owner's layers.
 *
 * Every attribute value here is this module's own; every text node and data-bearing attribute is escaped.
 *
 * @param {{layers: object[], pins: object[], frameBox: object, id: string, title: string,
 *   attribution: string, width?: number, height?: number, frameLayer?: object|null}} input
 * @returns {string}
 */
export function drawSvg({
  layers, pins, frameBox, id, title, attribution, width = WIDTH, height = HEIGHT, frameLayer = null,
}) {
  const plot = width === WIDTH && height === HEIGHT ? PLOT : { width, height };
  const project = makeProjector(frameBox, plot);
  const prefix = `lm-${idPart(id)}`;
  const parts = [];
  const accessible = escXml(title || "Map");

  parts.push(`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${plot.width} ${plot.height}"`
    + ` width="${plot.width}" height="${plot.height}" role="img" aria-label="${accessible}">`);
  parts.push(`<title>${accessible}</title>`);

  const styles = new Set();
  for (const layer of layers) {
    for (const feature of layer.features) styles.add(feature.style);
  }
  if (styles.has("hatch") || styles.has("crosshatch")) {
    parts.push("<defs>");
    if (styles.has("hatch")) parts.push(patternDef(`${prefix}-hatch`, "hatch"));
    if (styles.has("crosshatch")) parts.push(patternDef(`${prefix}-crosshatch`, "crosshatch"));
    parts.push("</defs>");
  }

  parts.push(`<rect x="0" y="0" width="${plot.width}" height="${plot.height}" fill="#ffffff"`
    + ` stroke="${FRAME_INK}" stroke-width="1"/>`);

  // The boxes every later label must keep clear of: the layer labels placed so far, then the pin markers.
  const occupied = [];

  const ordered = layers.slice().sort((a, b) => (DRAW_RANK[a.style] - DRAW_RANK[b.style]) || (a.index - b.index));
  for (const layer of ordered) {
    parts.push(`<g class="lm-layer" data-layer="${layer.index}">`);
    // The group's label is owner text and goes through `escXml`; the run pages read it back (after their
    // own forbidden-construct check) to label this layer's switch.
    parts.push(`<title>${escXml(layer.label)}</title>`);
    for (const feature of layer.features) {
      // A line feature is drawn as a road whatever its own style says (a hatch-styled road is skipped long
      // before it gets here); every other feature paints in its own style, exactly as it always has.
      const paint = paintFor(isLineGeometry(feature.geometry) ? "line" : feature.style, prefix);
      const path = `<path d="${pathData(feature.geometry, project)}" fill-rule="evenodd"`
        + ` fill="${paint.fill}" stroke="${paint.stroke}" stroke-width="${paint.width}"`
        + `${paint.dash} stroke-linejoin="round"/>`;
      parts.push(path);
    }
    for (const feature of layer.features) {
      if (!feature.label || !feature.centroid) continue;
      const at = project(feature.centroid.lat, feature.centroid.lon);
      const box = labelBox(at.x, at.y, labelWidth(feature.label));
      if (!insidePlot(box, plot)) continue;
      occupied.push(box);
      parts.push(textNode(at.x, at.y, feature.label));
    }
    parts.push("</g>");
  }

  // A group drawing's own frame feature, painted after EVERY layer so no pattern hides the group's edge.
  if (frameLayer) {
    parts.push('<g class="lm-frame">');
    if (frameLayer.title) parts.push(`<title>${escXml(frameLayer.title)}</title>`);
    const paint = paintFor("outline", prefix);
    for (const feature of frameLayer.features) {
      parts.push(`<path d="${pathData(feature.geometry, project)}" fill-rule="evenodd"`
        + ` fill="${paint.fill}" stroke="${paint.stroke}" stroke-width="${paint.width}"`
        + `${paint.dash} stroke-linejoin="round"/>`);
    }
    parts.push("</g>");
  }

  // The pins: every marker's box is a label obstacle, for its own label and for every other's.
  const placed = pins.map((pin) => ({ pin, at: project(pin.lat, pin.lon) }));
  placed.forEach((entry, index) => {
    occupied.push({ ...labelBox(entry.at.x, entry.at.y, 17), owner: index });
  });

  parts.push('<g class="lm-pins">');
  for (const entry of placed) parts.push(pinMarker(entry.pin, entry.at));
  placed.forEach((entry, index) => {
    const spot = placeLabel(entry.at, entry.pin.label, occupied, index, plot);
    occupied.push(spot.box);
    if (spot.leader) {
      const dx = spot.x - entry.at.x;
      const dy = spot.y - entry.at.y;
      const length = Math.hypot(dx, dy) || 1;
      const ux = dx / length;
      const uy = dy / length;
      parts.push(`<line class="lm-leader" x1="${n2(entry.at.x + ux * 9)}" y1="${n2(entry.at.y + uy * 9)}"`
        + ` x2="${n2(spot.x - ux * (LABEL_H / 2 + 3))}" y2="${n2(spot.y - uy * (LABEL_H / 2 + 3))}"`
        + ` stroke="${INK}" stroke-width="0.6"/>`);
    }
    parts.push(textNode(spot.x, spot.y, entry.pin.label, { size: 10, weight: 700, fill: INK }));
  });
  parts.push("</g>");

  if (attribution) {
    parts.push(`<text x="12" y="${plot.height - 6}" font-family="sans-serif" font-size="9" fill="#4b5563"`
      + ` stroke="#ffffff" stroke-width="2.6" paint-order="stroke">`
      + `${escXml(imageText(attribution))}</text>`);
  }

  parts.push("</svg>");
  return parts.join("");
}

/* ---------------------------------------------------------------------------------- the budget */

/**
 * Draw the map inside the asset budget: re-simplify at a doubled tolerance (four passes, as choropleth),
 * then leave features out in halves — from the end of each layer, so the first entries of the owner's
 * file are the ones kept — counting every one, and redraw. Every redraw is counted against
 * `MAX_DRAW_PASSES`, so the loop's passes are bounded however hostile the files are
 * (`servers/shared/boundary-sets.js` refuses a set over 200,000 positions and 20,000 rings at load).
 *
 * Worst case: one first draw plus 64 redraws, each over at most eight layers of the features those layers
 * still have, and four simplifications.
 *
 * @returns {{svg: string, layers: object[], dropped: number}}
 */
function drawWithinBudget(input) {
  let layers = input.layers.map((layer) => ({ ...layer, features: layer.features.slice() }));
  let tolerance = 0;
  let dropped = 0;
  let passes = 0;
  let resimplifies = 0;
  let svg = drawSvg({ ...input, layers });
  const over = () => Buffer.byteLength(svg, "utf8") > MAX_SVG_BYTES;
  const redraw = () => {
    passes += 1;
    svg = drawSvg({ ...input, layers });
  };

  while (over() && passes < MAX_DRAW_PASSES) {
    if (resimplifies < MAX_RESIMPLIFY) {
      resimplifies += 1;
      tolerance = tolerance > 0 ? tolerance * 2 : BASE_TOLERANCE;
      layers = layers.map((layer) => ({
        ...layer,
        features: layer.features.map((feature) => ({
          ...feature, geometry: simplifySafely(feature.geometry, tolerance),
        })),
      }));
      redraw();
      continue;
    }
    let removed = 0;
    layers = layers.map((layer) => {
      const keep = Math.max(1, Math.floor(layer.features.length / 2));
      removed += layer.features.length - keep;
      return { ...layer, features: layer.features.slice(0, keep) };
    });
    if (removed === 0) break;
    dropped += removed;
    redraw();
  }
  return { svg, layers, dropped };
}

/* ---------------------------------------------------------------------------------- the section */

/** A pin's own line under the image: its label, its shape's glyph, its address (when there is one) and
 *  its position. Every value is escaped, so a bare host in an address stays text. */
function pinLine(pin) {
  const coords = `(${n2(pin.lat)}, ${n2(pin.lon)})`;
  const where = pin.address ? `${escapeRecipeText(pin.address)} ${coords}` : coords;
  return `${escapeRecipeText(pin.label)} ${SHAPE_GLYPHS[pin.shape]} ${where}`;
}

/** The styles one drawn layer actually paints, in the order the drawing paints and the key lists them. */
function stylesUsed(layer) {
  const used = new Set(layer.features.map((feature) => feature.style));
  return LIST_ORDER.filter((style) => used.has(style));
}

/**
 * The section: the image, the pin key (only the shapes actually drawn, in the copy's order), one line per
 * layer naming its pattern in words (a `styleMap` layer gets one line per style it used), the attribution
 * last, then every drawn pin in text.
 */
function sectionMarkdown({ imagePath, title, layers, pins, attribution }) {
  const lines = [`![${escapeRecipeText(title)}](${imagePath})`, ""];
  const shapes = new Set(pins.map((pin) => pin.shape));
  for (const shape of MARK_SHAPES) if (shapes.has(shape)) lines.push(COPY[shape]);
  for (const layer of layers) {
    for (const style of layer.styles) {
      // A style the owner named reads that name; every other one keeps the layer's own label.
      const label = isPlainObject(layer.styleLabels) && Object.hasOwn(layer.styleLabels, style)
        ? layer.styleLabels[style] : layer.label;
      lines.push(`${COPY[STYLE_COPY[style]]}: ${escapeRecipeText(label)}`);
    }
  }
  if (attribution) lines.push(escapeRecipeText(attribution));
  if (pins.length) {
    lines.push("");
    for (const pin of pins) lines.push(pinLine(pin));
  }
  return lines.join("\n");
}

/** The honest section a map that could not be drawn leaves behind: one sentence, and its code words. */
function refusal(ctx, unchanged, code) {
  return {
    items: unchanged.items,
    sections: [
      ...unchanged.sections,
      { type: "layered_map", blockId: ctx.blockId, markdown: COPY.map_not_drawn },
    ],
    warnings: [{ code }],
  };
}

/* ---------------------------------------------------------------------------------- the groups */

/** The one feature of the frame set whose `frameKey` property equals a group's value (first match), or null. */
function frameFeatureOf(set, frameKey, value) {
  for (const feature of set.features) {
    const raw = isPlainObject(feature.properties) ? feature.properties[frameKey] : undefined;
    if (raw == null) continue;
    if (String(raw).trim() === value) return feature;
  }
  return null;
}

/**
 * The key of a grouped block, written ONCE after every group's drawing: only the shapes actually drawn, in
 * the copy's order, one line per layer pattern used in ANY group (so a layer one group had no part in is
 * still named once), then the frame outline's own line when the owner named it, and the attribution last.
 */
function groupKeyLines(groups, frameLabel, attribution) {
  const shapes = new Set();
  const layers = new Map();
  for (const entry of groups) {
    for (const pin of entry.pins) shapes.add(pin.shape);
    for (const layer of entry.layers) {
      let seen = layers.get(layer.index);
      if (!seen) {
        seen = { index: layer.index, label: layer.label, styleLabels: layer.styleLabels, styles: new Set() };
        layers.set(layer.index, seen);
      }
      for (const style of layer.styles) seen.styles.add(style);
    }
  }
  const lines = [];
  for (const shape of MARK_SHAPES) if (shapes.has(shape)) lines.push(COPY[shape]);
  for (const layer of [...layers.values()].sort((a, b) => a.index - b.index)) {
    for (const style of LIST_ORDER) {
      if (!layer.styles.has(style)) continue;
      // A style the owner named reads that name; every other one keeps the layer's own label.
      const label = isPlainObject(layer.styleLabels) && Object.hasOwn(layer.styleLabels, style)
        ? layer.styleLabels[style] : layer.label;
      lines.push(`${COPY[STYLE_COPY[style]]}: ${escapeRecipeText(label)}`);
    }
  }
  // The frame outline is keyed only when the owner named it: an unnamed one is simply the group's box.
  if (frameLabel) lines.push(`${COPY[STYLE_COPY.outline]}: ${escapeRecipeText(frameLabel)}`);
  if (attribution) lines.push(escapeRecipeText(attribution));
  return lines;
}

/**
 * The grouped section: per drawn group its `#### <value>` heading, its image line and its pin list, then the
 * one key for the whole block. Nothing here is a new fixed sentence: the heading is the group's own value
 * and every other line is the copy the ungrouped key already writes.
 */
function groupSectionMarkdown({ title, groups, frameLabel, attribution }) {
  const lines = [];
  for (const entry of groups) {
    if (lines.length) lines.push("");
    lines.push(`#### ${escapeRecipeText(entry.value)}`, "");
    lines.push(`![${escapeRecipeText(`${title} — ${entry.value}`)}](${entry.imagePath})`);
    if (entry.pins.length) {
      lines.push("");
      for (const pin of entry.pins) lines.push(pinLine(pin));
    }
  }
  const key = groupKeyLines(groups, frameLabel, attribution);
  if (key.length) lines.push("", ...key);
  return lines.join("\n");
}

/**
 * One advisory warning per layer that had line features left out. A grouped map prepares each layer once per
 * group drawing, so the counts are summed per layer and warned ONCE per layer, in the settings' own order.
 */
function warnSkippedLines(loaded, skippedByLayer, warn) {
  for (const entry of loaded) {
    const count = skippedByLayer.get(entry.index) || 0;
    if (count > 0) warn(`layer_lines_skipped:${entry.layer.boundarySet}:${count}`);
  }
}

/**
 * The grouped pass: one small drawn map per value of `groupBy.field`, each fitted to its own frame feature
 * and carrying only its own pins, and ONE section that names them all.
 *
 * Every refusal is a code word, never a failed run: a pin whose group value cannot be an asset name is left
 * out (`group_value_refused:<n>`), the groups past `groupBy.max` are left out (`groups_capped:<n>`), a group
 * with no frame feature is skipped (`group_frame_missing:<value>`), and a group whose PNG is refused keeps
 * its SVG (`png_not_drawn:<code>`).
 */
async function groupedRun(ctx, {
  items, sections, title, attribution, group, loaded, pins, dropped, codes, warn, boundaryDir,
  publicLinkPossible = true, privateDrawn = false,
}) {
  const max = Number.isInteger(group.max) ? group.max : MAX_GROUP_MAPS;
  const base = `layered-map-${idPart(ctx.blockId)}`;

  // The groups, in the order their first pin appears in the items.
  const byValue = new Map();
  let refusedValues = 0;
  for (const pin of pins) {
    const value = typeof pin.group === "string" ? pin.group : "";
    if (!GROUP_VALUE_RE.test(value)) {
      refusedValues += 1;
      continue;
    }
    if (!byValue.has(value)) byValue.set(value, { value, pins: [] });
    byValue.get(value).pins.push(pin);
  }
  if (refusedValues > 0) warn(`group_value_refused:${refusedValues}`);
  let groups = [...byValue.values()];
  if (groups.length > max) {
    warn(`groups_capped:${groups.length - max}`);
    groups = groups.slice(0, max);
  }

  // The frame set: read from the report's own project folder, through the same seam and the same codes a
  // layer's set is read through. A set that could not be read is that one code, never one missing-frame code
  // per group: the set's own refusal already says why no group can be framed.
  let frameSet = null;
  let framesUnreadable = false;
  let privateFrames = privateDrawn === true;
  if (!boundaryDir) {
    warn("workspace_not_available");
    framesUnreadable = true;
  } else if (groups.length) {
    const load = seamOf(ctx, "loadBoundarySet", loadBoundarySet);
    try {
      frameSet = load(boundaryDir, group.frameSet);
      // A frame set is drawn too (painted after every layer), so a private one is judged by the same rule:
      // on a run that could mint a public link it is not read at all, and no group can then be framed.
      if (frameSet != null && frameSet.audience === "private") {
        if (publicLinkPossible) {
          warn(PRIVATE_LAYER_REFUSED);
          frameSet = null;
          framesUnreadable = true;
        } else {
          privateFrames = true;
        }
      }
    } catch (err) {
      warn(err && typeof err.code === "string" ? err.code : "read_failed");
      framesUnreadable = true;
    }
  }

  const render = seamOf(ctx, "svgToPng", svgToPng);
  const drawn = [];
  let droppedTotal = dropped;
  let regionsDropped = 0;

  /** How many line features each layer had to leave out, summed over every group drawing. */
  const skippedByLayer = new Map();

  for (const entry of groups) {
    const feature = frameSet ? frameFeatureOf(frameSet, group.frameKey, entry.value) : null;
    const natural = feature ? featureBox(feature.geometry) : null;
    if (!natural) {
      if (!framesUnreadable) warn(`group_frame_missing:${entry.value}`);
      continue;
    }
    const box = widenBox(natural);

    // Every configured layer, clipped to THIS group's box by the path the ungrouped map uses.
    const groupLayers = [];
    for (const layerEntry of loaded) {
      const { features, skippedLines } = prepareLayer(layerEntry.layer, layerEntry.set, box);
      if (skippedLines > 0) {
        skippedByLayer.set(layerEntry.index, (skippedByLayer.get(layerEntry.index) || 0) + skippedLines);
      }
      if (!features.length) {
        // A layer whose only features were lines in an area style is already named by its skip code.
        if (skippedLines === 0) warn(`layer_out_of_view:${layerEntry.layer.boundarySet}`);
        continue;
      }
      groupLayers.push({
        index: layerEntry.index,
        label: layerEntry.layer.label,
        style: layerEntry.layer.style,
        styleLabels: isPlainObject(layerEntry.layer.styleLabels) ? layerEntry.layer.styleLabels : null,
        features,
      });
    }

    const inside = entry.pins.filter((pin) => insideBox(box, pin.lon, pin.lat));
    droppedTotal += entry.pins.length - inside.length;
    const groupPins = inside.slice().sort(comparePins);

    const rendered = drawWithinBudget({
      layers: groupLayers,
      pins: groupPins,
      frameBox: box,
      frameLayer: {
        title: typeof group.label === "string" && group.label.trim() ? group.label.trim() : entry.value,
        features: [{ geometry: feature.geometry }],
      },
      id: `${idPart(ctx.blockId)}-${entry.value}`,
      title: `${title} — ${entry.value}`,
      attribution,
      width: GROUP_WIDTH,
      height: GROUP_HEIGHT,
    });
    regionsDropped += rendered.dropped;

    const assetBase = `${base}--${entry.value}`;
    const assets = [{
      path: `${assetBase}.svg`,
      contentType: "image/svg+xml",
      base64: Buffer.from(rendered.svg, "utf8").toString("base64"),
    }];
    let imagePath = `${assetBase}.svg`;

    // The PNG is what a mail client shows; a small one is all a group drawing may spend, and a refusal of
    // any kind ships that group's SVG alone and says so once.
    let png = null;
    try {
      png = await render(rendered.svg, { width: GROUP_WIDTH, maxBytes: MAX_GROUP_PNG_BYTES });
    } catch {
      png = { ok: false, code: "render_failed" };
    }
    if (png && png.ok === true && Buffer.isBuffer(png.png) && png.png.length <= MAX_GROUP_PNG_BYTES) {
      assets.push({
        path: `${assetBase}.png`,
        contentType: "image/png",
        base64: png.png.toString("base64"),
      });
      imagePath = `${assetBase}.png`;
    } else {
      let code = "render_failed";
      if (png && png.ok === true && Buffer.isBuffer(png.png)) code = "too_large";
      else if (png && typeof png.code === "string" && png.code) code = png.code;
      warn(`png_not_drawn:${code}`);
    }

    drawn.push({
      value: entry.value,
      imagePath,
      assets,
      pins: groupPins,
      layers: rendered.layers.map((layer) => ({
        index: layer.index,
        label: layer.label,
        styleLabels: layer.styleLabels,
        styles: stylesUsed(layer),
      })),
    });
  }

  if (!drawn.length) {
    const out = {
      items,
      sections: [...sections, { type: "layered_map", blockId: ctx.blockId, markdown: COPY.map_not_drawn }],
    };
    warnSkippedLines(loaded, skippedByLayer, warn);
    if (droppedTotal > 0) warn(`points_dropped:${droppedTotal}`);
    if (codes.length) out.warnings = codes.map((code) => ({ code }));
    // A private layer that was READ (the layers above, or the frame set) marks the run even when nothing
    // could be drawn: an unreadable picture is still no reason to let a public link through.
    if (privateFrames) out.privateLayers = true;
    // Which sets this map read, for the run's mail seal: reported even when nothing could be drawn, because
    // the run still READ owner data under those names (fail closed, `reports/mail-seal.js` `boundarySets`).
    out.boundarySets = boundarySetsOf(loaded, frameSet);
    return out;
  }

  warnSkippedLines(loaded, skippedByLayer, warn);
  if (droppedTotal > 0) warn(`points_dropped:${droppedTotal}`);
  if (regionsDropped > 0) warn(`choropleth_regions_dropped:${regionsDropped}`);

  const frameLabel = typeof group.label === "string" && group.label.trim() ? group.label.trim() : "";
  const section = {
    type: "layered_map",
    blockId: ctx.blockId,
    markdown: groupSectionMarkdown({ title, groups: drawn, frameLabel, attribution }),
    assets: drawn.flatMap((entry) => entry.assets),
  };
  const out = { items, sections: [...sections, section] };
  if (codes.length) out.warnings = codes.map((code) => ({ code }));
  if (privateFrames) out.privateLayers = true;
  out.boundarySets = boundarySetsOf(loaded, frameSet);
  return out;
}

/**
 * The boundary set ids one map answer READ and drew: every layer's set and, for a grouped map, the frame set.
 *
 * This is the list the run's mail seal carries (`reports/mail-seal.js` `boundarySets`), so a surface that reads
 * the artifact long after the run re-judges exactly what was drawn instead of trusting the bot-writable recipe
 * rows (`reports/layer-privacy.js`). It is deliberately generous: a set that was read but left out of the
 * picture (out of view, an area style over a line layer) is still named, which can only make a later judgement
 * stricter.
 *
 * @param {{layer: {boundarySet: *}, set: object}[]} loaded the layers this run read
 * @param {{id?: *}|null} frameSet the frame set a grouped map read, when it read one
 * @returns {string[]}
 */
function boundarySetsOf(loaded, frameSet) {
  const ids = new Set();
  for (const entry of Array.isArray(loaded) ? loaded : []) {
    const setId = entry != null && entry.layer != null ? entry.layer.boundarySet : null;
    if (typeof setId === "string" && setId) ids.add(setId);
  }
  if (frameSet != null && typeof frameSet.id === "string" && frameSet.id) ids.add(frameSet.id);
  return [...ids];
}

/** The block's run: read the layers and the pins, draw, render the PNG, compose. */
async function run(ctx, input) {
  const items = Array.isArray(input?.items) ? input.items : [];
  const sections = Array.isArray(input?.sections) ? input.sections : [];
  const unchanged = { items, sections };

  // An unapproved block of a gated preview reads nothing: no file, no section, no warning.
  if (ctx?.blockUnapproved === true) return unchanged;

  const settings = isPlainObject(ctx?.block?.settings) ? ctx.block.settings : {};
  if (validate(settings).length) return refusal(ctx, unchanged, "bad_settings");

  const title = settings.title.trim();
  const attribution = typeof settings.attribution === "string" ? settings.attribution.trim() : "";
  const layerSettings = Array.isArray(settings.layers) ? settings.layers : [];
  const pointSettings = isPlainObject(settings.points) ? settings.points : null;
  const frameMode = settings.frame === "layers" ? "layers" : DEFAULT_FRAME;
  // `groupBy` asks for one small drawing per value of an item field; without it the map is drawn as it is.
  const group = isPlainObject(settings.groupBy) ? settings.groupBy : null;
  const boundaryDir = typeof ctx?.boundaryDir === "string" ? ctx.boundaryDir : "";

  /** The warning codes, in the order they were noticed, each one once. */
  const codes = [];
  const warn = (code) => {
    if (code && !codes.includes(code)) codes.push(code);
  };

  // The pins the run's own approved step marked (their marker fields re-validated here).
  const fields = pointSettings ? {
    latField: pointSettings.latField,
    lonField: pointSettings.lonField,
    shapeField: typeof pointSettings.shapeField === "string" && pointSettings.shapeField.trim()
      ? pointSettings.shapeField : MAP_SHAPE_FIELD,
    labelField: typeof pointSettings.labelField === "string" && pointSettings.labelField.trim()
      ? pointSettings.labelField : MAP_LABEL_FIELD,
    addressField: typeof pointSettings.addressField === "string" && pointSettings.addressField.trim()
      ? pointSettings.addressField : "",
  } : null;
  const read = pointSettings
    ? readPins(items, fields, group ? group.field : "")
    : { pins: [], dropped: 0 };
  let dropped = read.dropped;
  let pins = read.pins.slice().sort(comparePins);

  // The layers: read each set from the report's own project folder, the way `choropleth` reads one.
  const loaded = [];
  // A private set may be drawn only on a run that can never mint a public link (`private-layers.js`); the
  // verified live set is what that is judged with when the run has one, else the report row, and anything
  // unknown refuses. `privateDrawn` marks the block's answer for the run's mail seal.
  const publicLinkPossible = deliveryCanMintPublicLink(ctx?.live != null && typeof ctx.live === "object"
    ? ctx.live : ctx?.report);
  let privateDrawn = false;
  if (layerSettings.length) {
    if (!boundaryDir) {
      warn("workspace_not_available");
    } else {
      const load = seamOf(ctx, "loadBoundarySet", loadBoundarySet);
      for (const [index, layer] of layerSettings.entries()) {
        try {
          const set = load(boundaryDir, layer.boundarySet);
          // A private layer this run may not draw is left out like a layer that did not load: the rest of
          // the map is drawn and the code word says why this one is missing.
          if (set != null && set.audience === "private") {
            if (publicLinkPossible) {
              warn(PRIVATE_LAYER_REFUSED);
              continue;
            }
            privateDrawn = true;
          }
          loaded.push({ index, layer, set });
        } catch (err) {
          warn(err && typeof err.code === "string" ? err.code : "read_failed");
        }
      }
    }
  }

  // A grouped map draws one small drawing per group, each fitted to its own frame feature, and leaves one
  // section carrying them all: it never goes through the whole-map frame below.
  if (group) {
    return groupedRun(ctx, {
      items,
      sections,
      title,
      attribution,
      group,
      loaded,
      pins: read.pins,
      dropped,
      codes,
      warn,
      boundaryDir,
      publicLinkPossible,
      privateDrawn,
    });
  }

  // The frame: the pins' own box by default, every layer's by the settings' choice; one missing source
  // falls back to the other rather than drawing nothing.
  let frameBox = null;
  if (frameMode === "layers") {
    frameBox = layersBox(loaded) || pointsBox(pins);
  } else {
    frameBox = pointsBox(pins) || layersBox(loaded);
  }

  const drawnLayers = [];
  if (frameBox) {
    frameBox = widenBox(frameBox);
    if (frameMode === "layers") {
      const inside = pins.filter((pin) => insideBox(frameBox, pin.lon, pin.lat));
      dropped += pins.length - inside.length;
      pins = inside;
    }
    for (const entry of loaded) {
      const { features, skippedLines } = prepareLayer(entry.layer, entry.set, frameBox);
      if (skippedLines > 0) warn(`layer_lines_skipped:${entry.layer.boundarySet}:${skippedLines}`);
      if (!features.length) {
        // A layer whose only in-frame features were lines in an area style already has its own code.
        if (skippedLines === 0) warn(`layer_out_of_view:${entry.layer.boundarySet}`);
        continue;
      }
      drawnLayers.push({
        index: entry.index,
        label: entry.layer.label,
        style: entry.layer.style,
        styleLabels: isPlainObject(entry.layer.styleLabels) ? entry.layer.styleLabels : null,
        features,
      });
    }
  } else {
    for (const entry of loaded) warn(`layer_out_of_view:${entry.layer.boundarySet}`);
  }

  // Nothing to draw at all: the one honest sentence, and every code word already noticed.
  if (!drawnLayers.length && !pins.length) {
    const out = {
      items,
      sections: [...sections, { type: "layered_map", blockId: ctx.blockId, markdown: COPY.map_not_drawn }],
    };
    if (dropped > 0) warn(`points_dropped:${dropped}`);
    if (codes.length) out.warnings = codes.map((code) => ({ code }));
    if (privateDrawn) out.privateLayers = true;
    out.boundarySets = boundarySetsOf(loaded, null);
    return out;
  }

  const rendered = drawWithinBudget({
    layers: drawnLayers, pins, frameBox, id: ctx.blockId, title, attribution,
  });

  const base = `layered-map-${ctx.blockId}`;
  const assets = [{
    path: `${base}.svg`,
    contentType: "image/svg+xml",
    base64: Buffer.from(rendered.svg, "utf8").toString("base64"),
  }];

  // The PNG is what a mail client shows; a refusal of any kind ships the SVG alone and says so.
  const render = seamOf(ctx, "svgToPng", svgToPng);
  let png = null;
  try {
    png = await render(rendered.svg);
  } catch {
    png = { ok: false, code: "render_failed" };
  }
  let imagePath = `${base}.svg`;
  if (png && png.ok === true && Buffer.isBuffer(png.png) && png.png.length <= 300_000) {
    assets.push({
      path: `${base}.png`,
      contentType: "image/png",
      base64: png.png.toString("base64"),
    });
    imagePath = `${base}.png`;
  } else {
    let code = "render_failed";
    if (png && png.ok === true && Buffer.isBuffer(png.png)) code = "too_large";
    else if (png && typeof png.code === "string" && png.code) code = png.code;
    warn(`png_not_drawn:${code}`);
  }

  if (dropped > 0) warn(`points_dropped:${dropped}`);
  if (rendered.dropped > 0) warn(`choropleth_regions_dropped:${rendered.dropped}`);

  const keyLayers = rendered.layers
    .map((layer) => ({
      index: layer.index,
      label: layer.label,
      styleLabels: layer.styleLabels,
      styles: stylesUsed(layer),
    }))
    .sort((a, b) => a.index - b.index);

  const section = {
    type: "layered_map",
    blockId: ctx.blockId,
    markdown: sectionMarkdown({ imagePath, title, layers: keyLayers, pins, attribution }),
    assets,
  };
  const out = { items, sections: [...sections, section] };
  if (codes.length) out.warnings = codes.map((code) => ({ code }));
  // The block ANSWER for the run's mail seal: never in the document, the key or the drawing.
  if (privateDrawn) out.privateLayers = true;
  out.boundarySets = boundarySetsOf(loaded, null);
  return out;
}

export const layeredMapBlock = Object.freeze({
  type: "layered_map",
  kind: "present",
  sourceBearing: true,
  validate,
  run,
});