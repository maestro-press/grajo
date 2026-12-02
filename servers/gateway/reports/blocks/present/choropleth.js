/**
 * The `choropleth` present block: the run's items joined onto a boundary set the owner put in the project's
 * folder, drawn as one static SVG, with a readable value list under it.
 *
 * Settings: `{boundarySet, joinKey, valueField, labelField?, bins?, valueSuffix?}`. `boundarySet` is the ID
 * of a set (`servers/shared/boundary-sets.js`), never a path and never a URL: the id regex refuses `..`, an
 * absolute path, a drive letter, a URL and a second extension before any filesystem call, at save
 * (`blocks[N].boundarySet`) and again at run (`bad_settings`). `joinKey` names the item field AND must equal
 * the join key the set's own receipt declares (`boundary_set_mismatch` otherwise), so a recipe cannot join
 * on a property the file does not carry. `bins` is the most bands to draw (2-5; the palette has five stops),
 * and `valueSuffix` is owner text appended to every value (`%`, ` pts`).
 *
 * THE BLOCK READS A FILE, so the registry marks it `sourceBearing: true`: adding, removing or changing it
 * moves `sourcesHash` and needs a fresh go-live. It is NOT a document spec (`SPEC_SECTION_TYPES` still names
 * only `chart`), so it costs none of the document's twelve charts; its value list does count against the
 * document's 256 KB cap.
 *
 * IT CANNOT FAIL A RUN. Every refusal below is a warning with a code word (the codes are `workspace-file.js`'s
 * own where the meaning is the same: `bad_settings`, `workspace_not_available`, `file_not_found`,
 * `path_refused`, `not_a_file`, `too_large`, `bad_json`, `bad_shape`, `read_failed`, plus
 * `boundary_set_mismatch`), and the section still goes into the document carrying ONE honest sentence
 * (`map_not_drawn`), so a reader of the report learns the map is missing instead of the map quietly being
 * absent. Three counted code words say what the join left out: `choropleth_keys_unmatched:<n>` (rows whose
 * key names no region in the set), `choropleth_values_invalid:<n>` (rows whose value is not a finite number)
 * and `choropleth_regions_dropped:<n>` (regions the byte budget could not keep).
 *
 * A GATED PREVIEW reads NOTHING: when the owner has not approved this block (`ctx.blockUnapproved`), the
 * block returns its input untouched — no file is opened, no section is added and no warning is recorded, so a
 * bot's unapproved map costs the owner no read at all.
 *
 * THE DRAWING, and why it is safe: one `<svg>` with a background, one `<path>` per region and a colour key.
 * Every attribute value is written BY THIS MODULE (the ONE exception is the image's own `aria-label`, which
 * carries the set's title through `escXml`), there is no
 * `<script>`, no `href`/`xlink:href`, no `<image>`, no `url(...)` reference of any kind (the palette is filled
 * with literal hex values; neutral regions are told apart by a DASHED OUTLINE, not by a fill pattern), no
 * `<!ENTITY`, no event attribute and no font or CSS import. Only text nodes and that one `aria-label` carry
 * data, and every one of them is `escXml`-escaped. Nothing in the drawing can point anywhere.
 *
 * NEVER COLOUR ALONE (the owner is colourblind): the five stops are ONE hue, monotonic in lightness from
 * light (low) to dark (high) — `tests/reports-blocks-choropleth.test.js` computes each stop's relative
 * luminance and asserts the order — the colour key inside the image prints each band's NUMERIC range beside
 * its swatch, low at the top, and every region with a value carries a `<title>` naming its label and its
 * value, so hovering shows the number. Under the image the value list names every DRAWN region that has a
 * value, in text: that list, not the colours, is the map's readable form, and no region is left readable by
 * hover alone. It is capped at `MAX_REGIONS` — the same cap the drawing itself has — so a value can go
 * unlisted only past that cap. A region no row matched is filled light grey AND outlined with a dashed
 * thicker stroke (a SHAPE difference, not only a fill difference), and its `<title>` is its label alone.
 *
 * THE IMAGE'S OWN NAME is the set's title (owner data, escaped), written into the `<svg>`'s `aria-label` and
 * its first-child `<title>`, and used as the markdown image's alt text: a bare count told a reader who cannot
 * see the picture nothing. No fixed words are invented for either; the title is the owner's own.
 *
 * NUMBERS: a value and a band's edges keep their own digits. At or above 1 the number is written to at most
 * two decimal places with trailing zeros dropped, so 123456.7 stays `123456.7` (never `123000`, which would
 * be wrong for money or an enrolment figure), 12.345 is `12.35` and 5 is `5`; a non-zero number below 1 keeps
 * three significant digits, so 0.004 stays `0.004` and never rounds to `0`; zero is `0`, and the sign is kept
 * (`-0.5`). A value at or above 1e15 keeps an exponent instead of overflowing to `0`, and below that no
 * exponent is written at all. No thousands separator is written: the value list and the colour key are
 * locale-free. A band's two edges are joined by an en dash with a space on each side (`-5 – -1`), so two
 * negative edges can never read as one number.
 *
 * SIZE: one asset must stay well under a recipient view's 1 MB ceiling, so the drawing is budgeted at
 * `MAX_SVG_BYTES`. `MAX_REGIONS` is a HARD cap on the regions one map draws (over it the regions whose keys
 * sort last are left out), which is what lets the value list (the same cap) name every drawn value; over
 * budget the loader then re-simplifies at a doubled tolerance and redraws (four times), then leaves regions
 * out in halves, and `choropleth_regions_dropped:<n>` is warned. Outlines therefore get coarser (the owner
 * accepted that) and a partly drawn map always says how many regions it shows. The loop's own work is
 * bounded: at most `MAX_DRAW_PASSES` redraws (65 draws with the first), each over at most `MAX_REGIONS`
 * regions, plus `MAX_RESIMPLIFY` simplifications, and `servers/shared/boundary-sets.js` refuses a set over
 * 200,000 positions and 20,000 rings at load, so one file cannot make one pass unbounded.
 *
 * THE COPY lives in `CHOROPLETH_COPY` (EN and ES, the shape `reports/recipient-copy.js` uses): four sentences
 * for what the map could not do, and three label lines for the receipt under it. The document writes the EN
 * column today, because no report document anywhere carries a language (every other fixed line is English);
 * the ES column ships complete and pinned so a language field can switch it on without new wording. No other
 * sentence is added: the image's colour key carries numbers only, and the value list has no heading.
 */
