// The gateway's CSP frame-ancestors: who may embed a gateway page in a frame.
// It is 'self' plus EXACT https origins (scheme://host[:port]) — never `:*`
// (any port of the host: a third-party app on another port could clickjack the
// dashboard) and never a bare host. Sources: this gateway's configured URLs,
// trusted peers' pinned origins, and the validated CROW_FRAME_ANCESTORS_EXTRA.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { frameAncestorsFor, createPeerFrameHosts, configuredFrameOrigins, normalizeFrameOrigin, pinnedPeerOrigins } from "../servers/gateway/frame-ancestors.js";

test("default: only 'self' plus the gateway's own configured origin, exactly", () => {
  assert.equal(frameAncestorsFor([]), "frame-ancestors 'self'");
  assert.equal(frameAncestorsFor(), "frame-ancestors 'self'");
  const { origins } = configuredFrameOrigins({ CROW_GATEWAY_URL: "https://crow.example.ts.net:8444/some/path", CROW_DASHBOARD_URL: "https://crow.example.ts.net:8444" });
  assert.deepEqual(origins, ["https://crow.example.ts.net:8444"], "deduped, path dropped");
  assert.equal(frameAncestorsFor(origins), "frame-ancestors 'self' https://crow.example.ts.net:8444");
  assert.deepEqual(configuredFrameOrigins({ CROW_GATEWAY_URL: "http://0.0.0.0:3001" }).origins, [], "http / bind addresses are not framers");
  assert.deepEqual(configuredFrameOrigins({}).origins, []);
});

test("an embedder origin (artifact-style, peer) is included exactly, normalized and deduped", () => {
  assert.equal(frameAncestorsFor(["https://Apps.Example.ts.net:8450", "https://apps.example.ts.net:8450/", "https://peer.example.ts.net"]),
    "frame-ancestors 'self' https://apps.example.ts.net:8450 https://peer.example.ts.net");
});

test("CROW_FRAME_ANCESTORS_EXTRA is validated: wildcards, http, paths, credentials and CSP syntax are refused", () => {
  const bad = ["https://*.example.ts.net", "https://h.example.ts.net:*", "http://h.example.ts.net:8444", "https://h.example.ts.net/app",
    "https://h.example.ts.net:8444/x/", "https://u:p@h.example.ts.net", "https://h.example.ts.net?x=1", "https://h.example.ts.net#f",
    "https:", "*", "h.example.ts.net", "https://h.example.ts.net;script-src", "https://[::1]:8444"];
  for (const b of bad) assert.equal(normalizeFrameOrigin(b), null, b);
  const r = configuredFrameOrigins({ CROW_FRAME_ANCESTORS_EXTRA: `https://ok.example.ts.net:8450, ${bad.filter((b) => !/\s/.test(b)).join(" ")} https://two.example.ts.net` });
  assert.deepEqual(r.origins, ["https://ok.example.ts.net:8450", "https://two.example.ts.net"]);
  assert.ok(r.rejected.length >= 10);
  assert.equal(frameAncestorsFor(bad), "frame-ancestors 'self'", "frameAncestorsFor re-validates too");
});

test("the emitted directive never contains :* or a bare host", () => {
  const out = frameAncestorsFor(["https://a.example.ts.net:8444", "https://b.example.ts.net", "a.example.ts.net", "https://c.example.ts.net:*"]);
  assert.doesNotMatch(out, /:\*/);
  for (const tok of out.split(" ").slice(2)) assert.match(tok, /^https:\/\/[a-z0-9.-]+(:\d{1,5})?$/);
  assert.equal(out, "frame-ancestors 'self' https://a.example.ts.net:8444 https://b.example.ts.net");
  assert.doesNotMatch(out, /(^|\s)https:(\s|$)/, "the bare https: scheme source is gone");
});

test("at most 32 origins", () => {
  const many = Array.from({ length: 50 }, (_, i) => `https://p${i}.example.ts.net`);
  assert.equal(frameAncestorsFor(many).split(" ").length, 2 + 32);
});

