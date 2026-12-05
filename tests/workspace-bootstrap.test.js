/**
 * ops/bootstrap.sh, add-user.sh, reset-password.sh against a FAKE `docker compose`:
 * the fake answers occ from marker files in FAKE_STATE, logs each call's argv to
 * calls.log and its stdin (secrets travel there) to stdin.log.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, chmodSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { formatEnvLines } from "../servers/gateway/bundle-env-codec.js";
import { randomInt } from "node:crypto";

const OPS = join(import.meta.dirname, "..", "bundles", "workspace", "ops");

const FAKE_DC = String.raw`#!/usr/bin/env bash
S="$FAKE_STATE"
printf '%s\n' "$*" >> "$S/calls.log"
{ printf '[%s] ' "$*"; cat; printf '\n'; } >> "$S/stdin.log"
for last; do :; done
case "$*" in
  *"occ status --output=json"*) if [ -f "$S/installed" ]; then echo '{"installed":true,"version":"34.0.4"}'; else echo '{"installed":false}'; fi ;;
  *"occ config:app:get "*" enabled"*) app=$(printf '%s' "$*" | sed -E 's/.*config:app:get ([a-z_]+) enabled.*/\1/'); if [ -f "$S/app-$app" ]; then echo yes; fi ;;
  *"occ app:install "*|*"occ app:enable "*) touch "$S/app-$last" ;;
  *"occ dav:list-calendars "*) echo "+------+"; if [ -f "$S/cal-Menu" ]; then echo "| Menu | Menu | principals/users/admin | admin |  ✓  |"; fi ;;
  *"occ dav:create-calendar "*) touch "$S/cal-$last" ;;
  *"occ user:info admin"*) [ -f "$S/no-admin-user" ] && exit 1 ;;
  *"occ user:info "*"--output=json"*)
    u=""; p=""; for a; do [ "$p" = "user:info" ] && u="$a"; p="$a"; done
    [ -f "$S/user-$u" ] || exit 1
    g=""; [ -f "$S/members" ] && g="$(awk -v u="$u" '$2==u && !seen[$1]++ { printf "%s\"%s\"", n++ ? "," : "", $1 }' "$S/members")"
    printf '{"id":"%s","groups":[%s]}\n' "$u" "$g" ;;
  *"occ user:info "*) [ -f "$S/user-$last" ] || exit 1 ;;
  *"user:add "*) touch "$S/user-$last" ;;
  *"occ user:auth-tokens:list "*) if [ -f "$S/tokens" ]; then echo '[{"id":7,"name":"crow-workspace-tools"},{"id":8,"name":"phone"},{"id":9,"name":"crow-workspace-tools-attach"}]'; else echo '[]'; fi ;;
  *"occ group:add "*) printf '%s\n' "$last" >> "$S/groups.log" ;;
  *"occ group:adduser "*)
    g=""; u=""; for a; do g="$u"; u="$a"; done
    printf 'adduser %s %s\n' "$g" "$u" >> "$S/group-members.log"
    [ -f "$S/members" ] || : > "$S/members"
    grep -qxF "$g $u" "$S/members" || printf '%s %s\n' "$g" "$u" >> "$S/members" ;;
  *"occ group:removeuser "*)
    g=""; u=""; for a; do g="$u"; u="$a"; done
    printf 'removeuser %s %s\n' "$g" "$u" >> "$S/group-members.log"
    if [ -f "$S/members" ] && grep -qxF "$g $u" "$S/members"; then
      grep -vxF "$g $u" "$S/members" > "$S/members.tmp" || true; mv "$S/members.tmp" "$S/members"
    else
      echo "Error: $u is not a member of $g" >&2; exit 1
    fi ;;
  *"occ config:app:get core shareapi_allow_links_exclude_groups"*) [ -f "$S/links-exclude" ] && cat "$S/links-exclude" ;;
  *"occ config:app:set core shareapi_allow_links_exclude_groups --value="*) printf '%s\n' "$(printf '%s' "$last" | sed 's/^--value=//')" > "$S/links-exclude" ;;
  *"user:auth-tokens:add "*) n=$(( $(cat "$S/tokens" 2>/dev/null || echo 0) + 1 )); echo "$n" > "$S/tokens"; printf 'app password:\n%s%s\n' "$(printf 'A%.0s' $(seq 1 71))" "$n" ;;
  *"occ user:list "*) if [ -f "$S/userlist" ]; then cat "$S/userlist"; elif [ -f "$S/userlist-fail" ]; then exit 1; elif [ -f "$S/userlist-json-exit1" ]; then echo '{"admin":"Casey","alex":"Alex"}'; exit 1; else echo '{"admin":"admin","crow-bot":"Crow bot"}'; fi ;;
  *"occ config:system:get instanceid"*) if [ -f "$S/instanceid" ]; then cat "$S/instanceid"; else echo ocabc123xyz; fi ;;
  *"occ background:cron"*) [ -f "$S/fail-cron" ] && exit 3 ;;
  *"onlyoffice:documentserver --check"*) echo "Document server is successfully connected" ;;
  *"user:resetpassword --password-from-env admin"*) [ -f "$S/reject-admin" ] && { echo "Password is among the 1,000,000 most common ones" >&2; exit 1; } ;;
  *) : ;;
