/**
 * Backlog #89: the guides name buttons by their label in bold ("tap **Start now**"). This finds
 * every bold phrase a guide presents as a control and checks that the label exists in the UI.
 *
 * A phrase counts as a control when a control word sits near it on the same line (TRIGGERS: "button",
 * "tap", "click", "botón", "toca"...). Code spans, lead-in labels ("**Scope:**"), list-item headings,
 * headings, tables and fenced code are skipped. Symbol-only labels ("⋯", "+") are skipped too.
 * A group ("**All · Crow · Box**") or a path ("**Messages → + → New group**") is checked part by part.
 *
 * "Exists in the UI" means the phrase, without surrounding icons, quotes and punctuation, is a
 * shared i18n value or appears inside a string literal of the shipped source (servers/ and
 * bundles/: .js, .mjs, .html; comments removed), or an add-on name in registry/add-ons.json. Bundle
 * panels keep their own strings, so the
 * literal scan is what covers them; matching inside a literal covers labels the code composes.
 */
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { execFileSync } from "node:child_process";

export const GUIDE_DIRS = [["en", "docs/guide"], ["es", "docs/es/guide"]];
export const TRIGGERS = {
  en: /\b(button|buttons|tap|taps|tapping|click|clicks|clicking|press|choose|select|toggle|switch|link|tab|menu)\b/i,
  es: /(?:^|[^\p{L}])(botón|botones|toca|tocar|pulsa|pulsar|haz clic|clic|elige|selecciona|interruptor|enlace|pestaña|menú)(?=$|[^\p{L}])/iu,
};
const BOLD = /\*\*([^*\n]{1,60})\*\*/g;
const LIT = /'((?:[^'\\\n]|\\.){1,200})'|"((?:[^"\\\n]|\\.){1,200})"|`([^`\n]{1,200})`|>([^<>{}\n]{1,200})</g;

/** Lowercase, one space, "..." as "…", no surrounding icons, quotes or punctuation (a trailing "…" stays). */
export function normLabel(s) {
  return String(s).replace(/\.\.\./g, "…").replace(/\s+/g, " ").trim()
    .replace(/^[^\p{L}\p{N}]+/u, "").replace(/[^\p{L}\p{N}…]+$/u, "").toLowerCase();
}

/** Every UI string: shared i18n values (en and es) and the shipped source's string literals. */
export async function uiStrings(root) {
  const out = new Set();
  const { translations } = await import(join(root, "servers/gateway/dashboard/shared/i18n.js"));
  for (const v of Object.values(translations)) for (const l of ["en", "es"]) if (v && typeof v[l] === "string") out.add(normLabel(v[l]));
  const files = execFileSync("git", ["-C", root, "ls-files", "servers", "bundles"], { encoding: "utf8" }).split("\n")
    .filter((f) => /\.(m?js|html)$/.test(f) && !/node_modules|\/vendor\/|\.min\./.test(f));
  for (const f of files) {
    let src;
    try { src = readFileSync(join(root, f), "utf8"); } catch { continue; }
    src = src.replace(/\/\*[\s\S]*?\*\//g, " ").replace(/(^|[^:"'`\\])\/\/[^\n]*/g, "$1");
    for (const m of src.matchAll(LIT)) {
      const raw = (m[1] ?? m[2] ?? m[3] ?? m[4]).replace(/\\u([0-9a-fA-F]{4})/g, (_, h) => String.fromCharCode(parseInt(h, 16))).replace(/\\(.)/g, "$1")
        .replace(/&amp;/g, "&").replace(/&hellip;/g, "…").replace(/&quot;/g, '"').replace(/&#0?39;|&apos;/g, "'").replace(/&nbsp;/g, " ");
      // A template literal's pieces around ${...} are separate strings.
      for (const piece of raw.split(/\$\{[^}]*\}?/)) if (/\p{L}/u.test(piece)) out.add(normLabel(piece));
    }
  }
  // Add-on store names (Extensions lists them from the registry).
  try {
    const reg = JSON.parse(readFileSync(join(root, "registry/add-ons.json"), "utf8"));
    for (const a of reg["add-ons"] || reg.addons || []) if (a && typeof a.name === "string") out.add(normLabel(a.name));
  } catch { /* no registry: the store names are simply not known */ }
  return out;
}

/** True when the label is a UI string, or appears inside one. */
export function labelExists(label, strings, joined) {
  const n = normLabel(label);
  if (strings.has(n) || strings.has(n + "…") || strings.has(n.replace(/…$/, ""))) return true;
  return n.length >= 4 && joined.includes(n.replace(/…$/, ""));
}

/** [{ lang, file, line, label }] for every bold control label in the guides that is not in the UI. */
export async function unknownGuideLabels(root) {
  const strings = await uiStrings(root);
  const joined = "\u0000" + [...strings].join("\u0000") + "\u0000";
  const out = [];
  for (const [lang, dir] of GUIDE_DIRS) {
    for (const f of readdirSync(join(root, dir)).filter((x) => x.endsWith(".md")).sort()) {
      const lines = readFileSync(join(root, dir, f), "utf8").split("\n");
      let fence = false;
      lines.forEach((ln, i) => {
        if (/^\s*(```|~~~)/.test(ln)) { fence = !fence; return; }
        if (fence || /^\s*#/.test(ln) || /^\s*\|/.test(ln)) return;
        for (const m of ln.matchAll(BOLD)) {
          const label = m[1].trim();
          if (/^`/.test(label) || /:$/.test(label)) continue;                                   // code, or a lead-in label
          if (/^\s*(?:[-*+]|\d+\.)?\s*$/.test(ln.slice(0, m.index))) continue;                   // a list item's or paragraph's heading
          if (!/\p{L}/u.test(label)) continue;                                                  // symbol-only
          const win = ln.slice(Math.max(0, m.index - 60), m.index + m[0].length + 40);
          if (!TRIGGERS[lang].test(win)) continue;
          // A group of controls ("**All · Crow · Box**") or a path ("**Messages → + → New group**"): each part.
          const parts = label.split(/\s+[·→]\s+/).filter((p) => /\p{L}/u.test(p));
          if (!parts.every((p) => labelExists(p, strings, joined))) out.push({ lang, file: `${dir}/${f}`, line: i + 1, label });
        }
      });
    }
  }
  return out;
}