import {
  BOUNDARY_SET_ID_RE, loadBoundarySet, simplifyGeometry,
} from "../../../../shared/boundary-sets.js";
import { escapeRecipeText, readItemField } from "../../document.js";

/** The plot's own box, the same size `map.js` draws in. */
const WIDTH = 640;
const HEIGHT = 400;
const PAD = 24;

/** The asset budget: one SVG is one asset, and a recipient view drops one over 1 MB. */
export const MAX_SVG_BYTES = 700_000;

/**
 * The most regions one map draws: a HARD cap on the drawing, and the cap on the value list under it, so every
 * drawn region that has a value is listed.
 */
export const MAX_REGIONS = 400;

/** How many re-simplification passes the budget may spend before regions are dropped. */
const MAX_RESIMPLIFY = 4;

/**
 * How many redraws the budget loop may spend IN TOTAL (re-simplification, the region cap and halving alike),
 * so a run's drawing time has a stated ceiling: one first draw plus at most this many redraws.
 */
const MAX_DRAW_PASSES = 64;

/** A written number's most significant digits, for a non-zero magnitude below 1. */
const MAX_SIGNIFICANT_DIGITS = 3;

/** A written number's most decimal places, for a magnitude at or above 1. */
const MAX_DECIMALS = 2;

/** At or above this magnitude a number is written in exponent form rather than overflowing to `0`. */
const EXPONENT_AT = 1e15;

/** Labels are drawn into the drawing only while the map is small enough for them to be readable. */
const MAX_LABELLED_REGIONS = 40;

/** A drawn label's most characters. */
const LABEL_MAX = 24;

/**
 * The five stops of ONE hue (blue), monotonic in relative luminance from light to dark so the order reads
 * in greyscale: 0.897, 0.652, 0.383, 0.203, 0.083. Each neighbour differs by at least 0.08. Copied into this
 * module on purpose (owner's answer 5): the blog keeps its own `figure-colors.json` and this block depends on
 * no file outside itself.
 */
export const CHOROPLETH_STOPS = Object.freeze([
  "#eff3ff", "#bdd7e7", "#6baed6", "#3182bd", "#08519c",
]);

/**
 * How a region no row matched is drawn: a light grey fill AND a dashed, heavier outline, so the difference
 * from a valued region is carried by shape as well as by colour. `dasharray` is the SVG attribute value.
 */
