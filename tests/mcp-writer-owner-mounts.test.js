/**
 * The owner-mount regex in scripts/pi-bots/mcp_writer.mjs has to cover EVERY
 * mountMcpServer prefix the gateway boot files publish without a signed actor.
 *
 * A bot handed one of those mounts would act with a gateway token's authority
 * (routes/mcp.js treats a valid local MCP token as the owner), so the writer
 * must refuse such a url block. This test derives the prefixes from the boot
 * sources themselves: a new unsigned mount added there fails here until the
 * regex learns it. The signed mounts (/board, /secrets, /phone, /artifacts)
 * verify a per-boot actor signature and must stay OUT of the regex.
 *
 * `/mail-draft` is the third kind of mount: boot installs its own guard
 * (`app.use("/mail-draft", mailDraftMountAuth())`) in front of mountMcpServer,
 * so the factory carries no `verify…Actor` — but its credential is a per-turn
 * token scoped to one draft and one turn (local-token.js), not the owner's, so
 * it is NOT an owner mount either. It is listed by name below and must stay out
 * of the regex. A report pickup's mount (`/report-pickup`) is the same kind of
 * door and stays out of the regex for the same reason; it is asserted by name
 * below, because this round does not mount it yet.
 *
 * The gateway's root mount ("") is not listed: the loopback rule in
 * isOwnerProjectUrl already covers it.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { isOwnerProjectUrl } from "../scripts/pi-bots/mcp_writer.mjs";

const REPO = join(import.meta.dirname, "..");
const BOOT_SOURCES = ["servers/gateway/boot/mcp-mounts.js", "servers/gateway/boot/feature-mounts.js"];

// mountMcpServer(app, "<prefix>", <factory>, sessionManager, ...) — the factory runs up to the
// call's own sessionManager argument, so anything a factory passes (a verifyActor, say) is included.
const MOUNT_RE = /mountMcpServer\(\s*app\s*,\s*(["'`])((?:(?!\1)[\s\S])*)\1\s*,\s*([\s\S]*?)\s*,\s*sessionManager\s*,/g;

// A mount that verifies a signed actor itself (actor-sig.mjs's verifyActor / verifyBoardActorSig /
// verifySecretsActorSig / verifyArtifactsActorSig, wired as `verifyActor: …` on the server factory).
const SIGNED_RE = /\bverify[A-Za-z]*Actor\b/;

// A mount whose own middleware, installed before mountMcpServer, admits only a credential scoped to
// one draft and one turn — never the owner's. Explicitly one entry: a new mount here needs its own
// review, not an inheritance.
const DRAFT_SCOPED_MOUNTS = Object.freeze(["/mail-draft"]);
const DRAFT_SCOPED_GUARD = 'app.use("/mail-draft", mailDraftMountAuth())';

/** Every mountMcpServer prefix in the boot sources, with whether its factory verifies a signature. */
function bootMounts() {
  const mounts = [];
  for (const rel of BOOT_SOURCES) {
    const src = readFileSync(join(REPO, rel), "utf8");
    for (const m of src.matchAll(MOUNT_RE)) {
      const raw = m[2];
      // `/tools-${name}` (clients.json) is the one template prefix; probe it with a real name shape.
      const prefix = raw.replace(/\$\{[^}]*\}/g, "client");
      // The root mount is covered by the loopback rule, not by the prefix regex.
      if (prefix === "") continue;
      mounts.push({
        source: rel,
        raw,
        prefix,
        signed: SIGNED_RE.test(m[3] || ""),
        draftScoped: DRAFT_SCOPED_MOUNTS.includes(prefix) && src.includes(DRAFT_SCOPED_GUARD),
      });
    }
  }
  return mounts;
}

const SUFFIXES = ["mcp", "sse", "messages"];

