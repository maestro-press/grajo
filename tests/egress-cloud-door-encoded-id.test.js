/**
 * Backlog 140: a contained bot reaches its cloud door when the provider id
 * needs encoding.
 *
 * The consent'd cloud door a contained bot is given is
 * `http://127.0.0.1:<port>/llm/c/<encodeURIComponent(providerId)>/v1`
 * (servers/gateway/models/door.js cloudDoorUrl), and a real provider id can
 * carry a space. The egress relay refused ANY percent-escape in a door target,
 * so the bot's only model on that row answered `deny POST
 * /llm/c/Qwen%20Cloud/v1/chat/completions (not a door)` and it got no model at
 * all. R1 admits exactly the canonical encoding of the cloud door's provider
 * segment and nothing else.
 *
 * These tests go through the REAL relay (its unix socket, the `PORT` line, the
 * relay mark) against a stub gateway that mounts the gateway's OWN cloud route
 * pattern, read out of servers/gateway/routes/llm-router.js, so "what the
 * gateway sees" includes the provider param Express decodes.
 */
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { createServer as createHttpServer, request as httpRequest } from "node:http";
import { connect } from "node:net";
import { mkdtempSync, rmSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import express from "express";

import { startEgressRelay, cloudDoorSegmentOk, cloudDoorTargetOk } from "../scripts/pi-bots/pi_egress.mjs";
import { RELAY_SOURCE_V4 } from "../servers/shared/bot-doors.js";

/** An own-host view with no addresses (the same seam the egress tests pin). */
const NO_LOCAL = { v4: [], v6: [], v4Failed: false, v6Failed: false };

/** The gateway's cloud route, taken from the gateway itself. */
const ROUTER_SRC = readFileSync(new URL("../servers/gateway/routes/llm-router.js", import.meta.url), "utf8");
const CLOUD_ROUTE = (/router\.post\("(\/llm\/c\/:provider\/v1\/\*)"\s*,/.exec(ROUTER_SRC) || [])[1] || null;

const scratch = mkdtempSync(join(tmpdir(), "crow-cloud-door-enc-"));
const closers = [];
after(async () => { for (const c of closers) await c(); rmSync(scratch, { recursive: true, force: true }); });

/** What the stub gateway saw: one entry per request that reached it. */
let seen = [];
let gatewayPort = 0;
let relayN = 0;

before(async () => {
  const app = express();
  app.use(express.json());
  // The gateway's own route pattern: if it changes shape, this stub changes with
  // it and the dedicated route test below says so.
  app.post(CLOUD_ROUTE || "/llm/c/:provider/v1/*", (req, res) => {
    seen.push({
      method: req.method,
      // What the router was handed: the target the relay forwarded, still encoded.
      url: req.originalUrl,
      // What Express decoded out of it.
      provider: req.params.provider,
      rest: req.params[0],
      remote: req.socket.remoteAddress,
    });
    const payload = JSON.stringify({ ok: true, provider: req.params.provider });
    res.writeHead(200, { "content-type": "application/json", "content-length": Buffer.byteLength(payload) });
    res.end(payload);
  });
  const srv = createHttpServer(app);
  await new Promise((r) => srv.listen(0, "127.0.0.1", r));
  gatewayPort = srv.address().port;
  closers.push(() => new Promise((r) => { srv.closeAllConnections?.(); srv.close(() => r()); }));
});

async function relay() {
  const logs = [];
  const r = await startEgressRelay({
    dir: join(scratch, "r" + (++relayN)), botId: "bot-x", gatewayPort,
    log: (l) => logs.push(l), local: NO_LOCAL,
  });
  closers.push(() => r.close());
  return { r, logs };
}

/**
 * One request through the relay on a fresh connection: the `PORT` line, then raw
 * HTTP. Resolved as soon as one full response (by Content-Length) is read, the
 * way the existing egress tests read a door answer.
 */
function relayRequest(sockPath, port, method, target, body = null) {
  const payload = body === null ? null : (typeof body === "string" ? body : JSON.stringify(body));
  const head = `${method} ${target} HTTP/1.1\r\nHost: 127.0.0.1\r\n`
    + (payload === null ? "" : `Content-Type: application/json\r\nContent-Length: ${Buffer.byteLength(payload)}\r\n`)
    + "\r\n";
  return new Promise((resolve) => {
    const c = connect(sockPath);
    let buf = Buffer.alloc(0);
    let done = false;
    const finish = (how) => {
      if (done) return;
      done = true;
      try { c.destroy(); } catch {}
      const end = buf.indexOf("\r\n\r\n");
      const headText = end < 0 ? buf.toString("latin1") : buf.subarray(0, end).toString("latin1");
      const m = /^HTTP\/1\.[01] (\d{3})/.exec(headText);
      const text = end < 0 ? "" : buf.subarray(end + 4).toString("utf8");
      resolve({ status: m ? Number(m[1]) : 0, head: headText, body: text, how, json: () => JSON.parse(text) });
    };
    c.on("connect", () => {
      c.write(`PORT ${port}\n`);
      c.write(head + (payload === null ? "" : payload));
    });
    c.on("data", (d) => {
      buf = Buffer.concat([buf, d]);
      const end = buf.indexOf("\r\n\r\n");
      if (end < 0) return;
      const headText = buf.subarray(0, end).toString("latin1");
      if (!/^HTTP\/1\.[01] \d{3}/.test(headText)) return finish("unparsable");
      const cl = (/\r\ncontent-length:\s*(\d+)/i.exec("\r\n" + headText) || [])[1];
      if (cl === undefined) return; // no framing: wait for the close
      if (buf.length >= end + 4 + Number(cl)) finish("complete");
    });
    c.on("end", () => finish("end"));
    c.on("close", () => finish("close"));
    c.on("error", () => finish("error"));
    const t = setTimeout(() => finish("timeout"), 5000);
    if (t.unref) t.unref();
  });
}

/** The same request straight at the stub gateway (no relay): the decode proof. */
function direct(method, target, body = null) {
  const payload = body === null ? null : JSON.stringify(body);
  return new Promise((resolve, reject) => {
    const req = httpRequest({
      host: "127.0.0.1", port: gatewayPort, method, path: target,
      headers: payload === null ? {} : { "content-type": "application/json", "content-length": Buffer.byteLength(payload) },
    }, (res) => {
      const parts = [];
      res.on("data", (d) => { parts.push(d); });
      res.on("end", () => { const b = Buffer.concat(parts).toString(); resolve({ status: res.statusCode, body: b, json: () => JSON.parse(b) }); });
    });
    req.on("error", reject);
    req.end(payload === null ? undefined : payload);
  });
}

// ---------------------------------------------------------------- the helper

test("cloudDoorSegmentOk: the canonical encoding of a plain id is accepted", () => {
  for (const seg of [
    "qwen-cloud",                 // a plain slug, the shape every door has today
    "Qwen%20Cloud",               // the live provider id (a space)
    "Qwen%20cloud%20",            // canonical: encodeURIComponent("Qwen cloud ") is exactly this
    "Qwen_Cloud",                 // unreserved characters stay literal
    "a",
    "%E2%9C%93",                  // a non-ASCII id, canonically encoded
    "%F0%9F%98%80",               // an astral character (two code units)
    "a".repeat(200),              // the length cap itself
    encodeURIComponent("Ünïcode Provider"),
  ]) {
    assert.equal(cloudDoorSegmentOk(seg), true, seg);
  }
});

test("cloudDoorSegmentOk: every other spelling, shape and size is refused", () => {
  for (const seg of [
    "",                           // empty
    ".", "..",                    // a dot segment
    "%2e", "%2E%2E",              // an encoded dot / dot-dot
    "Qwen%2FCloud", "qwen%2fcloud", // an encoded slash, either hex case
    "Qwen%2520Cloud",             // double encoding (decodes to "%20", which carries '%')
    "qwen%20cloud%0a", "%00", "qwen%20cloud%09", // a control character once decoded
    "qwen\ncloud", "qwen\x00cloud", "qwen\x7fcloud", // a raw control character in the segment
    "a%5Cb",                      // a backslash
    "a%3Fb", "a%23b",             // '?' and '#'
    "qwen%2Dcloud",               // non-canonical: '-' is never escaped by encodeURIComponent
    "%7e",                        // non-canonical: '~' is never escaped either
    "qwen%20cloud%2e",            // non-canonical: '.' is never escaped
    "Qwen Cloud",                 // a raw space (never present in an origin-form target)
    "a".repeat(201),              // one character past the cap
    "a".repeat(1201),             // past the longest canonical encoding of a 200-character id
    "%zz", "%E0%A4%A",            // not a decodable escape
    null, undefined, 42, [],      // not a string
  ]) {
    assert.equal(cloudDoorSegmentOk(seg), false, JSON.stringify(seg));
  }
});

test("cloudDoorTargetOk: only the cloud door's provider segment may hold an escape", () => {
  for (const target of [
    "/llm/c/Qwen%20Cloud/v1/chat/completions",
    "/llm/c/qwen-cloud/v1/chat/completions",
    "/llm/c/Qwen%20Cloud/v1/embeddings?x=1",   // the query is not part of the rest and carries no '%'
    "/llm/c/Qwen%20cloud%20/v1/chat/completions", // canonical, so admitted (a distinct id: "Qwen cloud ")
  ]) {
    assert.equal(cloudDoorTargetOk(target), true, target);
  }
  for (const target of [
    "/llm/c/Qwen%20Cloud",                          // no rest at all
    "/llm/c//Qwen%20Cloud/v1/chat/completions",     // a second slash
    "/llm/c/Qwen%20Cloud/../v1/chat/completions",   // a dot-dot segment
    "/llm/c/Qwen%2FCloud/v1/chat/completions",      // an encoded slash in the segment
    "/llm/c/%2e%2e/v1/chat/completions",            // an encoded dot-dot
    "/llm/c/Qwen%2520Cloud/v1/chat/completions",    // double encoding
    "/llm/c/qwen%20cloud%0a/v1/chat/completions",   // a control character
    "/llm/c/qwen%2Dcloud/v1/chat/completions",      // a non-canonical escape
    "/llm/c/Qwen%20Cloud/v1/chat%2Fcompletions",    // a '%' in the rest
    "/llm/c/Qwen%20Cloud/v1/chat/completions?y=%20", // a '%' in the query
    "/llm/c/qwen%20cloud/v1/a\nb",                  // a control character anywhere in the target
    "/llm/v1/chat%2Fcompletions",                   // another door family
    "/llm/p/a%20b/v1/chat/completions",             // the provider door (never encoded by cloudDoorUrl)
    "//llm/c/Qwen%20Cloud/v1/chat/completions",     // not origin-form
    "http://127.0.0.1:3001/llm/c/Qwen%20Cloud/v1/chat/completions", // absolute form
  ]) {
    assert.equal(cloudDoorTargetOk(target), false, target);
  }
});

// -------------------------------------------------- the gateway's own route

test("the gateway still mounts /llm/c/:provider/v1/*, and Express decodes the provider param", async () => {
  assert.equal(CLOUD_ROUTE, "/llm/c/:provider/v1/*", "servers/gateway/routes/llm-router.js must still mount this route");
  seen = [];
  const r = await direct("POST", "/llm/c/Qwen%20Cloud/v1/chat/completions", { model: "qwen-max", messages: [] });
  assert.equal(r.status, 200);
  assert.equal(seen.length, 1);
  assert.equal(seen[0].provider, "Qwen Cloud", "req.params.provider is the DECODED id the door looks its row up by");
  assert.equal(seen[0].rest, "chat/completions");
  assert.equal(seen[0].url, "/llm/c/Qwen%20Cloud/v1/chat/completions", "the router is handed the encoded target");
});

// ---------------------------------------------------------------- the relay

test("the relay forwards the cloud door with an encoded provider id; the gateway sees 'Qwen Cloud'", async () => {
  seen = [];
  const { r, logs } = await relay();
  const res = await relayRequest(r.socketPath, gatewayPort, "POST", "/llm/c/Qwen%20Cloud/v1/chat/completions",
    { model: "qwen-max", messages: [{ role: "user", content: "hi" }] });
  assert.equal(res.status, 200, res.body);
  assert.equal(res.json().provider, "Qwen Cloud");
  assert.equal(seen.length, 1, "the request reached the gateway once");
  assert.equal(seen[0].provider, "Qwen Cloud");
  assert.equal(seen[0].rest, "chat/completions");
  assert.equal(seen[0].url, "/llm/c/Qwen%20Cloud/v1/chat/completions", "the relay forwards the target as the bot wrote it");
  assert.equal(seen[0].remote, RELAY_SOURCE_V4, "…from the relay mark, as every door request");
  assert.deepEqual(logs.filter((l) => /deny/.test(l)), [], "a forwarded request is not a denial");
});

test("a plain provider id on the same route still forwards (the control)", async () => {
  seen = [];
  const { r, logs } = await relay();
  const res = await relayRequest(r.socketPath, gatewayPort, "POST", "/llm/c/qwen-cloud/v1/chat/completions", { messages: [] });
  assert.equal(res.status, 200, res.body);
  assert.equal(seen.length, 1);
  assert.equal(seen[0].provider, "qwen-cloud");
  assert.deepEqual(logs.filter((l) => /deny/.test(l)), []);
});

test("a canonical provider segment that is simply unusual is forwarded too", async () => {
  // Stated on purpose: `/llm/c/Qwen%20cloud%20/…` decodes to "Qwen cloud " and
  // `encodeURIComponent("Qwen cloud ") === "Qwen%20cloud%20"`, so it IS canonical
  // and the rule admits it — it names a different provider row, not a bypass.
  // The spellings refused below are the non-canonical ones.
  seen = [];
  const { r } = await relay();
  const res = await relayRequest(r.socketPath, gatewayPort, "POST", "/llm/c/Qwen%20cloud%20/v1/chat/completions", { messages: [] });
  assert.equal(res.status, 200, res.body);
  assert.equal(seen.length, 1);
  assert.equal(seen[0].provider, "Qwen cloud ");
});

test("every escape the rule does not admit is refused, and nothing reaches the gateway", async () => {
  const cases = [
    ["an encoded slash", "/llm/c/Qwen%2FCloud/v1/chat/completions"],
    ["a lower-case encoded slash", "/llm/c/Qwen%2fCloud/v1/chat/completions"],
    ["an encoded dot-dot", "/llm/c/%2e%2e/v1/chat/completions"],
    ["double encoding", "/llm/c/Qwen%2520Cloud/v1/chat/completions"],
    ["a decoded control character", "/llm/c/qwen%20cloud%0a/v1/chat/completions"],
    ["an encoded NUL", "/llm/c/qwen%00cloud/v1/chat/completions"],
    ["a '%' in the rest", "/llm/c/Qwen%20Cloud/v1/chat%2Fcompletions"],
    ["a non-canonical escape of an unreserved character", "/llm/c/qwen%2Dcloud/v1/chat/completions"],
    ["a '%' in another bot door", "/llm/v1/chat%2Fcompletions"],
    ["a '%' in the provider door", "/llm/p/a%20b/v1/chat/completions"],
    ["a '%' in the reports door", "/reports/mcp%2Fx"],
  ];
  seen = [];
  const { r, logs } = await relay();
  for (const [why, target] of cases) {
    const res = await relayRequest(r.socketPath, gatewayPort, "POST", target, { messages: [] });
    assert.equal(res.status, 403, `${why} (${target}) must be refused: ${res.body}`);
    assert.match(res.head, /connection: close/i, why);
  }
  assert.equal(seen.length, 0, "the gateway never saw any of them");
  assert.ok(logs.some((l) => /deny POST \/llm\/c\/Qwen%2FCloud\/v1\/chat\/completions \(not a door\)$/.test(l)),
    "the refusal is logged as a non-door, one line per path:\n" + logs.join("\n"));
});

test("a refused encoded target cannot carry a second request behind it", async () => {
  seen = [];
  const { r } = await relay();
  // Both in ONE write: the refused target closes the connection, so the second
  // request is never judged, let alone forwarded — nothing rides past a refusal.
  const c = connect(r.socketPath);
  const out = await new Promise((resolve) => {
    let buf = "";
    c.on("connect", () => c.write(`PORT ${gatewayPort}\n`
      + "POST /llm/c/Qwen%2FCloud/v1/chat/completions HTTP/1.1\r\nHost: 127.0.0.1\r\nContent-Length: 2\r\n\r\n{}"
      + "POST /llm/c/Qwen%20Cloud/v1/chat/completions HTTP/1.1\r\nHost: 127.0.0.1\r\nContent-Length: 2\r\n\r\n{}"));
    c.on("data", (d) => { buf += d.toString("latin1"); });
    c.on("close", () => resolve(buf));
    c.on("error", () => resolve(buf));
    const t = setTimeout(() => { try { c.destroy(); } catch {} resolve(buf); }, 5000);
    if (t.unref) t.unref();
  });
  assert.match(out, /^HTTP\/1\.1 403/m, out);
  assert.equal((out.match(/^HTTP\/1\.[01] \d{3}/gm) || []).length, 1, "one answer, on the refused request: " + out);
  assert.equal(seen.length, 0, "the smuggled cloud-door request never reached the gateway");
  // A fresh connection is still served: the refusal is per-request, not a state
  // the relay keeps.
  const res = await relayRequest(r.socketPath, gatewayPort, "POST", "/llm/c/Qwen%20Cloud/v1/chat/completions", { messages: [] });
  assert.equal(res.status, 200, res.body);
  assert.equal(seen.length, 1);
  assert.equal(seen[0].provider, "Qwen Cloud");
});

// ------------------------------- invisible characters and separators (R2) ----
//
// Every one of these decodes to a character that is CANONICAL once encoded, so
// the canonical-encoding rule alone admitted it: `decodeURIComponent(seg)` has
// no `/`, `\`, `%`, `?`, `#` or control character, and `encodeURIComponent` of
// the decoded id is the segment itself. Each is also invisible or breaks a line,
// so an id a human reads as one provider row could name another, or a log line
// could be split in two. R2 refuses them by Unicode class: `\p{Cf}` (format
// characters), `\p{Zl}`/`\p{Zp}` (line and paragraph separators) and `\p{Cc}`
// (control, already refused before).

/** [why, encoded segment] for the characters the provider segment must refuse. */
const INVISIBLE_SEGMENTS = [
  ["RLO, U+202E (a \\p{Cf} bidi override, the file name trick)", "Qwen%E2%80%AECloud"],
  ["LS, U+2028 (a \\p{Zl} line separator)", "Qwen%E2%80%A8Cloud"],
  ["PS, U+2029 (a \\p{Zp} paragraph separator)", "Qwen%E2%80%A9Cloud"],
  ["ZWSP, U+200B (a \\p{Cf} zero width space)", "Qwen%E2%80%8BCloud"],
  ["BOM, U+FEFF (a \\p{Cf} zero width no-break space)", "%EF%BB%BFQwen"],
  ["LRM, U+200E (a \\p{Cf} left-to-right mark)", "Qwen%E2%80%8ECloud"],
  ["LRI, U+2066 (a \\p{Cf} bidi isolate)", "Qwen%E2%81%A6Cloud"],
  ["PDI, U+2069 (a \\p{Cf} bidi isolate terminator)", "Qwen%E2%81%A9Cloud"],
  ["SHY, U+00AD (a \\p{Cf} soft hyphen)", "Qwen%C2%ADCloud"],
  ["a \\p{Cf} character alone", "%E2%80%AE"],
];

test("cloudDoorSegmentOk: an invisible character or a separator is refused even though it encodes canonically", () => {
  for (const [why, seg] of INVISIBLE_SEGMENTS) {
    const decoded = decodeURIComponent(seg);
    // The premise, stated so a later refactor cannot quietly weaken the case:
    // the canonical rule on its own lets this segment through.
    assert.equal(encodeURIComponent(decoded), seg, `${why}: ${seg} is the canonical encoding of its id`);
    // eslint-disable-next-line no-control-regex
    assert.equal(/[/\\%?#\u0000-\u001f\u007f-\u009f]/.test(decoded), false, `${why}: not the control rule`);
    assert.equal(cloudDoorSegmentOk(seg), false, `${why} (${seg}) must be refused`);
  }
  // A plain space is none of those classes, so the live provider id is still a
  // door: this is the line R2 must not move.
  assert.equal(cloudDoorSegmentOk("Qwen%20Cloud"), true);
  assert.equal(cloudDoorSegmentOk(encodeURIComponent("Qwen Cloud")), true);
  assert.equal(cloudDoorSegmentOk(encodeURIComponent("Qwen  Cloud")), true, "two spaces are still two spaces");
  assert.equal(cloudDoorSegmentOk(encodeURIComponent("Qwen Tábua Cloud")), true, "letters, accents and spaces stay allowed");
});

test("cloudDoorTargetOk: a target whose provider segment hides such a character is not a door", () => {
  for (const [why, seg] of INVISIBLE_SEGMENTS) {
    const target = `/llm/c/${seg}/v1/chat/completions`;
    assert.equal(cloudDoorTargetOk(target), false, `${why} (${target}) must be refused`);
  }
  assert.equal(cloudDoorTargetOk("/llm/c/Qwen%20Cloud/v1/chat/completions"), true, "the space id is unchanged");
});

test("the relay refuses an invisible provider id and never forwards it; 'Qwen Cloud' still goes through", async () => {
  seen = [];
  const { r, logs } = await relay();
  for (const [why, seg] of INVISIBLE_SEGMENTS) {
    const res = await relayRequest(r.socketPath, gatewayPort, "POST", `/llm/c/${seg}/v1/chat/completions`, { messages: [] });
    assert.equal(res.status, 403, `${why} (${seg}) must be refused through the relay: ${res.body}`);
    assert.match(res.head, /connection: close/i, why);
  }
  assert.equal(seen.length, 0, "the gateway never saw any of them");
  // The RLO one is logged as a non-door, like every other refused escape, and the
  // log line holds the escape sequence, never the decoded character.
  assert.ok(logs.some((l) => /deny POST \/llm\/c\/Qwen%E2%80%AECloud\/v1\/chat\/completions \(not a door\)$/.test(l)),
    "the refusal is logged as a non-door:\n" + logs.join("\n"));
  assert.deepEqual(logs.filter((l) => /[\p{Cf}\p{Zl}\p{Zp}]/u.test(l)), [],
    "no log line carries the raw invisible character");

  // The control: the same relay, same connection shape, the plain space id.
  const ok = await relayRequest(r.socketPath, gatewayPort, "POST", "/llm/c/Qwen%20Cloud/v1/chat/completions", { messages: [] });
  assert.equal(ok.status, 200, ok.body);
  assert.equal(seen.length, 1, "exactly the space id reached the gateway");
  assert.equal(seen[0].provider, "Qwen Cloud");
  assert.equal(seen[0].url, "/llm/c/Qwen%20Cloud/v1/chat/completions");
});