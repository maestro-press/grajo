/**
 * The shared body of the two reports link-address owner CLIs (`reports-public-origin.mjs`,
 * `reports-dashboard-base.mjs`): `show`, `set <value>` and `clear` on one owner file in
 * `<CROW_HOME>/secrets` (servers/shared/reports-link-files.js). The file is written atomically, 0600 in a
 * 0700 directory, and only a value the gateway would accept is ever written. Never touches crow.db.
 */
import { closeSync, fsyncSync, lstatSync, mkdirSync, openSync, renameSync, unlinkSync, writeSync } from "node:fs";
import { join } from "node:path";
import { randomBytes } from "node:crypto";
import { resolveCrowHome } from "../../servers/shared/crow-home.js";

function ensureSecretsDir(home) {
  const dir = join(home, "secrets");
  try {
    mkdirSync(dir, { mode: 0o700 });
  } catch (err) {
    if (!err || err.code !== "EEXIST") throw err;
  }
  const st = lstatSync(dir);
  if (st.isSymbolicLink() || !st.isDirectory()) throw new Error("the secrets directory is not a real directory");
  if (typeof process.getuid === "function" && Number(st.uid) !== process.getuid()) throw new Error("the secrets directory is not owned by this user");
  if ((Number(st.mode) & 0o777) !== 0o700) throw new Error("the secrets directory is not mode 0700");
  return dir;
}

function writeAtomic(home, fileName, body) {
  const dir = ensureSecretsDir(home);
  const tmp = join(dir, `.${fileName}-${randomBytes(6).toString("hex")}.tmp`);
  const fd = openSync(tmp, "wx", 0o600);
  try {
    writeSync(fd, `${JSON.stringify(body, null, 2)}\n`);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  try {
    renameSync(tmp, join(dir, fileName));
  } catch (err) {
    try { unlinkSync(tmp); } catch { /* gone */ }
    throw err;
  }
  const dfd = openSync(dir, "r");
  try { fsyncSync(dfd); } finally { closeSync(dfd); }
}

/**
 * @param {{name: string, fileName: string, key: string, check: (v: string) => string|null,
 *   read: (opts: object) => {value: string|null, fault: string|null}, describe: string}} spec
 */
export function makeLinkFileCli(spec) {
  const usage = `Usage:
  node scripts/cli/${spec.name}.mjs show
  node scripts/cli/${spec.name}.mjs set <${spec.key}>   (${spec.describe})
  node scripts/cli/${spec.name}.mjs clear`;
  return async function main({ argv = process.argv.slice(2), stdout = process.stdout, stderr = process.stderr } = {}) {
    const out = (s) => stdout.write(s);
    const fail = (s, code = 1) => { stderr.write(`${s}\n`); return code; };
    if (argv.includes("--help") || argv.includes("-h")) { out(`${usage}\n`); return 0; }
    const home = resolveCrowHome();
    const [verb, arg, ...rest] = argv;
    if (verb === "show" && arg === undefined) {
      const state = spec.read({ crowHome: home, warn: () => {} });
      if (state.fault) return fail(`${spec.fileName} is UNUSABLE (${state.fault}); it is treated as not set; run set again`, 2);
      out(state.value ? `${state.value}\n` : "not set\n");
      return 0;
    }
    if (verb === "clear" && arg === undefined) {
      try {
        unlinkSync(join(home, "secrets", spec.fileName));
      } catch (err) {
        if (!err || err.code !== "ENOENT") return fail(`could not clear it (${(err && err.code) || "error"})`);
      }
      out("cleared\n");
      return 0;
    }
    if (verb === "set" && typeof arg === "string" && rest.length === 0) {
      const value = spec.check(arg.trim());
      if (!value) return fail(`not ${spec.describe}: nothing was written\n${usage}`);
      try {
        writeAtomic(home, spec.fileName, { [spec.key]: value });
      } catch (err) {
        return fail(`could not write it (${err && err.message ? err.message : "error"})`);
      }
      out(`${spec.key}: ${value}\n`);
      return 0;
    }
    return fail(usage);
  };
}