test("every unsigned gateway mount prefix is an owner mount, every signed one is not", () => {
  const mounts = bootMounts();
  // The extraction itself: the mounts this repo publishes today.
  for (const prefix of ["/router", "/projects", "/research", "/memory", "/sharing", "/storage", "/blog-mcp", "/tools", "/tools-client"]) {
    assert.ok(mounts.some((m) => m.prefix === prefix && !m.signed && !m.draftScoped), "unsigned mount extracted: " + prefix);
  }
  for (const prefix of ["/board", "/secrets", "/phone", "/artifacts"]) {
    assert.ok(mounts.some((m) => m.prefix === prefix && m.signed), "signed mount extracted: " + prefix);
  }
  for (const prefix of DRAFT_SCOPED_MOUNTS) {
    assert.ok(
      mounts.some((m) => m.prefix === prefix && m.draftScoped),
      `draft-scoped mount extracted behind its own guard: ${prefix}`,
    );
  }

  const unsigned = mounts.filter((m) => !m.signed && !m.draftScoped);
  const signed = mounts.filter((m) => m.signed || m.draftScoped);
  assert.ok(unsigned.length && signed.length, "both kinds of mount are present");

  for (const { prefix, source } of unsigned) {
    for (const suffix of SUFFIXES) {
      const url = `http://gw.example/${prefix.slice(1)}/${suffix}`;
      assert.equal(isOwnerProjectUrl(url), true, `${source} mounts ${prefix} unsigned — ${url} must be refused as an owner mount`);
    }
  }
  for (const { prefix, source } of signed) {
    for (const suffix of SUFFIXES) {
      const url = `http://gw.example/${prefix.slice(1)}/${suffix}`;
      assert.equal(isOwnerProjectUrl(url), false, `${source} mounts ${prefix} behind its own credential — ${url} must stay allowed`);
    }
  }

  // The drafting turn's door is not the operator's: its token opens exactly one draft.
  assert.equal(isOwnerProjectUrl("http://127.0.0.1:3001/mail-draft/mcp"), false);
  // The add-on broker door (/addon-bot/:id) is a bot door: its own path-scoped token, a signed `addon`
  // actor and a verified definition (servers/gateway/addon-broker/door.js), never an owner mount.
  for (const suffix of SUFFIXES) {
    assert.equal(isOwnerProjectUrl(`http://127.0.0.1:3001/addon-bot/notion/${suffix}`), false,
      `the add-on door is never classified as an owner mount (${suffix})`);
  }
  // A report pickup's door is the same kind: a per-turn token scoped to one report and one comment
  // batch, never the owner's. It is not mounted yet, so it is named here rather than derived.
  for (const suffix of SUFFIXES) {
    assert.equal(isOwnerProjectUrl(`http://127.0.0.1:3001/report-pickup/${suffix}`), false,
      `the pickup door is never classified as an owner mount (${suffix})`);
  }
});

test("the writer's own mounting of a disallowed url block still disables it", async () => {
  const { buildBotMcp } = await import("../scripts/pi-bots/mcp_writer.mjs");
  const blocks = {};
  for (const prefix of ["/sharing", "/projects"]) {
    blocks["gateway" + prefix] = { url: "http://192.0.2.10:3001" + prefix + "/mcp" };
  }
  const { json, servers, disabled } = buildBotMcp({ tools: { crow_mcp: Object.keys(blocks) } }, { mcpServers: blocks }, {});
  for (const name of Object.keys(blocks)) {
    assert.deepEqual(json.mcpServers[name], { disabled: true }, name);
    assert.ok(disabled.includes(name), name);
    assert.ok(!servers.includes(name), name);
  }
});

// /box-files is an OWNER mount. Its only credential is the owner's own UNSCOPED local token
// (servers/gateway/box-files/mcp.js boxFilesMountAuth), so a bot handed a url block here would read
// the account the owner connected with owner authority. The hidden boundary is gone: boot mounts it
// as a plain mountMcpServer line with its guard just before it (derived above), and the writer must
// refuse a bot url block whatever host the gateway is reached on.
test("box-files is an owner mount, on loopback and on a tailnet name", () => {
  assert.equal(isOwnerProjectUrl("http://127.0.0.1:3001/box-files/mcp"), true, "loopback mcp");
  for (const suffix of SUFFIXES) {
    assert.equal(isOwnerProjectUrl(`http://127.0.0.1:3001/box-files/${suffix}`), true, `loopback ${suffix}`);
    assert.equal(isOwnerProjectUrl(`https://crow.example.ts.net/box-files/${suffix}`), true, `tailnet ${suffix}`);
  }
});

// Box for bots (phase 3) adds a SECOND Box mount, and it is the opposite kind: /box-files-bot is the
// bot door (its own path-scoped token, a signed `box-files` actor and a verified definition carrying
// the owner's grant), derived above as a signed mount from the boot source. It is never an owner mount,
// so a bot handed a url block to it is NOT refused by this rule — the door's own guard is what decides.
test("the Box bot door is a signed bot mount, never an owner mount", () => {
  for (const suffix of SUFFIXES) {
    assert.equal(isOwnerProjectUrl(`http://127.0.0.1:3001/box-files-bot/${suffix}`), false, `loopback ${suffix}`);
    assert.equal(isOwnerProjectUrl(`https://crow.example.ts.net/box-files-bot/${suffix}`), false, `tailnet ${suffix}`);
  }
  const mounts = bootMounts();
  assert.ok(mounts.some((m) => m.prefix === "/box-files-bot" && m.signed), "boot mounts it behind a signed-actor guard");
  assert.ok(mounts.some((m) => m.prefix === "/box-files" && !m.signed), "/box-files itself stays the unsigned owner mount");
});