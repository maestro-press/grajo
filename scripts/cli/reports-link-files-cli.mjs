/**
 * The shared body of the two reports link-address owner CLIs (`reports-public-origin.mjs`,
 * `reports-dashboard-base.mjs`): `show`, `set <value>` and `clear` on one owner file in
 * `<CROW_HOME>/secrets`, plus an optional fourth verb the caller supplies (`check` for the public
 * origin).
 *
 * THE WRITE IS NOT HERE ANY MORE: `set` and `clear` call the ONE writer in
 * `servers/shared/reports-link-files.js` (`writeReportsLinkFile`, `clearReportsLinkFile`), the same
 * functions the owner settings block calls, so the safe-file rules (a real 0700 secrets directory this
 * user owns, a 0600 file, fsync + atomic rename) live in one place. The CLI's own words and exit codes
 * are unchanged: `show` prints the value or `not set`, `set` prints `<key>: <value>` or its refusal (the
 * usage block follows a malformed address; a replacing set without `--yes` is one line), `clear` prints
 * `cleared`. Never touches crow.db.
 *
 * REPLACING AN ADDRESS TAKES `--yes`, AND A REFUSAL PRINTS THE OLD ONE (rev 4.1). `set` on an address
 * that is already there is a different act from setting one where none was: it silently repoints every
 * link the next report mail carries, and the old value is the only thing that says where they pointed
 * before. So a replacing `set` without `--yes` prints one line naming the stored value and exits 1
 * without writing anything; a `set` where nothing is stored needs no flag; `--yes` replaces and prints
 * the new value as it always has. `clear` is unchanged.
 */
import { resolveCrowHome } from "../../servers/shared/crow-home.js";
import { clearReportsLinkFile, writeReportsLinkFile } from "../../servers/shared/reports-link-files.js";

/**
 * @param {{name: string, fileName: string, key: string, check: (v: string) => string|null,
 *   read: (opts: object) => {value: string|null, fault: string|null}, describe: string,
 *   extraVerbs?: {name: string, usage: string, run: (opts: object) => Promise<number>}}} spec
 *   `extraVerbs` is the caller's own extra verb (the public origin's `check`); it receives
 *   `{home, argv, stdout, stderr, out, fail}` so it prints through the same streams.
 */
export function makeLinkFileCli(spec) {
  const extra = spec.extraVerbs ? spec.extraVerbs.usage : "";
  const usage = `Usage:
  node scripts/cli/${spec.name}.mjs show
  node scripts/cli/${spec.name}.mjs set <${spec.key}> [--yes]   (${spec.describe}; --yes replaces an address that is already set)${extra}
  node scripts/cli/${spec.name}.mjs clear`;
  return async function main({ argv = process.argv.slice(2), stdout = process.stdout, stderr = process.stderr } = {}) {
    const out = (s) => stdout.write(s);
    const fail = (s, code = 1) => { stderr.write(`${s}\n`); return code; };
    if (argv.includes("--help") || argv.includes("-h")) { out(`${usage}\n`); return 0; }
    const home = resolveCrowHome();
    const [verb, arg, ...rest] = argv;
    if (spec.extraVerbs && verb === spec.extraVerbs.name) {
      return spec.extraVerbs.run({ home, argv: [arg, ...rest].filter((x) => x !== undefined), stdout, stderr, out, fail, usage });
    }
    if (verb === "show" && arg === undefined) {
      const state = spec.read({ crowHome: home, warn: () => {} });
      if (state.fault) return fail(`${spec.fileName} is UNUSABLE (${state.fault}); it is treated as not set; run set again`, 2);
      out(state.value ? `${state.value}\n` : "not set\n");
      return 0;
    }
    if (verb === "clear" && arg === undefined) {
      try {
        clearReportsLinkFile({ crowHome: home }, { fileName: spec.fileName });
      } catch (err) {
        return fail(`could not clear it (${(err && err.code) || "error"})`);
      }
      out("cleared\n");
      return 0;
    }
    if (verb === "set" && typeof arg === "string" && (rest.length === 0 || (rest.length === 1 && rest[0] === "--yes"))) {
      const yes = rest.length === 1;
      const value = spec.check(arg.trim());
      if (!value) return fail(`not ${spec.describe}: nothing was written\n${usage}`);
      // A value already stored is never replaced silently: the old address is printed with the refusal,
      // because it is the only record of where the owner's links pointed until now.
      const current = spec.read({ crowHome: home, warn: () => {} });
      const existing = current && !current.fault ? current.value : null;
      if (existing && existing !== value && !yes) {
        return fail(`${spec.key} is already ${existing}; pass --yes to replace it (nothing was written)`);
      }
      try {
        writeReportsLinkFile({ crowHome: home }, { fileName: spec.fileName, key: spec.key, value });
      } catch (err) {
        return fail(`could not write it (${err && err.message ? err.message : "error"})`);
      }
      out(`${spec.key}: ${value}\n`);
      return 0;
    }
    return fail(usage);
  };
}