export const CHOROPLETH_NEUTRAL = Object.freeze({
  fill: "#e5e7eb",
  stroke: "#6b7280",
  width: 1,
  dasharray: "3 2",
});

/**
 * Every word this block writes into a document, in one table (both languages complete). `{n}`, `{shown}`,
 * `{total}`, `{source}`, `{licence}` and `{date}` are the only placeholders, and each caller substitutes its
 * own value and never rewrites the rest of the line.
 */
export const CHOROPLETH_COPY = Object.freeze({
  en: Object.freeze({
    map_not_drawn: "This map could not be drawn: the boundary set it names is not available in this project. Add the set to this project, or choose another one in the map's settings.",
    items_not_shown: "{n} items are not on the map: no region matches them, or they have no value.",
    list_truncated: "Showing the {shown} highest of {total} regions.",
    regions_not_drawn: "The map shows {shown} of {total} regions.",
    sourceLine: "Source: {source}",
    licenceLine: "Licence: {licence}",
    retrievedLine: "Retrieved: {date}",
  }),
  es: Object.freeze({
    map_not_drawn: "No se pudo dibujar este mapa: el conjunto de límites que indica no está disponible en este proyecto. Añade el conjunto a este proyecto o elige otro en los ajustes del mapa.",
    items_not_shown: "{n} elementos no están en el mapa: ninguna región coincide con ellos o no tienen valor.",
    list_truncated: "Se muestran las {shown} regiones con los valores más altos de {total}.",
    regions_not_drawn: "El mapa muestra {shown} de {total} regiones.",
    sourceLine: "Fuente: {source}",
    licenceLine: "Licencia: {licence}",
    retrievedLine: "Obtenido: {date}",
  }),
});

/** The column the document writes today: no report document carries a language yet. */
const COPY = CHOROPLETH_COPY.en;

/** The settings this block knows; anything else is `bad_settings` at run time and its own name at save. */
const KNOWN_SETTINGS = Object.freeze([
  "boundarySet", "joinKey", "valueField", "labelField", "bins", "valueSuffix",
]);

function isPlainObject(value) {
  return value != null && typeof value === "object" && !Array.isArray(value);
}

/** The field tokens `validate` answers: the setting's own name, never prose. */
function validate(settings) {
  if (!isPlainObject(settings)) return ["settings"];
  const errors = [];
  for (const key of Object.keys(settings)) {
    if (!KNOWN_SETTINGS.includes(key)) errors.push(key);
  }
  if (typeof settings.boundarySet !== "string" || !BOUNDARY_SET_ID_RE.test(settings.boundarySet)) {
    errors.push("boundarySet");
  }
  if (typeof settings.joinKey !== "string" || !settings.joinKey.trim()) errors.push("joinKey");
  if (typeof settings.valueField !== "string" || !settings.valueField.trim()) errors.push("valueField");
  if (Object.hasOwn(settings, "labelField") && typeof settings.labelField !== "string") {
    errors.push("labelField");
  }
  if (Object.hasOwn(settings, "bins")
    && !(Number.isInteger(settings.bins) && settings.bins >= 2 && settings.bins <= CHOROPLETH_STOPS.length)) {
    errors.push("bins");
  }
  if (Object.hasOwn(settings, "valueSuffix")
    && (typeof settings.valueSuffix !== "string" || settings.valueSuffix.length > 20)) {
    errors.push("valueSuffix");
  }
  return [...new Set(errors)];
}

