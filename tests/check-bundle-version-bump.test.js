// scripts/check-bundle-version-bump.mjs (CI static-checks): an installed bundle
// copy is refreshed only when the repo manifest version differs, so a shipped
// file that changes without a bump never reaches an existing install.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { tmpdir } from "node:os";
import { spawnSync } from "node:child_process";

import { bundlesMissingBump, isExempt, EXEMPT_PATTERNS, changedBundleIds } from "../scripts/check-bundle-version-bump.mjs";

const SCRIPT = join(dirname(dirname(fileURLToPath(import.meta.url))), "scripts", "check-bundle-version-bump.mjs");

/** Decide with plain maps: `base`/`head` are { id: manifest }, absent = null. */
function decide({ changedPaths, base = {}, head = {} }) {
  return bundlesMissingBump({
    changedPaths,
    baseManifest: (id) => (id in base ? base[id] : null),
    headManifest: (id) => (id in head ? head[id] : null),
  });
}

const v = (version) => ({ id: "demo", version });

test("a changed server file with an unchanged version is flagged", () => {
  assert.deepEqual(
    decide({ changedPaths: ["bundles/demo/server/index.js"], base: { demo: v("1.0.0") }, head: { demo: v("1.0.0") } }),
    [{ id: "demo", files: ["server/index.js"] }],
  );
});

test("the same change with a version bump is OK", () => {
  assert.deepEqual(
    decide({ changedPaths: ["bundles/demo/server/index.js"], base: { demo: v("1.0.0") }, head: { demo: v("1.0.1") } }),
    [],
  );
});

test("one changed file per bundle is listed, bundles sorted", () => {
  const base = { zeta: v("2"), alpha: v("1") };
  assert.deepEqual(
    decide({
      changedPaths: ["bundles/zeta/server/a.js", "bundles/alpha/panel/b.js", "bundles/alpha/server/c.js"],
      base,
      head: { zeta: v("2"), alpha: v("1") },
    }),
    [
      { id: "alpha", files: ["panel/b.js", "server/c.js"] },
      { id: "zeta", files: ["server/a.js"] },
    ],
  );
});

test("exempt paths are the bundle-root ones", () => {
  for (const path of [
    "bundles/demo/docker-compose.yml",
    "bundles/demo/skills/x/SKILL.md",
    "bundles/demo/skills/notes.txt",
    "bundles/demo/README.md",
    "bundles/demo/CHANGELOG.md",
    "bundles/demo/tests/a.test.js",
    "bundles/demo/tests/nested/deep.test.js",
    "bundles/demo/test/a.js",
  ]) {
    assert.deepEqual(decide({ changedPaths: [path], base: { demo: v("1.0.0") }, head: { demo: v("1.0.0") } }), [], path);
  }
});

test("an exempt change does not hide a shipped one beside it", () => {
  assert.deepEqual(
    decide({
      changedPaths: ["bundles/demo/docker-compose.yml", "bundles/demo/skills/x/SKILL.md", "bundles/demo/panel/app.js"],
      base: { demo: v("1.0.0") },
      head: { demo: v("1.0.0") },
    }),
    [{ id: "demo", files: ["panel/app.js"] }],
  );
});

test("a new bundle (no base manifest) needs no bump", () => {
  assert.deepEqual(
    decide({ changedPaths: ["bundles/demo/server/index.js"], base: {}, head: { demo: v("1.0.0") } }),
    [],
  );
});

test("a deleted bundle (no head manifest) needs no bump", () => {
  assert.deepEqual(
    decide({ changedPaths: ["bundles/demo/server/index.js"], base: { demo: v("1.0.0") }, head: {} }),
    [],
  );
});

test("manifest.json with only the version changed is the bump", () => {
  assert.deepEqual(
    decide({
      changedPaths: ["bundles/demo/manifest.json"],
      base: { demo: { id: "demo", name: "Demo", version: "1.0.0" } },
      head: { demo: { id: "demo", name: "Demo", version: "1.0.1" } },
    }),
    [],
  );
});

test("manifest.json with another key changed and no bump is flagged", () => {
  assert.deepEqual(
    decide({
      changedPaths: ["bundles/demo/manifest.json"],
      base: { demo: { id: "demo", name: "Demo", version: "1.0.0" } },
      head: { demo: { id: "demo", name: "Demo 2", version: "1.0.0" } },
    }),
    [{ id: "demo", files: ["manifest.json"] }],
  );
  assert.deepEqual(
    decide({
      changedPaths: ["bundles/demo/manifest.json", "bundles/demo/server/index.js"],
      base: { demo: { id: "demo", name: "Demo", version: "1.0.0" } },
      head: { demo: { id: "demo", name: "Demo 2", version: "1.0.0" } },
    }),
    [{ id: "demo", files: ["manifest.json", "server/index.js"] }],
  );
});