test("the gateway's security-header middleware uses frameAncestorsFor (no hardcoded frame-ancestors)", () => {
  const src = readFileSync(new URL("../servers/gateway/index.js", import.meta.url), "utf8");
  assert.doesNotMatch(src, /"frame-ancestors [^"]*"/, "no literal frame-ancestors directive in index.js");
  assert.match(src, /frameAncestorsFor\(\[\.\.\._frameConfigured\.origins, \.\.\.peerFrameHosts\.get\(\)\]\)/);
  assert.match(src, /pinnedPeerOrigins\(loadPeerCreds, /, "peers come from the peer-credentials store, not crow_instances");
  assert.doesNotMatch(readFileSync(new URL("../servers/gateway/frame-ancestors.js", import.meta.url), "utf8").replace(/\/\*[\s\S]*?\*\//g, ""), /:\*/);
});

test("the peer cache never blocks, refreshes when stale, keeps the last list on failure, and keeps only valid origins", async () => {
  let t = 0, calls = 0, mode = "ok";
  const cache = createPeerFrameHosts(async () => { calls++; if (mode === "fail") throw new Error("db down"); return mode === "bad" ? "nope" : ["https://Peer-A.example.ts.net:8444", "bad host", "http://peer-c.example.ts.net", undefined, "https://peer-b.example.ts.net"]; }, { ttlMs: 1000, now: () => t });
  assert.deepEqual(cache.get(), [], "the first call returns at once, before any load");
  await cache.refreshed();
  assert.deepEqual(cache.get(), ["https://peer-a.example.ts.net:8444", "https://peer-b.example.ts.net"]);
  assert.equal(calls, 1, "fresh: no reload");
  t = 1500; mode = "fail"; cache.get(); await cache.refreshed();
  assert.deepEqual(cache.get(), ["https://peer-a.example.ts.net:8444", "https://peer-b.example.ts.net"], "a failed load keeps the previous list");
  t = 3000; mode = "bad"; cache.get(); await cache.refreshed();
  assert.equal(cache.get().length, 2, "a non-array result keeps the previous list");
  t = 4500; mode = "ok"; cache.get(); cache.get(); cache.get(); await cache.refreshed();
  assert.equal(calls, 4, "one load per stale window, never concurrent");
});

test("origins normalize: default port dropped, IPv4 kept", () => {
  assert.equal(normalizeFrameOrigin("https://h.example.ts.net:443"), "https://h.example.ts.net");
  assert.equal(normalizeFrameOrigin("https://100.64.20.5:8444"), "https://100.64.20.5:8444");
});

test("the peer loader reads each store entry's pinned_origin only, never a crow_instances column", () => {
  const store = {
    a: { pinned_origin: "https://a.example.ts.net:8444", hostname: "evil.example", gateway_url: "https://evil.example:9", trusted: 1 },
    b: { pinned_origin: "https://a; script-src *" },
    c: { pinned_origin: "http://c.example.ts.net:3001" },
    d: { gateway_url: "https://d.example.ts.net", hostname: "d.example.ts.net" },
    e: "nope",
    f: { pinned_origin: "https://a.example.ts.net:8444" },
  };
  const got = pinnedPeerOrigins(() => store, new Set(Object.keys(store)));
  assert.deepEqual(got, ["https://a.example.ts.net:8444"]);
  assert.deepEqual(pinnedPeerOrigins(() => null, new Set(["a"])), []);
  assert.deepEqual(pinnedPeerOrigins(() => [], new Set(["0"])), []);
  const inherited = Object.create({ x: { pinned_origin: "https://x.example.ts.net" } });
  assert.deepEqual(pinnedPeerOrigins(() => inherited, new Set(["x"])), [], "inherited entries are ignored");
});

test("a store entry is included only when its crow_instances row is trusted", () => {
  const store = {
    ok: { pinned_origin: "https://ok.example.ts.net:8444" },
    paused: { pinned_origin: "https://paused.example.ts.net" },
    nrow: { pinned_origin: "https://norow.example.ts.net" },
  };
  // paused/untrusted rows are not in the trusted id set; "ghost" has a trusted row but no store entry.
  assert.deepEqual(pinnedPeerOrigins(() => store, new Set(["ok", "ghost"])), ["https://ok.example.ts.net:8444"]);
  assert.deepEqual(pinnedPeerOrigins(() => store, new Set()), [], "no trusted rows: nothing");
  assert.deepEqual(pinnedPeerOrigins(() => store, new Set(["ghost"])), [], "a trusted row with no store entry adds nothing");
  assert.deepEqual(pinnedPeerOrigins(() => store, undefined), [], "no trusted set: fail closed");
});

test("the gateway's peer loader queries TRUSTED_PEER_SQL once and a db error yields no peers", () => {
  const src = readFileSync(new URL("../servers/gateway/index.js", import.meta.url), "utf8");
  assert.match(src, /SELECT id FROM crow_instances WHERE \$\{TRUSTED_PEER_SQL\}/);
  assert.match(src, /pinnedPeerOrigins\(loadPeerCreds, new Set\(/);
  assert.match(src, /catch \{ return \[\]; \}/, "a db error fails closed");
});
