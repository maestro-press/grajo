/**
 * Crow Tax — tax identification numbers in tool answers.
 *
 * A tool answer goes to a model (and from there to a transcript), so it shows only the last
 * four digits of an SSN, ITIN, EIN or other TIN: `***-**-6789`. The full value stays in the
 * sealed record; forms are filled from that, and the owner's panel (behind the dashboard
 * login) still shows it for editing. Masking happens once, on the way out of every tool, over
 * the text, the structured content and every other part of a result, errors included.
 */

const hide = (digits) => {
  const seen = digits.replace(/\D/g, "").length;
  let left = seen - 4;
  return digits.replace(/\d/g, (d) => (left-- > 0 ? "*" : d));
};

// A field name that says it holds a TIN. The label starts a word or a camelCase hump, so
// `employeeSsn` and `recipientTIN` match while `routingNumber` and `settings` (a `tin` in the
// middle of a lowercase word) do not. No `i` flag: it would turn the hump test off.
const START = "(?:(?<![A-Za-z])|(?<=[a-z0-9])(?=[A-Z]))";
const CODE = "(?:SSN|Ssn|ssn|ITIN|Itin|itin|EIN|Ein|ein|TIN|Tin|tin)";
const WORDS = "(?:[Ss]ocial[ -][Ss]ecurity(?:[ -](?:[Nn]umber|[Nn]o\\.?|#))?|SOCIAL[ -]SECURITY(?:[ -](?:NUMBER|NO\\.?|#))?)";
const VALUE = "(\\d[\\d -]{7,11}\\d)(?!\\d)";
const LABELLED = new RegExp(`(${START}(?:${CODE}[A-Za-z_]*|${WORDS})["']?[ \\t]*[:=]?[ \\t]*["']?[ \\t]*)${VALUE}`, "g");
// 123-45-6789 and 12-3456789 shapes, whatever the label.
const DASHED = /(?<!\d)(\d{3}-\d{2}-\d{4}|\d{2}-\d{7})(?!\d)/g;
// A label that holds "ssn" or "itin" anywhere, in any case (employeessn, EMPLOYEESSN,
// TAXPAYER_SSN): nothing else is spelled that way, so no word-start rule is needed.
const LABELLED_ANY = new RegExp(`([A-Za-z_]*(?:ssn|itin)[A-Za-z_]*["']?[ \\t]*[:=]?[ \\t]*["']?[ \\t]*)${VALUE}`, "gi");
const ANCHORED_KEY = new RegExp(`${START}${CODE}`);
const TIN_KEY = { test: (key) => /ssn|itin/i.test(key) || ANCHORED_KEY.test(key) };

export function maskTins(text) {
  return String(text)
    .replace(LABELLED, (_, label, value) => label + hide(value))
    .replace(LABELLED_ANY, (_, label, value) => label + hide(value))
    .replace(DASHED, (value) => hide(value));
}

function maskValue(value, key = "") {
  if (typeof value === "string") {
    if (TIN_KEY.test(key) && /^\d[\d -]{7,11}\d$/.test(value)) return hide(value);
    return maskTins(value);
  }
  if (typeof value === "number" && TIN_KEY.test(key) && /^\d{9}$/.test(String(value))) return hide(String(value));
  if (Array.isArray(value)) return value.map((v) => maskValue(v, key));
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, maskValue(v, k)]));
  }
  return value;
}

/** The same, over the whole result: every part of `content`, `structuredContent`, anything else. */
export function maskResult(result) {
  if (!result || typeof result !== "object") return result;
  return maskValue(result);
}