test("a missing version on either side compares as a bump", () => {
  assert.deepEqual(decide({ changedPaths: ["bundles/demo/server/a.js"], base: { demo: { id: "demo" } }, head: { demo: v("1.0.0") } }), []);
  assert.deepEqual(decide({ changedPaths: ["bundles/demo/server/a.js"], base: { demo: v("1.0.0") }, head: { demo: { id: "demo" } } }), []);
});

test("both sides of a rename count: out of a bundle, and into one", () => {
  // panel/app.js moved out of the bundle into the repo: the bundle lost a shipped file
  assert.deepEqual(
    decide({
      changedPaths: ["bundles/demo/panel/app.js", "docs/panel/app.js"],
      base: { demo: v("1.0.0") },
      head: { demo: v("1.0.0") },
    }),
    [{ id: "demo", files: ["panel/app.js"] }],
  );
  // a file moved from demo into other: demo changed
  assert.deepEqual(
    decide({
      changedPaths: ["bundles/demo/server/app.js", "bundles/other/server/app.js"],
      base: { demo: v("1.0.0"), other: v("3.0.0") },
      head: { demo: v("1.0.0"), other: v("3.0.0") },
    }),
    [
      { id: "demo", files: ["server/app.js"] },
      { id: "other", files: ["server/app.js"] },
    ],
  );
});

test("a file directly in bundles/ is not a bundle", () => {
  assert.deepEqual(decide({ changedPaths: ["bundles/skill-history.json"], base: {}, head: {} }), []);
  assert.deepEqual(changedBundleIds(["bundles/skill-history.json"]), []);
});

test("the exemption list is one exported constant covering every exempt kind", () => {
  assert.ok(Array.isArray(EXEMPT_PATTERNS) && EXEMPT_PATTERNS.length > 0);
  for (const path of ["docker-compose.yml", "compose.yaml", "skills/a/b.md", "README.md", "tests/a.js", "test/a.js"]) {
    assert.equal(isExempt(path), true, path);
  }
  for (const path of ["manifest.json", "server/index.js", "panel/app.js", "package.json"]) {
    assert.equal(isExempt(path), false, path);
  }
});

// --- CLI, in a throwaway repo -------------------------------------------------

const gitEnv = {
  ...process.env,
  GIT_AUTHOR_NAME: "ci",
  GIT_AUTHOR_EMAIL: "ci@example.com",
  GIT_COMMITTER_NAME: "ci",
  GIT_COMMITTER_EMAIL: "ci@example.com",
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_SYSTEM: "/dev/null",
};

function git(cwd, args) {
  const r = spawnSync("git", args, { cwd, encoding: "utf8", env: gitEnv });
  assert.equal(r.status, 0, `git ${args.join(" ")}: ${r.stdout}${r.stderr}`);
  return r.stdout;
}