esac
exit 0
`;
const FAKE_TS = String.raw`#!/usr/bin/env bash
printf '%s\n' "ts $*" >> "$FAKE_STATE/calls.log"
[ -f "$FAKE_STATE/no-tailnet" ] && exit 1
echo '{"Self":{"DNSName":"box.tailnet-example.ts.net."}}'
`;
const FAKE_DOCKER = String.raw`#!/usr/bin/env bash
printf '%s\n' "docker $*" >> "$FAKE_STATE/calls.log"
echo 10.89.70.1
`;
const TOKEN1 = "A".repeat(71) + "1";
const TOKEN2 = "A".repeat(71) + "2";
const TOKEN3 = "A".repeat(71) + "3";
const TOKEN4 = "A".repeat(71) + "4";
const SECRETS = {
  WORKSPACE_ADMIN_PASSWORD: "Admin-Secret-Value-123",
  WORKSPACE_FIRSTRUN_ADMIN_PASSWORD: "firstrun-SECRET-eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee",
  WORKSPACE_DB_ROOT_PASSWORD: "dbroot-SECRET-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
  WORKSPACE_DB_PASSWORD: "db-SECRET-bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
  WORKSPACE_REDIS_PASSWORD: "redis-SECRET-ccccccccccccccccccccccccccccccccccc",
  WORKSPACE_ONLYOFFICE_JWT_SECRET: "jwt-SECRET-ddddddddddddddddddddddddddddddddddddd",
};
const GENERATED = ["WORKSPACE_FIRSTRUN_ADMIN_PASSWORD", "WORKSPACE_DB_ROOT_PASSWORD", "WORKSPACE_DB_PASSWORD", "WORKSPACE_REDIS_PASSWORD", "WORKSPACE_ONLYOFFICE_JWT_SECRET"];

function setup({ env = {}, state = ["installed"] } = {}) {
  const root = mkdtempSync(join(tmpdir(), "ws-boot-"));
  const ctx = { root, bundle: join(root, "bundle"), st: join(root, "state"), bin: join(root, "bin"), home: join(root, "crowhome") };
  for (const d of [ctx.bundle, ctx.st, ctx.bin, ctx.home]) mkdirSync(d);
  for (const [n, body] of [["dc", FAKE_DC], ["ts", FAKE_TS], ["docker", FAKE_DOCKER]]) { writeFileSync(join(ctx.bin, n), body); chmodSync(join(ctx.bin, n), 0o755); }
  for (const s of state) writeFileSync(join(ctx.st, s), "");
  const vars = { WORKSPACE_ADMIN_USER: "admin", ...SECRETS, WORKSPACE_PUBLIC_HOST: "", WORKSPACE_NC_SERVE_PORT: "8456", WORKSPACE_OO_SERVE_PORT: "8457", ...env };
  writeFileSync(join(ctx.bundle, ".env"), Object.entries(vars).map(([k, v]) => `${k}=${v}`).join("\n") + "\n", { mode: 0o600 });
  return ctx;
}
function run(script, ctx, args = [], { input, env: extra = {} } = {}) {
  const r = spawnSync("bash", [join(OPS, script), ...args], {
    encoding: "utf8", input,
    env: {
      PATH: process.env.PATH, HOME: ctx.root, CROW_HOME: ctx.home, CROW_BUNDLE_DIR: ctx.bundle, FAKE_STATE: ctx.st,
      WORKSPACE_DC: join(ctx.bin, "dc"), WORKSPACE_TS: join(ctx.bin, "ts"), WORKSPACE_DOCKER: join(ctx.bin, "docker"),
      WORKSPACE_WAIT_S: "2", WORKSPACE_SLEEP_S: "1", ...extra,
    },
  });
  return { ...r, out: `${r.stdout}\n${r.stderr}` };
}
const read = (ctx, f) => (existsSync(join(ctx.st, f)) ? readFileSync(join(ctx.st, f), "utf8") : "");
const parseEnv = (p) => Object.fromEntries(readFileSync(p, "utf8").split("\n").filter((l) => /^[A-Z_]+=/.test(l)).map((l) => [l.slice(0, l.indexOf("=")), l.slice(l.indexOf("=") + 1)]));
const envOf = (ctx) => parseEnv(join(ctx.bundle, ".env"));
const retained = (ctx) => join(ctx.home, "secrets", "bundle-env", "workspace.env");

test("fresh run configures everything once", () => {
  const ctx = setup();
  const r = run("bootstrap.sh", ctx);
  assert.equal(r.status, 0, r.out);
  const c = read(ctx, "calls.log");
  for (const app of ["calendar", "contacts", "forms", "onlyoffice"]) assert.match(c, new RegExp(`occ app:install ${app}`));
  assert.match(c, /occ background:cron/);
  assert.match(c, /docker network inspect crow-workspace_default/);
  assert.match(c, /occ config:system:set trusted_domains 1 --value=nextcloud/);
  assert.match(c, /occ config:system:set trusted_domains 2 --value=box\.tailnet-example\.ts\.net/);
  assert.match(c, /occ config:system:set trusted_proxies 0 --value=10\.89\.70\.1/);
  assert.match(c, /occ config:system:set overwritehost --value=box\.tailnet-example\.ts\.net:8456/);
  assert.match(c, /occ config:system:set overwritecondaddr --value=\^10\\\.89\\\.70\\\.1\$/);
  assert.match(c, /occ config:app:set onlyoffice DocumentServerUrl --value=https:\/\/box\.tailnet-example\.ts\.net:8457\//);
  assert.match(c, /occ config:app:set onlyoffice DocumentServerInternalUrl --value=http:\/\/onlyoffice\//);
  assert.match(c, /occ config:app:set onlyoffice StorageUrl --value=http:\/\/nextcloud\//);
  assert.match(c, /php occ config:import "\$d\/c\.json"/);
  assert.doesNotMatch(c, /config:import \/dev\/stdin/);
  assert.match(c, /occ dav:create-calendar admin Menu/);
  assert.match(c, /occ group:add household/);
  assert.match(c, /occ group:adduser household admin/);
  assert.match(c, /occ config:app:set core shareapi_allow_links_exclude_groups --value=\["crow-bots"\]/);
  assert.match(c, /occ config:app:set core shareapi_restrict_user_enumeration_to_group --value=yes/);
  assert.match(c, /user:add --password-from-env --display-name=Crow bot --group crow-bots crow-bot/);
  assert.doesNotMatch(c, /--group admin/);
  assert.equal(envOf(ctx).WORKSPACE_BOT_APP_PASSWORD, TOKEN1);
  assert.equal(envOf(ctx).WORKSPACE_PUBLIC_HOST, "box.tailnet-example.ts.net");
  assert.equal(statSync(join(ctx.bundle, ".env")).mode & 0o777, 0o600);
  assert.equal(envOf(ctx).WORKSPACE_BOOTSTRAP_DONE, "1", "completion marker written on success");
});

test("the no-public-links exclusion keeps every existing group (attach.sh's <user>-group survives a bootstrap run)", () => {
  // attach.sh adds the attached instance's own group to this list so its bot cannot make public
  // links either. bootstrap.sh used to SET the value outright, which dropped that group on the
  // next run — the attached bot could then make public links again. It now reads, merges and
  // writes back, so crow-bots is always present and nothing else is ever lost.
  const kept = setup();
  writeFileSync(join(kept.st, "links-exclude"), '["crow-bots","r4-bot-group"]\n');
  const r = run("bootstrap.sh", kept);
  assert.equal(r.status, 0, r.out);
  assert.match(read(kept, "calls.log"), /occ config:app:get core shareapi_allow_links_exclude_groups/, "the current value is read first");
  assert.deepEqual(JSON.parse(read(kept, "links-exclude").trim()), ["crow-bots", "r4-bot-group"], "an attached bot's group survives");
  assert.match(r.out, /no public links: excluded groups \["crow-bots","r4-bot-group"\]/, r.out);

  // crow-bots is ensured even when the stored list lost it.
  const missing = setup();
  writeFileSync(join(missing.st, "links-exclude"), '["household"]\n');
  assert.equal(run("bootstrap.sh", missing).status, 0);
  assert.deepEqual(JSON.parse(read(missing, "links-exclude").trim()), ["household", "crow-bots"]);

  // An unparsable value falls back to crow-bots alone (never a crash, never an empty list).
  const junk = setup();
  writeFileSync(join(junk.st, "links-exclude"), 'not json\n');
  assert.equal(run("bootstrap.sh", junk).status, 0);
  assert.deepEqual(JSON.parse(read(junk, "links-exclude").trim()), ["crow-bots"]);
});

test("completion marker is absent when a later step dies", () => {
  const ctx2 = setup({ state: ["installed"] });
  // docker network inspect yields nothing → step 3 dies after the host was written
  writeFileSync(join(ctx2.bin, "docker"), "#!/usr/bin/env bash\nexit 1\n");
  const bad = run("bootstrap.sh", ctx2);
  assert.notEqual(bad.status, 0);
  assert.match(bad.out, /cannot read the gateway address/);
  assert.equal(envOf(ctx2).WORKSPACE_PUBLIC_HOST, "box.tailnet-example.ts.net", "host already written");
  assert.equal(envOf(ctx2).WORKSPACE_BOOTSTRAP_DONE, undefined);
});

test("a generated key missing from .env aborts before the retained copy is touched", () => {
  const ctx = setup({ env: { WORKSPACE_DB_PASSWORD: "" } });
  mkdirSync(join(ctx.home, "secrets", "bundle-env"), { recursive: true });
  const body = "WORKSPACE_DB_PASSWORD=only-good-copy\n";
  writeFileSync(retained(ctx), body, { mode: 0o600 });
  const r = run("bootstrap.sh", ctx);
  assert.notEqual(r.status, 0);
  assert.match(r.out, /WORKSPACE_DB_PASSWORD is empty or missing/);
  assert.ok(r.out.includes(retained(ctx)));
  assert.equal(readFileSync(retained(ctx), "utf8"), body);
});

test("admin reset: a missing admin login is named as such, not blamed on the password policy", () => {
  const ctx = setup({ state: ["installed", "no-admin-user"], env: { WORKSPACE_ADMIN_USER: "admin" } });
  const r = run("bootstrap.sh", ctx);
  assert.notEqual(r.status, 0);
  assert.match(r.out, /admin login 'admin'.*does not exist/);
  assert.doesNotMatch(r.out, /password policy/);
  assert.ok(!r.out.includes(SECRETS.WORKSPACE_ADMIN_PASSWORD));
  assert.doesNotMatch(read(ctx, "stdin.log"), /resetpassword --password-from-env admin\] Admin/);
});

test("REVIEW FOCUS 5b — secrets travel on stdin, never argv or output; admin password scrubbed", () => {
  const ctx = setup();
  const r = run("bootstrap.sh", ctx);
  assert.equal(r.status, 0, r.out);
  const argv = read(ctx, "calls.log"); const stdin = read(ctx, "stdin.log");
  for (const v of [...Object.values(SECRETS), TOKEN1]) {
    assert.ok(!r.out.includes(v), `printed: ${v.slice(0, 8)}…`);
    assert.ok(!argv.includes(v), `in argv: ${v.slice(0, 8)}…`);
  }
  assert.ok(stdin.includes(SECRETS.WORKSPACE_ONLYOFFICE_JWT_SECRET), "JWT reached occ config:import via stdin");
  assert.match(stdin, /user:resetpassword --password-from-env admin\] Admin-Secret-Value-123/, "admin password applied via stdin");
  assert.equal(envOf(ctx).WORKSPACE_ADMIN_PASSWORD, undefined, "scrubbed from .env after use");
  assert.ok(!readFileSync(retained(ctx), "utf8").includes("Admin-Secret-Value-123"), "never in the kept-secrets copy");
});

test("REVIEW FOCUS 1 (restore) — bootstrap re-syncs the retained copy from .env (600, other keys kept)", () => {
  const ctx = setup();
  mkdirSync(join(ctx.home, "secrets", "bundle-env"), { recursive: true });
  writeFileSync(retained(ctx), "# header\nWORKSPACE_DB_PASSWORD=stale-from-a-fresh-install\nOTHER_KEY=keep-me\n", { mode: 0o644 });
  assert.equal(run("bootstrap.sh", ctx).status, 0);
  const kept = parseEnv(retained(ctx));
  for (const k of GENERATED) assert.equal(kept[k], SECRETS[k], k);
  assert.equal(kept.OTHER_KEY, "keep-me");
  assert.equal(statSync(retained(ctx)).mode & 0o777, 0o600);
  assert.equal(statSync(join(ctx.home, "secrets", "bundle-env")).mode & 0o777, 0o700);
});

test("REVIEW FOCUS 3 — second run changes nothing; lost token re-minted once, stale tokens revoked", () => {
  const ctx = setup();
  assert.equal(run("bootstrap.sh", ctx).status, 0);
  writeFileSync(join(ctx.st, "calls.log"), "");
  assert.equal(run("bootstrap.sh", ctx).status, 0);
  assert.doesNotMatch(read(ctx, "calls.log"), /app:install|app:enable|dav:create-calendar|user:add |user:resetpassword|auth-tokens:add|auth-tokens:delete/);
  assert.equal(envOf(ctx).WORKSPACE_BOT_APP_PASSWORD, TOKEN1);

  const kept = readFileSync(join(ctx.bundle, ".env"), "utf8").split("\n").filter((l) => !l.startsWith("WORKSPACE_BOT_APP_PASSWORD=")).join("\n");
  writeFileSync(join(ctx.bundle, ".env"), kept, { mode: 0o600 });
  writeFileSync(join(ctx.st, "calls.log"), "");
  assert.equal(run("bootstrap.sh", ctx).status, 0);
  const c = read(ctx, "calls.log");
  assert.doesNotMatch(c, /user:add /);
  assert.equal((c.match(/user:resetpassword --password-from-env crow-bot/g) || []).length, 1);
  assert.match(c, /occ user:auth-tokens:delete crow-bot 7/);
  assert.doesNotMatch(c, /auth-tokens:delete crow-bot 8/, "tokens with other names are left alone");
  assert.equal((c.match(/auth-tokens:add/g) || []).length, 1);
  assert.equal(envOf(ctx).WORKSPACE_BOT_APP_PASSWORD, TOKEN2);
});

test("Nextcloud rejecting the typed admin password → clear, recoverable failure; the password is NOT scrubbed", () => {
  const ctx = setup({ state: ["installed", "reject-admin"] });
  const r = run("bootstrap.sh", ctx);
  assert.notEqual(r.status, 0);
  assert.match(r.out, /Nextcloud rejected the admin password/);
  assert.match(r.out, /occ said: Password is among the 1,000,000 most common ones/, "occ's last stderr line is surfaced");
  assert.match(r.out, /ops\/reset-password\.sh admin/);
  assert.match(r.out, /delete the WORKSPACE_ADMIN_PASSWORD line/);
  assert.ok(!r.out.includes(SECRETS.WORKSPACE_ADMIN_PASSWORD));
  assert.equal(envOf(ctx).WORKSPACE_ADMIN_PASSWORD, SECRETS.WORKSPACE_ADMIN_PASSWORD, "kept until it is applied or the operator removes it");
  assert.doesNotMatch(read(ctx, "calls.log"), /^ts /m, "the admin step runs before tailnet detection");
});

test("Nextcloud never finishing its install fails within the bounded wait", () => {
  const r = run("bootstrap.sh", setup({ state: [] }));
  assert.notEqual(r.status, 0);
  assert.match(r.out, /Nextcloud not ready after 2s/);
});

test("no tailnet name → refusal pointing at editing the .env (Configure has no field for it)", () => {
  const r = run("bootstrap.sh", setup({ state: ["installed", "no-tailnet"] }));
  assert.notEqual(r.status, 0);
  assert.match(r.out, /WORKSPACE_PUBLIC_HOST=<name> to .*\.env/);
  assert.doesNotMatch(r.out, /Configure/);
});

test("configured host used as-is (tailscale never asked); an unsafe host is refused", () => {
  const ctx = setup({ env: { WORKSPACE_PUBLIC_HOST: "office.example.lan" } });
  assert.equal(run("bootstrap.sh", ctx).status, 0);
  assert.doesNotMatch(read(ctx, "calls.log"), /^ts /m);
  assert.match(read(ctx, "calls.log"), /overwritehost --value=office\.example\.lan:8456/);
  const bad = run("bootstrap.sh", setup({ env: { WORKSPACE_PUBLIC_HOST: "x;rm" } }));
  assert.notEqual(bad.status, 0);
  assert.match(bad.out, /not a valid hostname/);
});

test("a scratch project name drives the network name (smoke/restore projects)", () => {
  const ctx = setup();
  assert.equal(run("bootstrap.sh", ctx, [], { env: { WORKSPACE_COMPOSE_PROJECT: "crow-ws-smoke" } }).status, 0);
  assert.match(read(ctx, "calls.log"), /docker network inspect crow-ws-smoke_default/);
});

test("add-user.sh: group household, one-time password printed once and sent via stdin; idempotent; bad logins refused", () => {
  const ctx = setup();
  const r1 = run("add-user.sh", ctx, ["alex", "Alex"]);
  assert.equal(r1.status, 0, r1.out);
  const pw = /One-time password for alex: ([A-Za-z0-9]{20})\n/.exec(r1.stdout)[1];
  assert.match(read(ctx, "calls.log"), /user:add --password-from-env --display-name=Alex --group household alex/);
  assert.ok(!read(ctx, "calls.log").includes(pw));
  assert.ok(read(ctx, "stdin.log").includes(pw));
  const r2 = run("add-user.sh", ctx, ["alex", "Alex"]);
  assert.match(r2.stdout, /already exists/);
  assert.doesNotMatch(r2.stdout, /One-time password/);
  assert.notEqual(run("add-user.sh", ctx, ["Bad Login", "X"]).status, 0);
  assert.notEqual(run("add-user.sh", ctx, ["crow-bot", "X"]).status, 0);
});

test("reset-password.sh: new password via stdin (pattern-gated), never argv", () => {
  const ctx = setup();
  const r = run("reset-password.sh", ctx, ["admin"], { input: "New-Correct-Horse-7\n" });
  assert.equal(r.status, 0, r.out);
  assert.match(read(ctx, "stdin.log"), /user:resetpassword --password-from-env admin\] New-Correct-Horse-7/);
  assert.ok(!read(ctx, "calls.log").includes("New-Correct-Horse-7"));
  assert.notEqual(run("reset-password.sh", ctx, ["admin"], { input: "has $ bad\n" }).status, 0);
});

test("bootstrap.sh GENERATED_KEYS equals exactly the manifest's generate:secret keys (no drift)", () => {
  const manifest = JSON.parse(readFileSync(join(OPS, "..", "manifest.json"), "utf8"));
  const want = manifest.env_vars.filter((v) => v.generate === "secret").map((v) => v.name).sort();
  const m = /^GENERATED_KEYS="([^"]*)"/m.exec(readFileSync(join(OPS, "bootstrap.sh"), "utf8"));
  assert.ok(m, "GENERATED_KEYS assignment found in bootstrap.sh");
  assert.deepEqual(m[1].split(/\s+/).filter(Boolean).sort(), want);
  assert.deepEqual(GENERATED.slice().sort(), want);
});

test("a failing occ step prints a [workspace] ERROR line naming the step and rc (never silent)", () => {
  const ctx = setup({ state: ["installed", "fail-cron"] });
  const r = run("bootstrap.sh", ctx);
  assert.notEqual(r.status, 0);
  assert.match(r.out, /\[workspace\] ERROR: enabling apps failed \(rc 3\)/);
  assert.equal(envOf(ctx).WORKSPACE_BOOTSTRAP_DONE, undefined);
});

test("reset-password.sh names its step when occ fails", () => {
  const ctx = setup({ state: ["installed", "reject-admin"] });
  const r = run("reset-password.sh", ctx, ["admin"], { input: "New-Correct-Horse-7\n" });
  assert.notEqual(r.status, 0);
  assert.match(r.out, /\[workspace\] ERROR: resetting the password failed \(rc 1\)/);
});

test("config:import gets the JWT only on stdin, as a JSON file made inside the container", () => {
  const ctx = setup();
  assert.equal(run("bootstrap.sh", ctx).status, 0);
  const stdin = read(ctx, "stdin.log");
  assert.match(stdin, /config:import "\$d\/c\.json".*\] \{"apps": \{"onlyoffice": \{"jwt_secret": "jwt-SECRET-d+"\}\}\}/s);
  assert.ok(!read(ctx, "calls.log").includes(SECRETS.WORKSPACE_ONLYOFFICE_JWT_SECRET));
});

test("restore-scratch.sh refuses a glob that matched several archives", () => {
  const ctx = setup();
  const r = run("restore-scratch.sh", ctx, ["a.tar", "b.tar", "pass"]);
  assert.notEqual(r.status, 0);
  assert.match(r.out, /ONE archive/);
  const r2 = run("restore-scratch.sh", ctx, ["a.tar", "b.tar"], { env: { WORKSPACE_SCRATCH_DIR: join(ctx.root, "scr") } });
  assert.notEqual(r2.status, 0);
  assert.match(r2.out, /looks like an archive/);
});

const WIDE_PW = "p a$s'w\"d #1 \\ é😀 ok";

test("REVIEW FOCUS 1 (ops) — bootstrap pipes the exact wide-charset admin password", () => {
  const ctx = setup();
  const vars = { WORKSPACE_ADMIN_USER: "admin", ...SECRETS, WORKSPACE_ADMIN_PASSWORD: WIDE_PW, WORKSPACE_PUBLIC_HOST: "", WORKSPACE_NC_SERVE_PORT: "8456", WORKSPACE_OO_SERVE_PORT: "8457" };
  writeFileSync(join(ctx.bundle, ".env"), formatEnvLines(vars), { mode: 0o600 });
  const r = run("bootstrap.sh", ctx);
  assert.equal(r.status, 0, r.out);
  assert.ok(read(ctx, "stdin.log").includes(`user:resetpassword --password-from-env admin] ${vars.WORKSPACE_ADMIN_PASSWORD}\n`), "byte-exact on stdin");
  assert.ok(!read(ctx, "calls.log").includes("p a$s"), "never argv");
  assert.ok(!r.out.includes("p a$s"), "never printed");
});

test("reset-password.sh accepts any printable 12-128 chars, refuses control characters", () => {
  const ctx = setup();
  const ok = run("reset-password.sh", ctx, ["admin"], { input: "it's a $ \"wide\" pass #1\n" });
  assert.equal(ok.status, 0, ok.out);
  assert.match(read(ctx, "stdin.log"), /user:resetpassword --password-from-env admin\] it's a \$ "wide" pass #1/);
  assert.notEqual(run("reset-password.sh", ctx, ["admin"], { input: "tab\there-123456\n" }).status, 0);
  assert.notEqual(run("reset-password.sh", ctx, ["admin"], { input: "short\n" }).status, 0);
});

test("envfile.py decodes exactly what the gateway codec writes", () => {
  const dir = mkdtempSync(join(tmpdir(), "ws-envfile-"));
  const pool = []; for (let c = 0x20; c < 0x7f; c++) pool.push(String.fromCharCode(c)); pool.push("é", "😀");
  const vals = {};
  for (let i = 0; i < 40; i++) {
    let s = ""; const n = randomInt(1, 24); for (let j = 0; j < n; j++) s += pool[randomInt(pool.length)];
    if (s.includes("`") && (s.includes("'") || s.endsWith("\\"))) s = s.replace(/`/g, "");
    vals[`K${i}`] = s;
  }
  writeFileSync(join(dir, ".env"), "# comment\nexport KX=plain\n" + formatEnvLines(vals));
  for (const [k, v] of Object.entries({ ...vals, KX: "plain" })) {
    const r = spawnSync("python3", [join(OPS, "envfile.py"), "get", join(dir, ".env"), k], { encoding: "utf8" });
    assert.equal(r.status, 0, r.stderr);
    assert.equal(r.stdout, v, `${k} ${JSON.stringify(v)}`);
  }
  assert.equal(spawnSync("python3", [join(OPS, "envfile.py"), "get", join(dir, ".env"), "MISSING"], { encoding: "utf8" }).stdout, "");
});

