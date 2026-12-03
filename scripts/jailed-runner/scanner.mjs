/**
 * The jailed runner's script scanner (spec §9.2, Kevin's Q4: a flagged script
 * does not run, and the owner sees it).
 *
 * The rule list is DATA in this file: one frozen entry per rule, with a stable
 * id (a finding names it), a plain-English reason (why the rule exists), and a
 * pattern or a literal check. Three kinds:
 *
 *   regex     the pattern appears on a source line;
 *   call-arg  the named call takes a NON-LITERAL first argument (exec/eval/
 *             compile of computed text, importlib of a computed module name);
 *   literal   a string literal in the script is an absolute path, or contains
 *             `..` (a path outside the run).
 *
 * A finding is `{rule, line, excerpt}` and nothing else: no script text ever
 * leaves this module, and the excerpt is capped and control-stripped because a
 * flagged script is shown back to the operator.
 *
 * The scanner is NOT the boundary. The jail is (#57 §4: the walls held). This
 * exists so intent is visible before a run starts.
 */
import { excerpt as excerptOf } from "./text.mjs";

/** The most an excerpt may hold. */
export const EXCERPT_MAX = 160;

const rule = (id, kind, pattern, why, extra = {}) => Object.freeze({ id, kind, pattern: pattern ?? null, why, ...extra });

/** The frozen rule list. Order is the report order. */
export const SCANNER_RULES = Object.freeze([
  // Process and FFI escapes.
  rule("process-subprocess", "regex", "\\bsubprocess\\b", "starting another program is outside what a run may do"),
  rule("process-os-system", "regex", "\\bos\\s*\\.\\s*system\\b", "a shell command is outside what a run may do"),
  rule("process-os-exec", "regex", "\\bos\\s*\\.\\s*exec\\w*\\b", "replacing the interpreter with another program is outside what a run may do"),
  rule("process-os-spawn", "regex", "\\bos\\s*\\.\\s*spawn\\w*\\b", "starting another program is outside what a run may do"),
  rule("process-os-fork", "regex", "\\bos\\s*\\.\\s*fork\\b", "forking another process is outside what a run may do"),
  rule("process-pty", "regex", "\\bpty\\b", "a pseudo-terminal is outside what a run may do"),
  rule("process-ctypes", "regex", "\\bctypes\\b", "calling native code through ctypes is outside what a run may do"),
  rule("process-cffi", "regex", "\\bcffi\\b", "calling native code through cffi is outside what a run may do"),
  // Network.
  rule("net-socket", "regex", "\\bsocket\\b", "a run has no network, and this script wants one"),
  rule("net-urllib", "regex", "\\burllib\\b", "a run has no network, and this script wants one"),
  rule("net-http-client", "regex", "\\bhttp\\s*\\.\\s*client\\b", "a run has no network, and this script wants one"),
  rule("net-requests", "regex", "\\brequests\\b", "a run has no network, and this script wants one"),
  rule("net-asyncio-streams", "regex", "\\basyncio\\s*\\.\\s*(?:open_connection|start_server|start_unix_server|create_connection)\\b", "a run has no network, and this script wants a stream"),
  // Code loading.
  rule("code-exec", "call-arg", "\\b(?:exec|eval|compile)\\s*\\(", "exec/eval/compile of text that is not a literal hides what will run"),
  rule("code-importlib", "call-arg", "\\bimportlib\\s*\\.\\s*import_module\\s*\\(", "importing a module named by a variable hides what will run"),
  rule("code-dunder-import", "regex", "\\b__import__\\b", "importing through __import__ hides what will run"),
  // Blender's own escapes.
  rule("blender-read-userpref", "regex", "\\bwm\\s*\\.\\s*read_userpref\\b", "the operator's Blender preferences and add-ons are never loaded by a run"),
  rule("blender-register-addon", "regex", "\\bbpy\\s*\\.\\s*utils\\s*\\.\\s*register_\\w*", "registering an add-on changes the interpreter, not the scene"),
  rule("blender-addon-utils", "regex", "\\baddon_utils\\b", "add-ons are outside what a run may do"),
  rule("blender-app-handlers", "regex", "\\bbpy\\s*\\.\\s*app\\s*\\.\\s*handlers\\b", "a handler runs later, outside the operation the caller asked for"),
  // Paths outside the run.
  rule("path-absolute", "literal", null, "an absolute path points outside the run directory", { want: "absolute" }),
  rule("path-traversal", "literal", null, "a path with .. points outside the run directory", { want: "dotdot" }),
]);

