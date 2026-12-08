/**
 * #73 part 2 lint: a TRIPWIRE for one shape only — a `throw new Error(...)` (or TypeError/RangeError) written
 * LEXICALLY inside an MCP tool handler, i.e. the last argument of `<x>.tool(...)` or `<x>.registerTool(...)`:
 * an inline function, or a wrapper call around one. That shape matters because a thrown error reaches the model
 * as the tool's text, so a refusal written as a bare throw teaches nothing. A throw whose message is built by
 * refusal() (servers/shared/refusal.js) passes; every other site must be listed in
 * tests/fixtures/tool-handler-throws-known.json.
 *
 * It is a tripwire, NOT a guarantee, and a green run says only that this one shape is absent. What it does NOT
 * catch, each of which can reach a model unchanged exactly as a bare throw would:
 *  - `throw Object.assign(new Error("…"), { code })` or any other non-`new XError(...)` expression: the
 *    argument is not a NewExpression, so the site is invisible;
 *  - `return Promise.reject(new Error(...))`, `return reject(...)`, or any error returned rather than thrown;
 *  - `throw err` / `throw someVariable` (a thrown variable, including a pre-built Error);
 *  - a handler passed BY NAME (`server.tool("x", desc, schema, handler)` where `handler` is an identifier):
 *    this lexical check cannot see into a function defined elsewhere, so it skips it;
 *  - any Error class other than Error, TypeError and RangeError (a custom refusal class, a node error);
 *  - code in `.cjs` files: only `.mjs` / `.js` are walked (and `node_modules`, `vendor`, `dist`, `build`,
 *    `public`, `static` and test dirs are skipped);
 *  - the helper check matches the callee NAME `refusal` only, as a bare identifier: anything spelled `refusal`
 *    passes (a local look-alike included), while `helper.refusal(...)`, `refusal.call(...)` and an aliased import
 *    (`import { refusal as r }`, then `r(...)`) are not recognised and are flagged.
 * So this test is a floor, not proof: a refusal written another way still needs a reader.
 */
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { parse } from "acorn";
import { ancestor } from "acorn-walk";

const ROOTS = ["servers", "bundles"];
const SKIP_DIRS = new Set(["node_modules", "vendor", "dist", "build", ".venv", "public", "static", "fixtures", "test", "tests"]);
const ERROR_CTORS = new Set(["Error", "TypeError", "RangeError"]);
const TOOL_METHODS = new Set(["tool", "registerTool"]);

function* sourceFiles(dir) {
  let names;
  try { names = readdirSync(dir); } catch { return; }
  for (const name of names) {
    if (SKIP_DIRS.has(name) || name.startsWith(".")) continue;
    const p = join(dir, name);
    let st;
    try { st = statSync(p); } catch { continue; }
    if (st.isDirectory()) yield* sourceFiles(p);
    else if (/\.(m?js)$/.test(name) && !/\.min\.js$/.test(name)) yield p;
  }
}

const literalOf = (n) => (n && n.type === "Literal" && typeof n.value === "string" ? n.value : null);

/** The message of a throw, as a stable key: a literal's text, or the source of the expression. */
function messageKey(src, arg) {
  if (!arg) return "(no message)";
  const lit = literalOf(arg);
  const raw = lit != null ? lit : src.slice(arg.start, arg.end);
  return raw.replace(/\s+/g, " ").trim().slice(0, 120);
}

const throughHelper = (arg) => arg && arg.type === "CallExpression" && arg.callee.type === "Identifier" && arg.callee.name === "refusal";

/** @returns {Array<{file:string, tool:string, message:string, line:number, helper:boolean}>} */
export function toolHandlerThrows(root) {
  const out = [];
  for (const top of ROOTS) {
    for (const file of sourceFiles(join(root, top))) {
      const src = readFileSync(file, "utf8");
      if (!/\.(tool|registerTool)\s*\(/.test(src) || !/throw\s+new\s+(Type|Range)?Error/.test(src)) continue;
      let ast;
      try {
        ast = parse(src, { ecmaVersion: "latest", sourceType: "module", allowHashBang: true, allowAwaitOutsideFunction: true, locations: true });
      } catch {
        continue; // not parseable as a module (a browser script, a template): not a tool server
      }
      const rel = relative(root, file);
      ancestor(ast, {
        ThrowStatement(node, _state, ancestors) {
          const arg = node.argument;
          if (!arg || arg.type !== "NewExpression" || arg.callee.type !== "Identifier" || !ERROR_CTORS.has(arg.callee.name)) return;
          // the nearest enclosing tool registration whose handler (last arg) contains this throw
          for (let i = ancestors.length - 2; i >= 0; i--) {
            const a = ancestors[i];
            if (a.type !== "CallExpression" || a.callee.type !== "MemberExpression") continue;
            const m = a.callee.property && (a.callee.property.name || a.callee.property.value);
            if (!TOOL_METHODS.has(m)) continue;
            // The handler is the last argument: an inline function, or a wrapper call around one
            // (`withGate(async () => ...)`). A bare identifier names a function defined elsewhere,
            // which this lexical check cannot see into.
            const handler = a.arguments[a.arguments.length - 1];
            if (!handler || handler.type === "Identifier") continue;
            if (!(node.start >= handler.start && node.end <= handler.end)) continue;
            out.push({
              file: rel,
              tool: literalOf(a.arguments[0]) ?? "(computed)",
              message: messageKey(src, arg.arguments[0]),
              line: node.loc.start.line,
              helper: throughHelper(arg.arguments[0]),
            });
            break;
          }
        },
      });
    }
  }
  return out;
}

/** The fixture key: stable against line moves. */
export const siteKey = (x) => `${x.file} | ${x.tool} | ${x.message}`;