test("F5 — every ops script that reads the .env through envfile.py guards python3 with an honest error", () => {
  for (const f of ["lib.sh", "restore-scratch.sh"]) {
    const src = readFileSync(join(OPS, f), "utf8");
    assert.match(src, /command -v python3 >\/dev\/null 2>&1 \|\| die "python3 is required/, f);
    assert.ok(src.indexOf("command -v python3") < src.indexOf("envfile.py\" get") , f + ": guard comes before the first use");
  }
});

test("Crow live plugin (K5): one editor cache flush per plugin version, through the script's own dc; a failed flush is retried", () => {
  const ctx = setup();
  mkdirSync(join(ctx.bundle, "onlyoffice-plugin"));
  writeFileSync(join(ctx.bundle, "onlyoffice-plugin", "config.json"), JSON.stringify({ version: "0.2.0" }));
  writeFileSync(join(ctx.bin, "dc-fail"), "#!/usr/bin/env bash\ncase \"$*\" in *flush-cache*) printf '%s\\n' \"$*\" >> \"$FAKE_STATE/calls.log\"; exit 1;; esac\nexec \"$(dirname \"$0\")/dc\" \"$@\"\n");
  chmodSync(join(ctx.bin, "dc-fail"), 0o755);
  const r0 = run("bootstrap.sh", ctx, [], { env: { WORKSPACE_DC: join(ctx.bin, "dc-fail") } });
  assert.equal(r0.status, 0, r0.out); assert.match(r0.out, /could not flush the editor cache yet/);
  assert.equal(envOf(ctx).WORKSPACE_LIVE_PLUGIN_FLUSHED, undefined);
  const r1 = run("bootstrap.sh", ctx);
  assert.equal(r1.status, 0, r1.out); assert.match(r1.out, /live plugin 0\.2\.0: editor cache flushed/);
  assert.equal(envOf(ctx).WORKSPACE_LIVE_PLUGIN_FLUSHED, "0.2.0");
  assert.equal(read(ctx, "calls.log").split("\n").filter((l) => /exec -T onlyoffice documentserver-flush-cache\.sh/.test(l)).length, 2, "one failed + one successful attempt");
  assert.doesNotMatch(read(ctx, "calls.log"), /docker exec/, "no hard-coded container name");
  const r2 = run("bootstrap.sh", ctx);
  assert.match(r2.out, /live plugin 0\.2\.0: up to date/);
  assert.equal(read(ctx, "calls.log").split("\n").filter((l) => /flush-cache/.test(l)).length, 2, "no flush when the version is unchanged");
  writeFileSync(join(ctx.bundle, "onlyoffice-plugin", "config.json"), JSON.stringify({ version: "0.3.0" }));
  assert.match(run("bootstrap.sh", ctx).out, /live plugin 0\.3\.0: editor cache flushed/);
});

test("bootstrap enables the Save button and locks display names", () => {
  const ctx = setup();
  assert.equal(run("bootstrap.sh", ctx).status, 0);
  const c = read(ctx, "calls.log");
  assert.match(c, /customizationForcesave --value=true/);
  assert.match(c, /allow_user_to_change_display_name --value=false --type=boolean/);
});

test("duplicate display name (NFC/trim/case) sets WORKSPACE_COMMENT_LOOP_BLOCKED; none clears it; an unreadable list leaves it", () => {
  const blockedOf = (list, env = {}, state = []) => {
    const ctx = setup({ env });
    if (list) writeFileSync(join(ctx.st, "userlist"), list);
    for (const f of state) writeFileSync(join(ctx.st, f), "");
    const r = run("bootstrap.sh", ctx);
    assert.equal(r.status, 0, r.out);
    return envOf(ctx).WORKSPACE_COMMENT_LOOP_BLOCKED;
  };
  assert.equal(blockedOf('{"admin":"Admin ","alex":"admin","crow-bot":"Crow bot"}'), "duplicate_display_name");
  assert.equal(blockedOf('{"admin":"Jose\u0301","maria":"Jos\u00e9"}'), "duplicate_display_name");
  assert.equal(blockedOf('{"admin":"Casey","alex":"Alex","crow-bot":"Crow bot"}', { WORKSPACE_COMMENT_LOOP_BLOCKED: "duplicate_display_name" }), "");
  assert.equal(blockedOf('{"admin":"Casey","alex":"Alex"}'), "");
  // the check cannot run: an existing block stays, none is invented
  assert.equal(blockedOf(null, { WORKSPACE_COMMENT_LOOP_BLOCKED: "duplicate_display_name" }, ["userlist-fail"]), "duplicate_display_name");
  assert.equal(blockedOf(null, {}, ["userlist-fail"]), undefined);
  // valid JSON but occ exited non-zero (pipefail): still "could not tell", so the block is NOT cleared
  assert.equal(blockedOf(null, { WORKSPACE_COMMENT_LOOP_BLOCKED: "duplicate_display_name" }, ["userlist-json-exit1"]), "duplicate_display_name");
  // owner list from WORKSPACE_OWNER_UIDS
  assert.equal(blockedOf('{"admin":"Casey","owner2":"Dana","dana2":"dana"}', { WORKSPACE_OWNER_UIDS: "admin,owner2" }), "duplicate_display_name");
});

test("bootstrap records the Nextcloud instance id, only when it is alphanumeric 1-64", () => {
  const ok = setup();
  assert.equal(run("bootstrap.sh", ok).status, 0);
  assert.match(read(ok, "calls.log"), /occ config:system:get instanceid/);
  assert.equal(envOf(ok).WORKSPACE_NC_INSTANCE_ID, "ocabc123xyz");
  const bad = setup();
  writeFileSync(join(bad.st, "instanceid"), "not valid; rm -rf\n");
  assert.equal(run("bootstrap.sh", bad).status, 0);
  assert.equal(envOf(bad).WORKSPACE_NC_INSTANCE_ID, undefined);
});

test("add-user refuses an owner-clashing display name (and one it cannot check)", () => {
  const ctx = setup();
  writeFileSync(join(ctx.st, "userlist"), '{"admin":"Jose\u0301","crow-bot":"Crow bot"}');
  const r = run("add-user.sh", ctx, ["maria", " JOS\u00c9 "]);
  assert.notEqual(r.status, 0);
  assert.match(r.out, /matches the owner's/);
  assert.doesNotMatch(read(ctx, "calls.log"), /user:add/);
  const ok = run("add-user.sh", ctx, ["maria", "Maria"]);
  assert.equal(ok.status, 0, ok.out);
  const ctx2 = setup();
  writeFileSync(join(ctx2.st, "userlist-fail"), "");
  const r2 = run("add-user.sh", ctx2, ["maria", "Maria"]);
  assert.notEqual(r2.status, 0);
  assert.match(r2.out, /could not check/);
});

// ---- ops/attach.sh: a SECOND Crow instance attaches to the first instance's Workspace --------------------------

/** Two instance homes: `first` (running Workspace) and `home` (the attaching CROW_HOME the runner exports). */
function attachSetup({ first = {}, att = null } = {}) {
  const root = mkdtempSync(join(tmpdir(), "ws-attach-op-"));
  const ctx = { root, first: join(root, "first"), st: join(root, "state"), bin: join(root, "bin"), home: join(root, "attaching") };
  for (const d of [join(ctx.first, "bundles", "workspace"), ctx.st, ctx.bin, ctx.home]) mkdirSync(d, { recursive: true });
  for (const [n, body] of [["dc", FAKE_DC], ["ts", FAKE_TS], ["docker", FAKE_DOCKER]]) { writeFileSync(join(ctx.bin, n), body); chmodSync(join(ctx.bin, n), 0o755); }
  writeFileSync(join(ctx.st, "installed"), "");
  writeFileSync(join(ctx.st, "tokens"), "2");
  const vars = {
    WORKSPACE_BOOTSTRAP_DONE: "1", WORKSPACE_ADMIN_USER: "admin", WORKSPACE_PUBLIC_HOST: "box.tailnet-example.ts.net",
    WORKSPACE_NC_SERVE_PORT: "8456", WORKSPACE_OO_SERVE_PORT: "8457", WORKSPACE_NC_INSTANCE_ID: "ocabc123xyz",
    WORKSPACE_BOT_APP_PASSWORD: TOKEN1, WORKSPACE_KNOWN_BOT_USERS: "", ...SECRETS, ...first,
  };
  writeFileSync(join(ctx.first, "bundles", "workspace", ".env"), Object.entries(vars).map(([k, v]) => `${k}=${v}`).join("\n") + "\n", { mode: 0o600 });
  if (att !== null) {
    mkdirSync(join(ctx.home, "bundles", "workspace"), { recursive: true });
    writeFileSync(attEnvPath(ctx), att, { mode: 0o600 });
  }
  return ctx;
}
const attEnvPath = (ctx) => join(ctx.home, "bundles", "workspace", ".env");
const firstEnvPath = (ctx) => join(ctx.first, "bundles", "workspace", ".env");
const attEnvOf = (ctx) => (existsSync(attEnvPath(ctx)) ? parseEnv(attEnvPath(ctx)) : null);
const attach = (ctx, args = [ctx.first, "r4-bot", "50 GB"], extra = {}) =>
  run("attach.sh", ctx, args, { env: { CROW_BUNDLE_DIR: join(ctx.first, "bundles", "workspace"), ...extra } });

test("attach.sh: the attaching .env is written from the first instance's, without the editor secret or any admin key", () => {
  const ctx = attachSetup({ att: "# keep me\nKEEP_ME=1\nWORKSPACE_ATTACHED=0\nWORKSPACE_ONLYOFFICE_JWT_SECRET=stale-jwt\n" });
  const r = attach(ctx);
  assert.equal(r.status, 0, r.out);
  const c = read(ctx, "calls.log");
  // through the first instance's running compose project, as occ inside it
  assert.match(c, /docker compose|exec -T -u www-data nextcloud php occ/, c);
  assert.match(read(ctx, "groups.log"), /^r4-bot-group$/m);
  assert.doesNotMatch(read(ctx, "groups.log"), /^crow-bots$/m, "the bot never joins the first instance's group");
  assert.match(c, /user:add --password-from-env --display-name=r4-bot --group r4-bot-group r4-bot/);
  assert.doesNotMatch(c, /--group crow-bots/);
  assert.doesNotMatch(c, /--admin/);
  assert.doesNotMatch(c, /--group admin\b/);
  assert.match(c, /occ user:setting r4-bot files quota 50 GB/);
  assert.match(c, /occ user:auth-tokens:delete r4-bot 9/, "the old attach token is revoked");
  assert.doesNotMatch(c, /auth-tokens:delete r4-bot (7|8)/, "other tokens (and the first instance's) are left alone");
  assert.equal((c.match(/auth-tokens:add/g) || []).length, 1);

  const att = attEnvOf(ctx);
  assert.equal(att.WORKSPACE_ATTACHED, "1");
  assert.equal(att.WORKSPACE_BOT_USER, "r4-bot");
  assert.equal(att.WORKSPACE_BOT_APP_PASSWORD, TOKEN3);
  assert.equal(att.WORKSPACE_PUBLIC_HOST, "box.tailnet-example.ts.net");
  assert.equal(att.WORKSPACE_NC_SERVE_PORT, "8456");
  assert.equal(att.WORKSPACE_NC_INSTANCE_ID, "ocabc123xyz");
  assert.equal(att.WORKSPACE_BOOTSTRAP_DONE, "1");
  assert.equal(att.KEEP_ME, "1", "unrelated keys of the attaching instance are kept");
  assert.equal(att.WORKSPACE_ONLYOFFICE_JWT_SECRET, undefined, "the editor secret is never copied (an old one is dropped)");
  for (const k of ["WORKSPACE_ADMIN_PASSWORD", "WORKSPACE_FIRSTRUN_ADMIN_PASSWORD", "WORKSPACE_DB_PASSWORD", "WORKSPACE_DB_ROOT_PASSWORD", "WORKSPACE_REDIS_PASSWORD"]) assert.equal(att[k], undefined, k);
  assert.equal(statSync(attEnvPath(ctx)).mode & 0o777, 0o600);

  // the first instance's .env: the new bot is listed, everything else is untouched
  const firstEnv = parseEnv(firstEnvPath(ctx));
  assert.equal(firstEnv.WORKSPACE_KNOWN_BOT_USERS, "r4-bot");
  for (const k of GENERATED) assert.equal(firstEnv[k], SECRETS[k], k);
  assert.equal(firstEnv.WORKSPACE_BOT_APP_PASSWORD, TOKEN1);
  assert.equal(firstEnv.WORKSPACE_ADMIN_USER, "admin");

  // the token and the account password are never printed
  assert.ok(!r.out.includes(TOKEN3), "the app password is never echoed");
  const accountPw = (/user:add[^\]]*\] ([A-Za-z0-9]{40})/.exec(read(ctx, "stdin.log")) || [])[1];
  assert.ok(accountPw, "the account password travelled on stdin");
  assert.ok(!r.out.includes(accountPw), "nor the account password");
  assert.ok(!r.out.includes(SECRETS.WORKSPACE_ONLYOFFICE_JWT_SECRET));
});

