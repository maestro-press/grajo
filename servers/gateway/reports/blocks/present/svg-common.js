/**
 * The two things every map-shaped present block writes into a drawing: text, and a number.
 *
 * They live here because two blocks now draw (`choropleth` and `layered_map`), and a report's numbers must
 * read the same in both: moving the helpers changes no output, and the choropleth's own golden SVG is
 * unchanged by the import.
 *
 * `escXml` is XML TEXT escaping, and it is the only way data enters a drawing: an attribute value this
 * module's callers write themselves needs no escaping, and every text node and every data-bearing
 * attribute goes through here.
 *
 * The numbers keep their own digits. At or above 1 a number is written to at most two decimal places with
 * trailing zeros dropped, so 123456.7 stays `123456.7` (never `123000`, which would be wrong for money or
 * an enrolment figure), 12.345 is `12.35` and 5 is `5`; a non-zero number below 1 keeps three significant
 * digits, so 0.004 stays `0.004` and never rounds to `0`; zero is `0`, and the sign is kept (`-0.5`). A
 * number at or above 1e15 keeps an exponent instead of overflowing to `0`, and below that no exponent is
 * written at all. No thousands separator is written: these numbers are locale-free.
 *
 * `numberOf` is the reader both blocks use: a field's value as a finite number, or null. A blank string is
 * not a number, and neither is a boolean.
 */

/** A written number's most significant digits, for a non-zero magnitude below 1. */
const MAX_SIGNIFICANT_DIGITS = 3;

/** A written number's most decimal places, for a magnitude at or above 1. */
const MAX_DECIMALS = 2;

/** At or above this magnitude a number is written in exponent form rather than overflowing to `0`. */
const EXPONENT_AT = 1e15;

/**
 * XML text escaping: everything drawn into an SVG goes through this.
 *
 * @param {*} value
 * @returns {string}
 */
export function escXml(value) {
  return String(value == null ? "" : value)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

/**
 * A coordinate or a number as SVG text: at most two decimals, no trailing zeros, never an exponent.
 *
 * @param {number} value
 * @returns {string}
 */
export function n2(value) {
  const rounded = Math.round(value * 100) / 100;
  if (!Number.isFinite(rounded)) return "0";
  const text = String(rounded);
  return text.includes("e") ? rounded.toFixed(2) : text;
}

/**
 * Exponent notation expanded into plain decimal digits (`1e-7` → `0.0000001`), so no number below
 * `EXPONENT_AT` is ever written with an exponent. Anything already plain is returned as it is.
 *
 * @param {number} value
 * @returns {string}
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
 *
 * @param {number} value
 * @returns {string}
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
 *
 * @param {number} value
 * @returns {string}
 */
export function valueText(value) {
  if (!Number.isFinite(value)) return "0";
  const magnitude = Math.abs(value);
  if (magnitude === 0) return "0";
  if (magnitude >= EXPONENT_AT) return String(Number(value.toPrecision(MAX_SIGNIFICANT_DIGITS)));
  if (magnitude >= 1) return plainNumber(decimalsText(value));
  return plainNumber(Number(value.toPrecision(MAX_SIGNIFICANT_DIGITS)));
}

/**
 * A field's value as a finite number, or null. A blank string is not a number.
 *
 * @param {*} value
 * @returns {number|null}
 */
export function numberOf(value) {
  if (typeof value === "number") return Number.isFinite(value) ? value : null;
  if (typeof value === "string" && value.trim() !== "") {
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
}