const LITERAL_RE = /(?<![A-Za-z0-9_])(?:[rRbBuUfF]{1,2})?("""[\s\S]*?"""|'''[\s\S]*?'''|"(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])*')/g;
const SINGLE_LITERAL_RE = /^(?:[rRbBuUfF]{1,2})?("""[\s\S]*"""|'''[\s\S]*'''|"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*')$/;

/** 1-based line number of a source index. */
function lineAt(src, index) {
  let line = 1;
  for (let i = 0; i < index && i < src.length; i++) if (src.charCodeAt(i) === 10) line += 1;
  return line;
}

/** The source line that holds `index`. */
function lineTextAt(src, index) {
  const start = src.lastIndexOf("\n", index - 1) + 1;
  const end = src.indexOf("\n", index);
  return src.slice(start, end < 0 ? src.length : end);
}

/**
 * The first argument of a call whose `(` ends at `from`: up to the matching `)`
 * or the first top-level `,`. Quotes and brackets are respected.
 */
function firstArgument(src, from) {
  let depth = 0;
  let quote = null;
  for (let i = from; i < src.length; i++) {
    const ch = src[i];
    if (quote) {
      if (ch === "\\") { i += 1; continue; }
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === "'" || ch === "\"") { quote = ch; continue; }
    if (ch === "(" || ch === "[" || ch === "{") { depth += 1; continue; }
    if (ch === ")" || ch === "]" || ch === "}") {
      if (depth === 0) return src.slice(from, i);
      depth -= 1;
      continue;
    }
    if (ch === "," && depth === 0) return src.slice(from, i);
  }
  return src.slice(from);
}

/** Is the argument exactly one string literal (so its text is known before the run)? */
function isStringLiteral(arg) {
  return SINGLE_LITERAL_RE.test(String(arg).trim());
}

/** Every string literal in the script, with its content, line and source line. */
function stringLiterals(src) {
  const out = [];
  for (const match of src.matchAll(LITERAL_RE)) {
    const raw = match[1];
    // The content with its quotes removed (the prefix is outside the group).
    const body = raw.startsWith("\"\"\"") || raw.startsWith("'''") ? raw.slice(3, -3) : raw.slice(1, -1);
    out.push({ value: body, line: lineAt(src, match.index), lineText: lineTextAt(src, match.index) });
  }
  return out;
}

/**
 * Scan a script's text. Returns the findings in rule-table order, one per
 * (rule, line). `profile` is accepted so a future rule can be profile-specific;
 * today every profile is held to the same list.
 */
export function scanScript(text, profile = "blender") {
  void profile;
  const src = typeof text === "string" ? text : "";
  const findings = [];
  const seen = new Set();
  const add = (ruleId, line, source) => {
    const key = `${ruleId}:${line}`;
    if (seen.has(key)) return;
    seen.add(key);
    findings.push({ rule: ruleId, line, excerpt: excerptOf(source, EXCERPT_MAX) });
  };
  if (!src) return findings;

  const lines = src.split("\n");
  for (const r of SCANNER_RULES) {
    if (r.kind !== "regex") continue;
    const re = new RegExp(r.pattern);
    for (let i = 0; i < lines.length; i++) if (re.test(lines[i])) add(r.id, i + 1, lines[i]);
  }
  for (const r of SCANNER_RULES) {
    if (r.kind !== "call-arg") continue;
    const re = new RegExp(r.pattern, "g");
    for (const match of src.matchAll(re)) {
      const arg = firstArgument(src, match.index + match[0].length);
      if (!isStringLiteral(arg)) add(r.id, lineAt(src, match.index), lineTextAt(src, match.index));
    }
  }
  const literals = stringLiterals(src);
  for (const r of SCANNER_RULES) {
    if (r.kind !== "literal") continue;
    for (const lit of literals) {
      if (r.want === "absolute" && lit.value.startsWith("/")) add(r.id, lit.line, lit.lineText);
      if (r.want === "dotdot" && lit.value.includes("..")) add(r.id, lit.line, lit.lineText);
    }
  }
  // Report in rule-table order so the same script always reads the same way.
  const order = new Map(SCANNER_RULES.map((r, i) => [r.id, i]));
  findings.sort((a, b) => (order.get(a.rule) - order.get(b.rule)) || (a.line - b.line));
  return findings;
}