test("attach.sh is idempotent: one known-bot entry, the token replaced, an existing ATTACH-BOT account only re-passworded", () => {
  const ctx = attachSetup({ first: { WORKSPACE_KNOWN_BOT_USERS: "s2-bot" } });
  chmodSync(firstEnvPath(ctx), 0o640);
  const r1 = attach(ctx);
  assert.equal(r1.status, 0, r1.out);
  assert.equal(attEnvOf(ctx).WORKSPACE_BOT_APP_PASSWORD, TOKEN3);
  assert.equal(parseEnv(firstEnvPath(ctx)).WORKSPACE_KNOWN_BOT_USERS, "s2-bot,r4-bot");
  assert.equal(statSync(firstEnvPath(ctx)).mode & 0o777, 0o640, "the first instance's .env keeps its mode");

  writeFileSync(join(ctx.st, "calls.log"), "");
  const r2 = attach(ctx);
  assert.equal(r2.status, 0, r2.out);
  const c = read(ctx, "calls.log");
  assert.doesNotMatch(c, /user:add /, "the account already exists");
  assert.equal((c.match(/user:resetpassword --password-from-env r4-bot/g) || []).length, 1, "the existing account is reset");
  assert.match(c, /occ user:auth-tokens:delete r4-bot 9/);
  assert.equal((c.match(/auth-tokens:add/g) || []).length, 1);
  assert.equal(attEnvOf(ctx).WORKSPACE_BOT_APP_PASSWORD, TOKEN4, "the app password is replaced");
  assert.equal(parseEnv(firstEnvPath(ctx)).WORKSPACE_KNOWN_BOT_USERS, "s2-bot,r4-bot", "exactly one entry for the new bot");

  // The account it re-passwords is provably ITS bot: its only group is <user>-group (the check reads the
  // account's groups through occ before touching it).
  assert.match(read(ctx, "calls.log"), /occ user:info r4-bot --output=json/, "the groups are read before the write");
  assert.match(read(ctx, "members"), /^r4-bot-group r4-bot$/m);
});

