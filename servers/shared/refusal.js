/**
 * One shape for a refusal a model or a person reads (#73 part 2):
 *   "<what>: <why>.[ This is never allowed.][ Next: <next>]"
 * - what:  what was refused, short ("Network request refused").
 * - why:   the reason in plain words, naming the thing refused where that helps.
 * - next:  the next step the reader or the owner can take, naming the exact setting where one exists.
 * - never: true when nothing can allow it; said plainly so a model does not retry around it.
 * - lang:  "en" (default) or "es": only the connectors are translated; the parts arrive in that language.
 * The result is always one line, so it is safe in a log line, a JSON string and (via refusalPhrase) an
 * HTTP reason phrase. Pure; no I/O.
 */

const oneLine = (s) => String(s ?? "").replace(/[\u0000-\u001f\u007f]+/g, " ").replace(/ {2,}/g, " ").trim();
const sentence = (s) => (/[.!?]$/.test(s) ? s : `${s}.`);
const CONNECTORS = Object.freeze({
  en: { never: "This is never allowed.", next: "Next:" },
  es: { never: "Esto nunca está permitido.", next: "Siguiente:" },
});

/**
 * @param {{what: string, why: string, next?: string, never?: boolean, lang?: string}} parts
 * @returns {string}
 */
export function refusal({ what, why, next, never = false, lang = "en" } = {}) {
  const c = CONNECTORS[lang] || CONNECTORS.en;
  const w = oneLine(what);
  const y = oneLine(why);
  if (!w) throw new TypeError("refusal: what is required");
  if (!y) throw new TypeError("refusal: why is required");
  let out = `${w}: ${sentence(y)}`;
  if (never) out += ` ${c.never}`;
  const n = oneLine(next);
  if (n) out += ` ${c.next} ${sentence(n)}`;
  return out;
}

/**
 * An HTTP reason phrase from a refusal's short form: printable ASCII only, one line, at most `max`
 * characters. Some clients (Python requests, for one) show only this phrase for a failed proxy tunnel.
 * @param {string} text
 * @param {number} [max=120]
 */
export function refusalPhrase(text, max = 120) {
  const ascii = oneLine(text).replace(/[^\x20-\x7e]/g, "").replace(/ {2,}/g, " ").trim();
  if (!ascii) return "Refused";
  return ascii.length <= max ? ascii : ascii.slice(0, max - 3).trimEnd() + "...";
}