test("CLI: unbumped change exits 1 and names the bundle, bumped exits 0, unknown base exits 2", () => {
  const tmp = mkdtempSync(join(tmpdir(), "bundle-bump-"));
  try {
    const repo = join(tmp, "repo");
    const writeManifest = (version) =>
      writeFileSync(join(repo, "bundles", "demo", "manifest.json"), JSON.stringify({ id: "demo", version }, null, 2) + "\n");
    mkdirSync(join(repo, "bundles", "demo", "server"), { recursive: true });
    writeManifest("1.0.0");
    writeFileSync(join(repo, "bundles", "demo", "server", "index.js"), "export const v = 1;\n");
    git(repo, ["init", "-q"]);
    git(repo, ["add", "-A"]);
    git(repo, ["commit", "-q", "-m", "one"]);
    const base = git(repo, ["rev-parse", "HEAD"]).trim();

    // shipped file changed, version unchanged
    writeFileSync(join(repo, "bundles", "demo", "server", "index.js"), "export const v = 2;\n");
    git(repo, ["add", "-A"]);
    git(repo, ["commit", "-q", "-m", "two"]);

    const unbumped = spawnSync(process.execPath, [SCRIPT, "--base", base], { cwd: repo, encoding: "utf8" });
    const unbumpedOut = `${unbumped.stdout}${unbumped.stderr}`;
    assert.equal(unbumped.status, 1, unbumpedOut);
    assert.match(unbumpedOut, /bundles\/demo: changed without a manifest\.json version bump/);
    assert.match(unbumpedOut, /server\/index\.js/);
    assert.match(unbumpedOut, /bump "version" in bundles\/demo\/manifest\.json/);

    // the same range with the version bumped
    writeManifest("1.0.1");
    git(repo, ["add", "-A"]);
    git(repo, ["commit", "-q", "-m", "three"]);

    const bumped = spawnSync(process.execPath, [SCRIPT, "--base", base], { cwd: repo, encoding: "utf8" });
    assert.equal(bumped.status, 0, `${bumped.stdout}${bumped.stderr}`);
    assert.match(bumped.stdout, /bundle version bump check: OK \(1 changed bundle\(s\)\)/);

    // a base commit that is not in this repository
    const unknown = spawnSync(
      process.execPath,
      [SCRIPT, "--base", "0000000000000000000000000000000000000000"],
      { cwd: repo, encoding: "utf8" },
    );
    assert.equal(unknown.status, 2, `${unknown.stdout}${unknown.stderr}`);
    assert.match(unknown.stderr, /no such commit/);

    // no --base at all
    const missing = spawnSync(process.execPath, [SCRIPT], { cwd: repo, encoding: "utf8" });
    assert.equal(missing.status, 2, `${missing.stdout}${missing.stderr}`);
    assert.match(missing.stderr, /usage:/);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("CLI: an exempt change alone passes, an unparsable HEAD manifest fails", () => {
  const tmp = mkdtempSync(join(tmpdir(), "bundle-bump-"));
  try {
    const repo = join(tmp, "repo");
    mkdirSync(join(repo, "bundles", "demo", "server"), { recursive: true });
    const manifest = join(repo, "bundles", "demo", "manifest.json");
    writeFileSync(manifest, JSON.stringify({ id: "demo", version: "1.0.0" }) + "\n");
    writeFileSync(join(repo, "bundles", "demo", "docker-compose.yml"), "services: {}\n");
    git(repo, ["init", "-q"]);
    git(repo, ["add", "-A"]);
    git(repo, ["commit", "-q", "-m", "one"]);
    const base = git(repo, ["rev-parse", "HEAD"]).trim();

    writeFileSync(join(repo, "bundles", "demo", "docker-compose.yml"), "services:\n  app:\n    image: x\n");
    git(repo, ["add", "-A"]);
    git(repo, ["commit", "-q", "-m", "compose only"]);

    const exempt = spawnSync(process.execPath, [SCRIPT, "--base", base], { cwd: repo, encoding: "utf8" });
    assert.equal(exempt.status, 0, `${exempt.stdout}${exempt.stderr}`);
    assert.match(exempt.stdout, /bundle version bump check: OK \(0 changed bundle\(s\)\)/);

    writeFileSync(manifest, "{ not json\n");
    git(repo, ["add", "-A"]);
    git(repo, ["commit", "-q", "-m", "broken manifest"]);

    const broken = spawnSync(process.execPath, [SCRIPT, "--base", base], { cwd: repo, encoding: "utf8" });
    assert.equal(broken.status, 1, `${broken.stdout}${broken.stderr}`);
    assert.match(broken.stderr, /bundles\/demo: manifest\.json at HEAD is not valid JSON/);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("a Markdown file below the bundle root needs a bump", () => {
  assert.deepEqual(
    decide({
      changedPaths: ["bundles/demo/templates/writing-rules.md"],
      base: { demo: v("1.0.0") },
      head: { demo: v("1.0.0") },
    }),
    [{ id: "demo", files: ["templates/writing-rules.md"] }],
  );
});

test("a skills folder below the root needs a bump", () => {
  assert.deepEqual(
    decide({
      changedPaths: ["bundles/demo/third_party/x/skills/SKILL.md"],
      base: { demo: v("1.0.0") },
      head: { demo: v("1.0.0") },
    }),
    [{ id: "demo", files: ["third_party/x/skills/SKILL.md"] }],
  );
});

test("a compose file below the root needs a bump", () => {
  assert.deepEqual(
    decide({
      changedPaths: ["bundles/demo/server/docker-compose.yml"],
      base: { demo: v("1.0.0") },
      head: { demo: v("1.0.0") },
    }),
    [{ id: "demo", files: ["server/docker-compose.yml"] }],
  );
});

test("a tests folder below the root needs a bump", () => {
  assert.deepEqual(
    decide({
      changedPaths: ["bundles/demo/server/tests/a.js"],
      base: { demo: v("1.0.0") },
      head: { demo: v("1.0.0") },
    }),
    [{ id: "demo", files: ["server/tests/a.js"] }],
  );
});

test("a root Markdown file listed in refreshFiles needs a bump", () => {
  const manifest = { version: "1.0.0", refreshFiles: ["LICENSES.md"] };
  const both = { "design-kit": manifest };
  // refreshFiles copies it into installs on a version change: no bump, no copy
  assert.deepEqual(decide({ changedPaths: ["bundles/design-kit/LICENSES.md"], base: both, head: both }), [
    { id: "design-kit", files: ["LICENSES.md"] },
  ]);
  // a root Markdown file the same bundle does not refresh stays exempt
  assert.deepEqual(decide({ changedPaths: ["bundles/design-kit/README.md"], base: both, head: both }), []);
});

test("the declared compose file is the exempt one", () => {
  const both = { x: { version: "1.0.0", docker: { composefile: "docker-compose.tailnet.yml" } } };
  // the file the boot catch-up refreshes
  assert.deepEqual(decide({ changedPaths: ["bundles/x/docker-compose.tailnet.yml"], base: both, head: both }), []);
  // not the declared one: nothing catches it up, so it needs a bump
  assert.deepEqual(decide({ changedPaths: ["bundles/x/docker-compose.yml"], base: both, head: both }), [
    { id: "x", files: ["docker-compose.yml"] },
  ]);
});

// --- refreshFiles entries are normalised as the gateway normalises them -------
// The gateway (routes/bundles.js manifestRefreshFiles) rewrites each entry with a
// path relative to "." before copying it, so "./LICENSES.md" refreshes
// LICENSES.md and the check must treat it as covering the file too.

test("a refreshFiles entry with a ./ prefix covers the root Markdown file", () => {
  const dotted = { version: "1.0.0", refreshFiles: ["./LICENSES.md"] };
  assert.equal(isExempt("LICENSES.md", dotted), false);
  assert.deepEqual(
    decide({ changedPaths: ["bundles/demo/LICENSES.md"], base: { demo: dotted }, head: { demo: dotted } }),
    [{ id: "demo", files: ["LICENSES.md"] }],
  );
  // the plain form stays exactly as it was
  const plain = { version: "1.0.0", refreshFiles: ["LICENSES.md"] };
  assert.equal(isExempt("LICENSES.md", plain), false);
});

test("a refreshFiles entry the gateway normalises covers the root Markdown file", () => {
  assert.equal(isExempt("README.md", { version: "1.0.0", refreshFiles: ["./README.md"] }), false);
  // a dotted folder entry covers the files below it
  assert.equal(isExempt("notes/a.md", { version: "1.0.0", refreshFiles: ["./notes"] }), false);
  assert.equal(isExempt("notes/a.md", { version: "1.0.0", refreshFiles: ["./notes/"] }), false);
});

test("refreshFiles entries the gateway ignores do not cover anything", () => {
  const outer = { version: "1.0.0", refreshFiles: ["../LICENSES.md"] };
  const absolute = { version: "1.0.0", refreshFiles: ["/abs/LICENSES.md"] };
  const variable = { version: "1.0.0", refreshFiles: ["$X/LICENSES.md"] };
  const backslash = { version: "1.0.0", refreshFiles: ["a\\LICENSES.md"] };
  const empty = { version: "1.0.0", refreshFiles: ["", null, 7] };
  for (const manifest of [outer, absolute, variable, backslash, empty]) {
    // the gateway would not refresh these, so the root file stays exempt
    assert.equal(isExempt("LICENSES.md", manifest), true, JSON.stringify(manifest));
  }
});

test("only the first 50 refreshFiles entries count", () => {
  const first50 = { version: "1.0.0", refreshFiles: [...Array(50).fill("server/index.js"), "LICENSES.md"] };
  assert.equal(isExempt("LICENSES.md", first50), true);
  const within50 = { version: "1.0.0", refreshFiles: [...Array(49).fill("server/index.js"), "./LICENSES.md"] };
  assert.equal(isExempt("LICENSES.md", within50), false);
});

test("an undeclared root compose file still needs a bump", () => {
  const manifest = { version: "1.0.0", docker: {} };
  assert.equal(isExempt("compose.yaml", manifest), false);
  assert.equal(isExempt("docker-compose.yml", manifest), true);
  assert.deepEqual(
    decide({ changedPaths: ["bundles/demo/compose.yaml"], base: { demo: manifest }, head: { demo: manifest } }),
    [{ id: "demo", files: ["compose.yaml"] }],
  );
});