test("attach.sh: a fresh attach puts the bot in its own group only — never in the first instance's crow-bots", () => {
  const ctx = attachSetup();
  const r = attach(ctx);
  assert.equal(r.status, 0, r.out);
  const c = read(ctx, "calls.log");
  assert.doesNotMatch(c, /--group crow-bots/, "user:add must not name crow-bots");
  assert.doesNotMatch(c, /group:adduser crow-bots/, "never made a member of the first instance's group");
  assert.match(read(ctx, "group-members.log"), /^adduser r4-bot-group r4-bot$/m);
  const members = read(ctx, "members");
  assert.match(members, /^r4-bot-group r4-bot$/m);
  assert.doesNotMatch(members, /^crow-bots /m, "no shared group with crow-bot (enumeration is per group)");
  assert.doesNotMatch(read(ctx, "groups.log"), /^crow-bots$/m, "the first instance's group is not even created here");
});

test("attach.sh: a re-run over an account that WAS in crow-bots removes that membership, keeping its own group", () => {
  const ctx = attachSetup();
  writeFileSync(join(ctx.st, "user-r4-bot"), "");
  // The legacy pair ops/attach.sh used to leave behind: the bot's own group AND crow-bots.
  writeFileSync(join(ctx.st, "members"), "r4-bot-group r4-bot\ncrow-bots r4-bot\ncrow-bots crow-bot\n");
  const r = attach(ctx);
  assert.equal(r.status, 0, r.out);
  assert.doesNotMatch(read(ctx, "calls.log"), /user:add /, "the account already existed");
  assert.match(read(ctx, "group-members.log"), /^removeuser crow-bots r4-bot$/m);
  const members = read(ctx, "members");
  assert.doesNotMatch(members, /^crow-bots r4-bot$/m, "the stale crow-bots membership is gone");
  assert.match(members, /^crow-bots crow-bot$/m, "the first instance's own bot is untouched");
  assert.match(members, /^r4-bot-group r4-bot$/m, "its own group is (re)asserted");
});