/** XML text escaping: everything drawn into the SVG goes through this. */
function escXml(value) {
  return String(value == null ? "" : value)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

/** A coordinate or a number as SVG text: at most two decimals, no trailing zeros, never an exponent. */
function n2(value) {
  const rounded = Math.round(value * 100) / 100;
  if (!Number.isFinite(rounded)) return "0";
  const text = String(rounded);
  return text.includes("e") ? rounded.toFixed(2) : text;
}

/**
 * Exponent notation expanded into plain decimal digits (`1e-7` → `0.0000001`), so no number below
 * `EXPONENT_AT` is ever written with an exponent. Anything already plain is returned as it is.
 */
function plainNumber(value) {
  const text = String(value);
  const match = /^(-?)(\d+)(?:\.(\d+))?e([+-]\d+)$/.exec(text);
  if (!match) return text;
  const sign = match[1];
  const digits = match[2] + (match[3] ?? "");
  const pointAt = match[2].length + Number(match[4]);
  if (pointAt <= 0) return `${sign}0.${"0".repeat(-pointAt)}${digits}`;
  if (pointAt >= digits.length) return `${sign}${digits}${"0".repeat(pointAt - digits.length)}`;
  return `${sign}${digits.slice(0, pointAt)}.${digits.slice(pointAt)}`;
}

/**
 * A number at or above 1 in magnitude, written to at most `MAX_DECIMALS` decimal places with trailing zeros
 * dropped: the value keeps its own whole digits, so a large money or enrolment figure is never rounded to
 * `123000`. `Math.round` on the scaled value is exact while the scaled value is a safe integer; past that a
 * fixed-point text is cut and trimmed instead.
 */
function decimalsText(value) {
  const scaled = value * (10 ** MAX_DECIMALS);
  const rounded = Math.round(scaled);
  if (Number.isSafeInteger(rounded)) return String(rounded / (10 ** MAX_DECIMALS));
  const fixed = value.toFixed(MAX_DECIMALS);
  return fixed.includes(".") ? fixed.replace(/0+$/, "").replace(/\.$/, "") : fixed;
}

/**
 * A value's own text, and a band edge's. At or above 1 the number keeps at most `MAX_DECIMALS` decimal
 * places (123456.7 is `123456.7`, 12.345 is `12.35`, 5 is `5`); a non-zero number below 1 keeps
 * `MAX_SIGNIFICANT_DIGITS` significant digits, so 0.004 is `0.004` and never `0`; zero is `0`, and the sign
 * is kept (-0.5 is `-0.5`). A huge number is not lost to `Math.round` overflow (1e308 is `1e+308`, never
 * `0`). Below `EXPONENT_AT` the answer is always plain decimal, and no thousands separator is ever written.
 */
function valueText(value) {
  if (!Number.isFinite(value)) return "0";
  const magnitude = Math.abs(value);
  if (magnitude === 0) return "0";
  if (magnitude >= EXPONENT_AT) return String(Number(value.toPrecision(MAX_SIGNIFICANT_DIGITS)));
  if (magnitude >= 1) return plainNumber(decimalsText(value));
  return plainNumber(Number(value.toPrecision(MAX_SIGNIFICANT_DIGITS)));
}

/** A field's value as a finite number, or null. A blank string is not a number. */
function numberOf(value) {
  if (typeof value === "number") return Number.isFinite(value) ? value : null;
  if (typeof value === "string" && value.trim() !== "") {
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
}

/** A feature's join key as the map compares it: a trimmed string, never a number. */
function keyOf(value) {
  if (value == null) return "";
  if (typeof value === "number" && Number.isFinite(value)) return String(value);
  return String(value).trim();
}

/** Every ring a Polygon or MultiPolygon carries. */
function ringsOf(geometry) {
  if (!isPlainObject(geometry)) return [];
  if (geometry.type === "Polygon") return geometry.coordinates;
  if (geometry.type === "MultiPolygon") return geometry.coordinates.flat();
  return [];
}

/** The colour a band of `count` bands gets: the five stops, evenly spaced (never a red/green pair). */
function stopFor(band, count) {
  if (count <= 1) return CHOROPLETH_STOPS[2];
  const last = CHOROPLETH_STOPS.length - 1;
  const index = Math.round((band * last) / (count - 1));
  return CHOROPLETH_STOPS[Math.max(0, Math.min(last, index))];
}

/**
 * The bands: equal intervals over the matched values' own range. `min === max` is ONE band (one colour, one
 * key row), and a run with fewer distinct values than `bins` draws one band per value, so a key never shows
 * an empty range.
 *
 * @param {number[]} values
 * @param {number} maxBands the setting, 2-5
 * @returns {{lo: number, hi: number, colour: string}[]} lowest first
 */
export function bandsFor(values, maxBands) {
  if (!Array.isArray(values) || values.length === 0) return [];
  let min = values[0];
  let max = values[0];
  for (const value of values) {
    if (value < min) min = value;
    if (value > max) max = value;
  }
  const distinct = new Set(values).size;
  if (min === max || distinct === 1) return [{ lo: min, hi: max, colour: stopFor(0, 1) }];
  const count = Math.max(2, Math.min(maxBands, distinct));
  const width = (max - min) / count;
  const bands = [];
  for (let index = 0; index < count; index += 1) {
    bands.push({
      lo: min + index * width,
      hi: index === count - 1 ? max : min + (index + 1) * width,
      colour: stopFor(index, count),
    });
  }
  return bands;
}

/** Which band a value falls in: the last band owns the maximum. */
function bandIndexOf(value, bands) {
  if (!bands.length) return -1;
  if (bands.length === 1) return 0;
  const width = bands[0].hi - bands[0].lo;
  if (!(width > 0)) return 0;
  const index = Math.floor((value - bands[0].lo) / width);
  return Math.max(0, Math.min(bands.length - 1, index));
}

/**
 * A band's numeric range as the key prints it: `0 – 1` (space, en dash, space), and a single-value band as
 * just its number. The dash is spaced on both sides so `-5 – -1` cannot read as one negative number.
 */
function bandText(band) {
  const lo = valueText(band.lo);
  const hi = valueText(band.hi);
  return lo === hi ? lo : `${lo} – ${hi}`;
}

/** One label, drawn or listed: the `labelField` property, else the region's join key. */
function labelOf(feature, labelField) {
  const raw = labelField ? feature.properties?.[labelField] : null;
  const text = raw == null ? "" : String(raw).trim();
  return text || feature.key;
}

/** A drawn label, cut to `LABEL_MAX` characters (the ellipsis is added, never counted). */
function shortLabel(label) {
  const text = String(label);
  return text.length > LABEL_MAX ? `${text.slice(0, LABEL_MAX)}…` : text;
}

/** The bounds of every drawn position, so the plot fits the features it has. */
function boundsOf(features) {
  let minLon = Infinity;
  let maxLon = -Infinity;
  let minLat = Infinity;
  let maxLat = -Infinity;
  for (const feature of features) {
    for (const ring of ringsOf(feature.geometry)) {
      for (const position of ring) {
        if (position[0] < minLon) minLon = position[0];
        if (position[0] > maxLon) maxLon = position[0];
        if (position[1] < minLat) minLat = position[1];
        if (position[1] > maxLat) maxLat = position[1];
      }
    }
  }
  if (!Number.isFinite(minLon) || !Number.isFinite(minLat)) {
    return { minLon: -180, maxLon: 180, minLat: -90, maxLat: 90 };
  }
  return { minLon, maxLon, minLat, maxLat };
}

/** The equirectangular fit of the features' own bounds into the plot box; a flat range is centred. */
function projector(bounds) {
  const innerW = WIDTH - PAD * 2;
  const innerH = HEIGHT - PAD * 2;
  const x = bounds.maxLon === bounds.minLon
    ? () => PAD + innerW / 2
    : (lon) => PAD + ((lon - bounds.minLon) / (bounds.maxLon - bounds.minLon)) * innerW;
  const y = bounds.maxLat === bounds.minLat
    ? () => PAD + innerH / 2
    : (lat) => HEIGHT - PAD - ((lat - bounds.minLat) / (bounds.maxLat - bounds.minLat)) * innerH;
  return { x, y };
}

/** One feature's rings as one path's `d`, with `fill-rule="evenodd"` so a hole stays a hole. */
function pathData(rings, project) {
  let d = "";
  for (const ring of rings) {
    for (let index = 0; index < ring.length; index += 1) {
      const position = ring[index];
      d += `${index === 0 ? "M" : "L"}${n2(project.x(position[0]))},${n2(project.y(position[1]))}`;
    }
    d += "Z";
  }
  return d;
}

/** Where a feature's label sits: the mean of its outer ring's positions. */
function labelPoint(rings, project) {
  const outer = Array.isArray(rings[0]) ? rings[0] : [];
  if (!outer.length) return { x: WIDTH / 2, y: HEIGHT / 2 };
  let sumLon = 0;
  let sumLat = 0;
  let count = 0;
  for (const position of outer) {
    sumLon += position[0];
    sumLat += position[1];
    count += 1;
  }
  if (!count) return { x: WIDTH / 2, y: HEIGHT / 2 };
  return { x: project.x(sumLon / count), y: project.y(sumLat / count) };
}

/**
 * The whole map as one `<svg>`: background, neutral regions, valued regions, labels (only on a small map),
 * then the colour key in the top-left corner of the image, low band at the top.
 *
 * The image's accessible name is the set's own `title` (owner data, escaped), in the `aria-label` and in the
 * drawing's first-child `<title>`.
 *
 * @param {{features: object[], values: Map<string, number>, bands: object[], labelField: string,
 *   labelsAllowed: boolean, title: string}} input
 * @returns {string}
 */
function drawSvg({ features, values, bands, labelField, labelsAllowed, title }) {
  const project = projector(boundsOf(features));
  const name = escXml(title);
  const parts = [];
  parts.push(`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${WIDTH} ${HEIGHT}"`
    + ` width="${WIDTH}" height="${HEIGHT}" role="img" aria-label="${name}">`);
  parts.push(`<title>${name}</title>`);
  parts.push(`<rect x="0" y="0" width="${WIDTH}" height="${HEIGHT}" fill="#ffffff" stroke="#d0d0d0"/>`);

  const neutral = [];
  const valued = [];
  for (const feature of features) {
    if (values.has(feature.key)) valued.push(feature);
    else neutral.push(feature);
  }

  for (const feature of neutral) {
    const rings = ringsOf(feature.geometry);
    parts.push(`<path d="${pathData(rings, project)}" fill="${CHOROPLETH_NEUTRAL.fill}"`
      + ` stroke="${CHOROPLETH_NEUTRAL.stroke}" stroke-width="${CHOROPLETH_NEUTRAL.width}"`
      + ` stroke-dasharray="${CHOROPLETH_NEUTRAL.dasharray}">`
      + `<title>${escXml(labelOf(feature, labelField))}</title></path>`);
  }

  for (const feature of valued) {
    const rings = ringsOf(feature.geometry);
    const value = values.get(feature.key);
    const band = bands[bandIndexOf(value, bands)];
    const colour = band ? band.colour : CHOROPLETH_STOPS[2];
    parts.push(`<path d="${pathData(rings, project)}" fill="${colour}"`
      + ` stroke="#ffffff" stroke-width="0.5">`
      + `<title>${escXml(labelOf(feature, labelField))}: ${escXml(valueText(value))}</title></path>`);
  }

  if (labelsAllowed) {
    for (const feature of valued) {
      const point = labelPoint(ringsOf(feature.geometry), project);
      parts.push(`<text x="${n2(point.x)}" y="${n2(point.y)}" text-anchor="middle"`
        + ` dominant-baseline="central" font-family="sans-serif" font-size="11"`
        + ` fill="#1d1d1f" stroke="#ffffff" stroke-width="2" paint-order="stroke">`
        + `${escXml(shortLabel(labelOf(feature, labelField)))}</text>`);
    }
  }

  // The colour key: swatches with their numeric range, low band at the TOP, inside the image.
  if (bands.length) {
    const rowH = 14;
    const swatchW = 18;
    const swatchH = 10;
    const inner = 8;
    const panelW = 118;
    const panelH = inner * 2 + bands.length * rowH;
    parts.push(`<rect x="8" y="8" width="${panelW}" height="${panelH}" fill="#ffffff"`
      + ` stroke="#cbd5e1"/>`);
    bands.forEach((band, index) => {
      const top = 8 + inner + index * rowH;
      parts.push(`<rect x="${8 + inner}" y="${top}" width="${swatchW}" height="${swatchH}"`
        + ` fill="${band.colour}" stroke="#6b7280" stroke-width="0.5"/>`);
      parts.push(`<text x="${8 + inner + swatchW + 6}" y="${top + swatchH - 1}"`
        + ` font-family="sans-serif" font-size="10" fill="#1d1d1f">${escXml(bandText(band))}</text>`);
    });
  }

  parts.push("</svg>");
  return parts.join("");
}

/**
 * Draw the map inside the asset budget. `MAX_REGIONS` is a hard cap (regions whose keys sort last are left
 * out first), then the drawing re-simplifies at a doubled tolerance while it is over (four passes), then
 * leaves regions out in halves, then coarsens again — and every redraw is counted against `MAX_DRAW_PASSES`,
 * so the loop's passes are bounded however hostile the file is. The regions left out are counted, and the
 * run always says how many regions it shows.
 *
 * Worst case: one first draw plus `MAX_DRAW_PASSES` (64) redraws, i.e. 65 draws, each over at most
 * `MAX_REGIONS` regions once the cap has been applied, and at most `MAX_RESIMPLIFY` (4) simplifications, each
 * one Ramer-Douglas-Peucker pass per ring. `servers/shared/boundary-sets.js` refuses a set over 200,000
 * positions and 20,000 rings at load, so neither one draw nor one simplification pass is unbounded.
 *
 * @returns {{svg: string, features: object[], dropped: number}}
 */
function drawWithinBudget(input) {
  let features = input.features;
  let tolerance = Number.isFinite(input.precision) && input.precision > 0 ? input.precision : 0;
  let dropped = 0;
  let passes = 0;
  const draw = () => drawSvg({ ...input, features });
  let svg = draw();
  const over = () => Buffer.byteLength(svg, "utf8") > MAX_SVG_BYTES;
  const redraw = () => {
    svg = draw();
    passes += 1;
  };
  const resimplify = () => {
    tolerance = tolerance > 0 ? tolerance * 2 : 0.001;
    features = features.map((feature) => ({
      ...feature, geometry: simplifyGeometry(feature.geometry, tolerance),
    }));
    redraw();
  };

  // The region cap, whatever the byte budget says: the map draws at most MAX_REGIONS regions, which is
  // exactly the cap the value list under it has, so every drawn region's value is always listed.
  if (features.length > MAX_REGIONS) {
    const ordered = [...features].sort((a, b) => (a.key < b.key ? -1 : (a.key > b.key ? 1 : 0)));
    dropped += ordered.length - MAX_REGIONS;
    features = ordered.slice(0, MAX_REGIONS);
    redraw();
  }

  for (let pass = 0; pass < MAX_RESIMPLIFY && over() && passes < MAX_DRAW_PASSES; pass += 1) {
    resimplify();
  }
  // Still over: halve the drawn regions, then coarsen again. The map always fits, and the run always says
  // how many regions it shows.
  while (over() && features.length > 1 && passes < MAX_DRAW_PASSES) {
    const keep = Math.max(1, Math.floor(features.length / 2));
    dropped += features.length - keep;
    features = features.slice(0, keep);
    redraw();
  }
  while (over() && passes < MAX_DRAW_PASSES) {
    resimplify();
  }
  return { svg, features, dropped };
}

/** One label line of the receipt: the fixed template, with the owner's own value escaped into it. */
function receiptLine(template, value) {
  // A function replacement, so a value carrying `$&` or `$'` is written as it is and not as a pattern.
  return template.replace(/\{\w+\}/, () => escapeRecipeText(value));
}

/** The whole section: the image, the value list (highest first), the receipt, then the notes. */
function sectionMarkdown({ assetPath, imageAlt, labels, total, notes, receipt, truncated }) {
  const lines = [`![${escapeRecipeText(imageAlt)}](${assetPath})`, ""];
  for (const entry of labels) {
    lines.push(`- ${escapeRecipeText(entry.label)}: ${escapeRecipeText(valueText(entry.value))}`
      + `${escapeRecipeText(entry.suffix)}`);
  }
  lines.push("");
  lines.push(escapeRecipeText(receipt.title));
  lines.push(receiptLine(COPY.sourceLine, receipt.source));
  lines.push(receiptLine(COPY.licenceLine, receipt.licence));
  lines.push(receiptLine(COPY.retrievedLine, receipt.retrieved));
  if (truncated) {
    lines.push("");
    lines.push(COPY.list_truncated
      .replace("{shown}", () => String(MAX_REGIONS))
      .replace("{total}", () => String(total)));
  }
  if (notes.length) {
    if (!truncated) lines.push("");
    for (const note of notes) lines.push(note);
  }
  return lines.join("\n");
}

/** The block's run: join, band, draw, compose. */
function run(ctx, input) {
  const items = Array.isArray(input?.items) ? input.items : [];
  const sections = Array.isArray(input?.sections) ? input.sections : [];
  const unchanged = { items, sections };

  // An unapproved block of a gated preview reads nothing: no file, no section, no warning.
  if (ctx?.blockUnapproved === true) return unchanged;

  const settings = isPlainObject(ctx?.block?.settings) ? ctx.block.settings : {};
  if (validate(settings).length) return refusal(ctx, unchanged, "bad_settings");

  const boundaryDir = typeof ctx?.boundaryDir === "string" ? ctx.boundaryDir : "";
  if (!boundaryDir) return refusal(ctx, unchanged, "workspace_not_available");

  let set;
  try {
    set = loadBoundarySet(boundaryDir, settings.boundarySet);
  } catch (err) {
    const code = err && typeof err.code === "string" ? err.code : "read_failed";
    return refusal(ctx, unchanged, code);
  }
  // A recipe may not join on a property the set's own receipt does not name.
  if (set.joinKey !== settings.joinKey) return refusal(ctx, unchanged, "boundary_set_mismatch");

  const bins = Number.isInteger(settings.bins) ? settings.bins : CHOROPLETH_STOPS.length;
  const labelField = typeof settings.labelField === "string" ? settings.labelField : "name";
  const suffix = typeof settings.valueSuffix === "string" ? settings.valueSuffix : "";

  // The join: a row's key is a STRING (so `001234` and `1234` differ), and the first row per region wins.
  const byKey = new Map(set.features.map((feature) => [feature.key, feature]));
  const values = new Map();
  let unmatched = 0;
  let invalid = 0;
  for (const item of items) {
    const key = keyOf(readItemField(item, settings.joinKey));
    const feature = key ? byKey.get(key) : undefined;
    if (!feature) {
      unmatched += 1;
      continue;
    }
    const value = numberOf(readItemField(item, settings.valueField));
    if (value == null) {
      invalid += 1;
      continue;
    }
    if (!values.has(key)) values.set(key, value);
  }

  const bands = bandsFor([...values.values()], bins);
  // The image's accessible name and alt text are the set's own title (owner data); with no title, the field
  // the values were read from. No fixed words are invented for either.
  const imageTitle = set.title || settings.valueField;
  const rendered = drawWithinBudget({
    features: set.features,
    values,
    bands,
    labelField,
    labelsAllowed: values.size <= MAX_LABELLED_REGIONS,
    precision: set.precision,
    title: imageTitle,
  });

  const assetPath = `choropleth-${ctx.blockId}.svg`;
  const asset = {
    path: assetPath,
    contentType: "image/svg+xml",
    base64: Buffer.from(rendered.svg, "utf8").toString("base64"),
  };

  // The value list: EVERY drawn region that has a value, highest first (ties by key), which is the map's
  // text form. The drawing itself never exceeds MAX_REGIONS, so this cap can bite only if that ever rises;
  // MAX_REGIONS is used rather than a smaller list cap so no drawn value can hide below it.
  const drawnKeys = new Set(rendered.features.map((feature) => feature.key));
  const ordered = [...values.entries()]
    .filter(([key]) => drawnKeys.has(key))
    .map(([key, value]) => ({ key, value }))
    .sort((a, b) => (b.value - a.value) || (a.key < b.key ? -1 : (a.key > b.key ? 1 : 0)));
  const listed = ordered.slice(0, MAX_REGIONS).map((entry) => ({
    label: labelOf(byKey.get(entry.key), labelField),
    value: entry.value,
    suffix,
  }));
  const truncated = ordered.length > MAX_REGIONS;

  const notes = [];
  const leftOut = unmatched + invalid;
  if (leftOut > 0) notes.push(COPY.items_not_shown.replace("{n}", () => String(leftOut)));
  if (rendered.dropped > 0) {
    notes.push(COPY.regions_not_drawn
      .replace("{shown}", () => String(rendered.features.length))
      .replace("{total}", () => String(set.featureCount)));
  }

  const markdown = sectionMarkdown({
    assetPath,
    imageAlt: imageTitle,
    labels: listed,
    total: ordered.length,
    notes,
    truncated,
    receipt: {
      title: set.title, source: set.source, licence: set.licence, retrieved: set.retrieved,
    },
  });

  const out = { items, sections: [...sections, { type: "choropleth", blockId: ctx.blockId, markdown, assets: [asset] }] };
  const warnings = [];
  if (unmatched > 0) warnings.push({ code: `choropleth_keys_unmatched:${unmatched}` });
  if (invalid > 0) warnings.push({ code: `choropleth_values_invalid:${invalid}` });
  if (rendered.dropped > 0) warnings.push({ code: `choropleth_regions_dropped:${rendered.dropped}` });
  if (warnings.length) out.warnings = warnings;
  return out;
}

/** The honest section a map that could not be drawn leaves behind: one sentence, and the code word. */
function refusal(ctx, unchanged, code) {
  return {
    items: unchanged.items,
    sections: [
      ...unchanged.sections,
      { type: "choropleth", blockId: ctx.blockId, markdown: COPY.map_not_drawn },
    ],
    warnings: [{ code }],
  };
}

export const choroplethBlock = Object.freeze({
  type: "choropleth",
  kind: "present",
  sourceBearing: true,
  validate,
  run,
});