test("attach.sh: the no-public-links exclusion keeps crow-bots and gains r4-bot-group exactly once, over two runs", () => {
  const ctx = attachSetup();
  writeFileSync(join(ctx.st, "links-exclude"), '["crow-bots"]\n');
  const r1 = attach(ctx);
  assert.equal(r1.status, 0, r1.out);
  assert.match(read(ctx, "calls.log"), /occ config:app:set core shareapi_allow_links_exclude_groups --value=\["crow-bots","r4-bot-group"\]/);
  assert.deepEqual(JSON.parse(read(ctx, "links-exclude").trim()), ["crow-bots", "r4-bot-group"]);
  const r2 = attach(ctx);
  assert.equal(r2.status, 0, r2.out);
  const stored = read(ctx, "links-exclude").trim();
  assert.deepEqual(JSON.parse(stored), ["crow-bots", "r4-bot-group"], "a second run leaves one entry per group");
  assert.equal((stored.match(/crow-bots/g) || []).length, 1);
  assert.equal((stored.match(/r4-bot-group/g) || []).length, 1);
  const gets = read(ctx, "calls.log").split("\n").filter((l) => /config:app:get core shareapi_allow_links_exclude_groups/.test(l));
  assert.equal(gets.length, 2, "the current value is read on every run");
});

test("attach.sh: the exclusion list keeps existing entries; an empty/unparsable value still names crow-bots", () => {
  const keeps = attachSetup();
  writeFileSync(join(keeps.st, "links-exclude"), '["household","crow-bots"]\n');
  assert.equal(attach(keeps).status, 0);
  assert.deepEqual(JSON.parse(read(keeps, "links-exclude").trim()), ["household", "crow-bots", "r4-bot-group"]);

  for (const junk of [null, "not json", '{"a":1}', "[]"]) {
    const ctx = attachSetup();
    if (junk !== null) writeFileSync(join(ctx.st, "links-exclude"), `${junk}\n`);
    const r = attach(ctx);
    assert.equal(r.status, 0, r.out);
    const stored = read(ctx, "links-exclude").trim();
    assert.deepEqual(JSON.parse(stored), ["crow-bots", "r4-bot-group"], `${junk}: crow-bots is never dropped, one entry each`);
    assert.equal((stored.match(/r4-bot-group/g) || []).length, 1, `${junk}: no duplicate`);
  }

  // a stored duplicate collapses to one entry; the bot's group is not added twice
  const dupe = attachSetup();
  writeFileSync(join(dupe.st, "links-exclude"), '["crow-bots","crow-bots","household"]\n');
  assert.equal(attach(dupe).status, 0);
  assert.deepEqual(JSON.parse(read(dupe, "links-exclude").trim()), ["crow-bots", "household", "r4-bot-group"]);
});

test("attach.sh refuses: a first instance that is not set up, its own home, a bad or reserved user, a bad quota", () => {
  const notReady = attachSetup({ first: { WORKSPACE_BOOTSTRAP_DONE: "" } });
  let r = attach(notReady);
  assert.notEqual(r.status, 0);
  assert.match(r.out, /has not finished/);
  assert.equal(attEnvOf(notReady), null, "nothing written");

  const same = attachSetup();
  r = attach(same, [same.first, "r4-bot", "50 GB"], { CROW_HOME: same.first });
  assert.notEqual(r.status, 0);
  assert.match(r.out, /same directory as the first instance/);
  assert.equal(attEnvOf(same), null);

  for (const why of [["R4-bot", /not a valid Nextcloud user name/], ["a", /not a valid Nextcloud user name/], ["crow-bot", /crow-bot is the first instance's bot/], ["admin", /first instance's admin login/]]) {
    const ctx = attachSetup();
    r = attach(ctx, [ctx.first, why[0], "50 GB"]);
    assert.notEqual(r.status, 0, why[0]);
    assert.match(r.out, why[1], why[0]);
    assert.equal(attEnvOf(ctx), null, `${why[0]}: nothing written`);
    assert.equal(read(ctx, "calls.log"), "", `${why[0]}: Nextcloud was never touched`);
  }

  const noQuota = attachSetup();
  r = attach(noQuota, [noQuota.first, "r4-bot", "50 GB; rm -rf /"]);
  assert.notEqual(r.status, 0);
  assert.match(r.out, /is not a quota/);

  const fresh = attachSetup();
  r = attach(fresh, []);
  assert.notEqual(r.status, 0);
  assert.match(r.out, /usage:/);
});

test("attach.sh (text): no admin flag or admin group, no editor secret written, secrets never echoed", () => {
  const src = readFileSync(join(OPS, "attach.sh"), "utf8");
  assert.match(src, /^set -euo pipefail$/m);
  assert.match(src, /^umask 077$/m);
  assert.doesNotMatch(src, /user:add[^\n]*--admin/);
  assert.doesNotMatch(src, /--group +admin\b/);
  assert.doesNotMatch(src, /group:add crow-bots/, "crow-bots is never set up or joined here (bootstrap owns that group)");
  assert.match(src, /occ group:removeuser crow-bots "\$BOT_USER"/);
  assert.match(src, /occ group:adduser "\$BOT_GROUP" "\$BOT_USER"/);
  assert.doesNotMatch(src, /WORKSPACE_ONLYOFFICE_JWT_SECRET=/, "the editor secret is never assigned or copied");
  assert.doesNotMatch(src, /^\s*(echo|log)\b[^\n]*\$(TOKEN|BOT_PW)\b/m, "never echoed");
  assert.doesNotMatch(src, /printf[^\n]*>&2[^\n]*\$(TOKEN|BOT_PW)\b/);
  // I2 is deliberately NOT changed here: with full_match enumeration the attached bot can still share with an
  // account whose exact uid it knows. The script says so at the top, so nobody reads the comment above as a promise.
  assert.match(src, /Known limit/, "the sharing limit is documented in the script itself");
});

// ---- I1: attach.sh never takes over an account that is not an attach bot ---------------------------------------

/** Every call that WRITES to the first instance's Nextcloud, and every local file write this script makes. */
const MUTATIONS = /group:add|group:adduser|group:removeuser|config:app:set|user:add|user:resetpassword|auth-tokens:add|auth-tokens:delete|user:setting|user:disable|user:enable|user:delete/;

function refusesExistingAccount({ groups, first = {}, user = "r4-bot" }) {
  const ctx = attachSetup({ first });
  writeFileSync(join(ctx.st, `user-${user}`), ""); // the account already exists on the first instance
  writeFileSync(join(ctx.st, "members"), groups.map((g) => `${g} ${user}\n`).join(""));
  return { ctx, r: attach(ctx, [ctx.first, user, "50 GB"]) };
}

test("attach.sh refuses an existing account that is a PERSON (group household): no reset, no token, no .env", () => {
  const { ctx, r } = refusesExistingAccount({ groups: ["household"] });
  assert.notEqual(r.status, 0, r.out);
  assert.match(r.out, /not an attach bot/);
  assert.doesNotMatch(read(ctx, "calls.log"), MUTATIONS, "nothing was written to the first instance");
  assert.equal(attEnvOf(ctx), null, "and no attaching .env was written");
  assert.equal(parseEnv(firstEnvPath(ctx)).WORKSPACE_KNOWN_BOT_USERS, "", "the bot was not listed either");
});

test("attach.sh refuses an existing ADMIN account, whatever else it is in", () => {
  for (const groups of [["admin"], ["admin", "r4-bot-group"]]) {
    const { ctx, r } = refusesExistingAccount({ groups });
    assert.notEqual(r.status, 0, r.out);
    assert.match(r.out, /administrator/, groups.join(","));
    assert.doesNotMatch(read(ctx, "calls.log"), MUTATIONS, "nothing was written to the first instance");
    assert.equal(attEnvOf(ctx), null);
  }
});

test("attach.sh refuses a name that is one of the first instance's owners (WORKSPACE_OWNER_UIDS), before it even looks for it", () => {
  const ctx = attachSetup({ first: { WORKSPACE_OWNER_UIDS: "alex,casey" } });
  const r = attach(ctx, [ctx.first, "casey", "50 GB"]);
  assert.notEqual(r.status, 0, r.out);
  assert.match(r.out, /owner account/);
  assert.equal(read(ctx, "calls.log"), "", "refused before any occ call (the account need not exist)");
  assert.equal(attEnvOf(ctx), null);
});

test("attach.sh refuses an existing account in its own group AND a person's group", () => {
  for (const groups of [["r4-bot-group", "household"], ["r4-bot-group", "crow-bots", "household"]]) {
    const { ctx, r } = refusesExistingAccount({ groups });
    assert.notEqual(r.status, 0, r.out);
    assert.match(r.out, /not an attach bot/, groups.join(","));
    assert.doesNotMatch(read(ctx, "calls.log"), MUTATIONS, "nothing was written");
    assert.equal(attEnvOf(ctx), null);
  }
});

test("attach.sh accepts an existing account whose groups are exactly its own (or the legacy pair with crow-bots)", () => {
  for (const groups of [["r4-bot-group"], ["r4-bot-group", "crow-bots"]]) {
    const ctx = attachSetup();
    writeFileSync(join(ctx.st, "user-r4-bot"), "");
    writeFileSync(join(ctx.st, "members"), groups.map((g) => `${g} r4-bot\n`).join(""));
    const r = attach(ctx);
    assert.equal(r.status, 0, `${groups.join(",")}: ${r.out}`);
    assert.match(read(ctx, "calls.log"), /user:resetpassword --password-from-env r4-bot/);
    assert.equal(attEnvOf(ctx).WORKSPACE_BOT_USER, "r4-bot");
  }
});

// ---- M6: the first instance is told about the bot BEFORE the attaching .env exists -----------------------------

test("attach.sh writes the first instance's known-bots list BEFORE the attaching .env (a crash between them is safe)", () => {
  const src = readFileSync(join(OPS, "attach.sh"), "utf8");
  const known = src.indexOf("WORKSPACE_KNOWN_BOT_USERS=%s");
  const attEnv = src.indexOf('rewrite_env "$ATT_ENV"');
  assert.ok(known > 0, "the known-bots write is in the script");
  assert.ok(attEnv > 0, "the attaching .env write is in the script");
  assert.ok(known < attEnv, "the listing comes first: a crash between them can never leave a bot that posts as a person");
});

test("attach.sh: when the first instance's list cannot be written, the attaching .env is NOT written", (t) => {
  if (typeof process.getuid === "function" && process.getuid() === 0) {
    t.skip("running as root: a read-only directory is still writable");
    return;
  }
  const ctx = attachSetup();
  const firstBundle = join(ctx.first, "bundles", "workspace");
  chmodSync(firstBundle, 0o500); // mktemp in it fails: the known-bots rewrite cannot land
  let r;
  try { r = attach(ctx); } finally { chmodSync(firstBundle, 0o700); }
  assert.notEqual(r.status, 0, r.out);
  assert.equal(attEnvOf(ctx), null, "no attaching .env while the first instance has not been told");
  assert.equal(parseEnv(firstEnvPath(ctx)).WORKSPACE_KNOWN_BOT_USERS, "", "nothing was listed either");
});

// ---- M7: values copied from the first .env are validated before any write --------------------------------------

test("attach.sh refuses a bad or missing WORKSPACE_PUBLIC_HOST / NC_INSTANCE_ID and a bad NC_SERVE_PORT (nothing written)", () => {
  for (const [key, value] of [
    ["WORKSPACE_PUBLIC_HOST", ""],
    ["WORKSPACE_PUBLIC_HOST", "x;rm -rf /"],
    ["WORKSPACE_PUBLIC_HOST", "UPPER.example"],
    ["WORKSPACE_NC_SERVE_PORT", "80;rm -rf /"],
    ["WORKSPACE_NC_SERVE_PORT", "123456"],
    ["WORKSPACE_NC_INSTANCE_ID", ""],
    ["WORKSPACE_NC_INSTANCE_ID", "oc;rm -rf"],
    ["WORKSPACE_NC_INSTANCE_ID", "x".repeat(65)],
  ]) {
    const ctx = attachSetup({ first: { [key]: value } });
    const r = attach(ctx);
    assert.notEqual(r.status, 0, `${key}=${value.slice(0, 12)}: ${r.out}`);
    assert.match(r.out, new RegExp(`${key}`), `${key}=${value.slice(0, 12)}: the refusal names the key`);
    assert.equal(read(ctx, "calls.log"), "", `${key}: nothing was written to Nextcloud`);
    assert.equal(attEnvOf(ctx), null, `${key}: no attaching .env`);
    assert.equal(parseEnv(firstEnvPath(ctx))[key] ?? "", value, `${key}: the first instance's .env is untouched`);
  }
});

test("attach.sh: a first .env with no WORKSPACE_NC_SERVE_PORT uses 8456, the default bootstrap.sh and config.js use", () => {
  const ctx = attachSetup({ first: { WORKSPACE_NC_SERVE_PORT: "" } });
  const r = attach(ctx);
  assert.equal(r.status, 0, r.out);
  assert.equal(attEnvOf(ctx).WORKSPACE_NC_SERVE_PORT, "8456");
});

// ---- M1: ops/detach.sh — stop using the first instance's Workspace ---------------------------------------------

const detach = (ctx, args, extra = {}) =>
  run("detach.sh", ctx, args ?? [ctx.first, "r4-bot"], { env: { CROW_BUNDLE_DIR: join(ctx.first, "bundles", "workspace"), ...extra } });

test("detach.sh disables the attach bot, revokes its attach token and unlists it (the account is NOT deleted)", () => {
  const ctx = attachSetup({ first: { WORKSPACE_KNOWN_BOT_USERS: "s2-bot,r4-bot" } });
  writeFileSync(join(ctx.st, "user-r4-bot"), "");
  writeFileSync(join(ctx.st, "members"), "r4-bot-group r4-bot\n");
  chmodSync(firstEnvPath(ctx), 0o640);
  const r = detach(ctx);
  assert.equal(r.status, 0, r.out);
  const c = read(ctx, "calls.log");
  assert.match(c, /occ user:auth-tokens:delete r4-bot 9/, "its own attach tokens are revoked");
  assert.doesNotMatch(c, /auth-tokens:delete r4-bot (7|8)/, "nothing else of the first instance's is touched");
  assert.match(c, /occ user:disable r4-bot/, "the account is disabled");
  assert.doesNotMatch(c, /user:delete/, "never deleted: its files stay until the owner decides");
  const first = parseEnv(firstEnvPath(ctx));
  assert.equal(first.WORKSPACE_KNOWN_BOT_USERS, "s2-bot", "the name is gone from the comment loop's bot list");
  assert.equal(statSync(firstEnvPath(ctx)).mode & 0o777, 0o640, "the first instance's .env keeps its mode");
  assert.equal(first.WORKSPACE_BOT_APP_PASSWORD, TOKEN1, "the first instance's own bot is untouched");
  assert.ok(!r.out.includes(TOKEN1), "nothing secret is printed");
});

test("detach.sh is idempotent: an already-unlisted name, and an account that is already disabled", () => {
  const ctx = attachSetup();
  writeFileSync(join(ctx.st, "user-r4-bot"), "");
  writeFileSync(join(ctx.st, "members"), "r4-bot-group r4-bot\n");
  assert.equal(detach(ctx).status, 0);
  const r2 = detach(ctx);
  assert.equal(r2.status, 0, r2.out);
  assert.equal(parseEnv(firstEnvPath(ctx)).WORKSPACE_KNOWN_BOT_USERS, "", "still no entry");
  assert.doesNotMatch(read(ctx, "calls.log"), /config:app:set/, "a list that is already clean is not rewritten");
});

test("detach.sh refuses anything that is not an attach bot: a person, an admin, an owner, a missing account", () => {
  for (const groups of [["household"], ["admin"], ["r4-bot-group", "household"]]) {
    const ctx = attachSetup({ first: { WORKSPACE_KNOWN_BOT_USERS: "r4-bot" } });
    writeFileSync(join(ctx.st, "user-r4-bot"), "");
    writeFileSync(join(ctx.st, "members"), groups.map((g) => `${g} r4-bot\n`).join(""));
    const r = detach(ctx);
    assert.notEqual(r.status, 0, `${groups.join(",")}: ${r.out}`);
    assert.doesNotMatch(read(ctx, "calls.log"), MUTATIONS, `${groups.join(",")}: nothing was disabled, revoked or unlisted`);
    assert.equal(parseEnv(firstEnvPath(ctx)).WORKSPACE_KNOWN_BOT_USERS, "r4-bot", `${groups.join(",")}: still listed`);
  }

  const owner = attachSetup({ first: { WORKSPACE_OWNER_UIDS: "casey" } });
  const r = detach(owner, [owner.first, "casey"]);
  assert.notEqual(r.status, 0);
  assert.match(r.out, /owner account/);
  assert.equal(read(owner, "calls.log"), "");

  const missing = attachSetup();
  const r2 = detach(missing);
  assert.notEqual(r2.status, 0);
  assert.match(r2.out, /no account/);
  assert.doesNotMatch(read(missing, "calls.log"), MUTATIONS);
});

test("detach.sh (text): same safety as attach.sh — no secret in argv, no user deletion, no admin flag", () => {
  const src = readFileSync(join(OPS, "detach.sh"), "utf8");
  assert.match(src, /^set -euo pipefail$/m);
  assert.match(src, /^umask 077$/m);
  assert.doesNotMatch(src, /user:delete/);
  assert.doesNotMatch(src, /user:add[^\n]*--admin/);
  assert.match(src, /occ user:auth-tokens:delete/, "revokes the attach tokens");
  assert.match(src, /user:disable/, "disables, never deletes");
  assert.match(src, /WORKSPACE_KNOWN_BOT_USERS=%s/, "unlists through the same atomic rewrite");
});

