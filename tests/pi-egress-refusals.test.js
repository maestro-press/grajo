// #73 step 3: every refusal the contained bot's relay writes says what was refused, why, and the next
// step (or that it is never allowed), in words the bot can pass on. The machine codes stay.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { connect } from "node:net";
import { createServer as createHttpServer } from "node:http";
import { mkdtempSync, rmSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startEgressRelay } from "../scripts/pi-bots/pi_egress.mjs";
import { loopbackErrorText } from "../servers/gateway/loopback-tool-mount.js";

const NO_LOCAL = { v4: [], v6: [], v4Failed: false, v6Failed: false };
const PUB = "93.184.216.34";
const scratch = realpathSync(mkdtempSync(join(tmpdir(), "crow-egress-refusals-")));
const closers = [];
after(async () => { for (const c of closers) await c(); rmSync(scratch, { recursive: true, force: true }); });

function talk(sockPath, first, { timeout = 3000 } = {}) {
  return new Promise((resolve) => {
    const c = connect(sockPath);
    let buf = "";
    const done = () => { try { c.destroy(); } catch {} resolve(buf); };
    c.on("connect", () => c.write(first));
    c.on("data", (d) => { buf += d.toString(); });
    c.on("error", done); c.on("close", done);
    setTimeout(done, timeout);
  });
}
let n = 0;
async function relay(opts) {
  const r = await startEgressRelay({ dir: join(scratch, "r" + (++n)), botId: "bot-x", log: () => {}, local: NO_LOCAL, ...opts });
  closers.push(() => r.close());
  return r;
}
function gateway() {
  return new Promise((resolve) => {
    const srv = createHttpServer((req, res) => { res.writeHead(200, { "content-length": 2 }); res.end("OK"); });
    srv.listen(0, "127.0.0.1", () => { closers.push(() => new Promise((r) => srv.close(() => r()))); resolve(srv.address().port); });
  });
}
const parse = (raw) => {
  const [head, ...rest] = raw.split("\r\n\r\n");
  const [status, ...lines] = head.split("\r\n");
  const headers = Object.fromEntries(lines.map((l) => [l.slice(0, l.indexOf(":")).toLowerCase(), l.slice(l.indexOf(":") + 1).trim()]));
  return { status, headers, body: rest.join("\r\n\r\n") };
};
const connectTo = (r, target) => talk(r.socketPath, `PROXY\nCONNECT ${target} HTTP/1.1\r\n\r\n`);

test("a host off the bot's egress list: the phrase and the body name the host and the owner's next step", async () => {
  const r = await relay({ lookup: async () => [{ address: PUB, family: 4 }], egressAllow: ["api.example.com"] });
  const out = parse(await connectTo(r, "other.example.com:443"));
  assert.match(out.status, /^HTTP\/1\.1 403 .*other\.example\.com.*egress list/);
  assert.match(out.body, /other\.example\.com is not on this bot's egress list/);
  assert.match(out.body, /Next: ask the owner to allow this site/);
  assert.equal(Number(out.headers["content-length"]), Buffer.byteLength(out.body));
});

test("a port other than 443: says only HTTPS on 443 is carried and that no bot setting changes it", async () => {
  const r = await relay({ lookup: async () => [{ address: PUB, family: 4 }], egressPorts: [443] });
  const out = parse(await connectTo(r, "a.example.com:22"));
  assert.match(out.status, /^HTTP\/1\.1 403 .*port 22/);
  assert.match(out.body, /only HTTPS on port 443/);
  assert.match(out.body, /No bot setting/);
});

test("every non-public address gets ONE generic text: the kind stays in the operator log, never in the bot's", async () => {
  const seen = new Set();
  const cases = [
    [{ lookup: async () => [{ address: "192.168.1.20", family: 4 }] }, "nas.home.arpa:443"],
    [{ lookup: async () => { throw new Error("no lookup for literals"); } }, "169.254.169.254:443"],
    [{ lookup: async () => { throw new Error("no lookup for literals"); } }, "127.0.0.1:443"],
    [{ lookup: async () => { throw new Error("no lookup for literals"); } }, "100.64.20.5:443"],
    [{ local: { v4: ["198.51.100.7/32"], v6: [], v4Failed: false, v6Failed: false },
      lookup: async () => [{ address: "198.51.100.7", family: 4 }] }, "own.example.com:443"],
  ];
  for (const [opts, target] of cases) {
    const logs = [];
    const r = await relay({ ...opts, log: (l) => logs.push(l) });
    const out = parse(await connectTo(r, target));
    const host = target.replace(/:443$/, "");
    assert.match(out.status, /^HTTP\/1\.1 403 /, target);
    assert.match(out.body, /resolves to a non-public address/, target);
    assert.match(out.body, /never allowed.*Next: use Crow's own tools/, target);
    assert.doesNotMatch(out.status + out.body, /private|loopback|metadata|tailnet|CGNAT|this Crow host|own network|operator|link-local/i, target);
    seen.add((out.status + out.body).split(host).join("<host>").replace(/Content-Length: \d+/, ""));
    assert.ok(logs.some((l) => /deny/.test(l) && !/non-public/.test(l)), "the operator log keeps the detailed reason: " + target);
  }
  assert.equal(seen.size, 1, "one text for every kind, once the host is set aside");
});

test("a name that does not resolve: 502 that says so", async () => {
  const r = await relay({ lookup: async () => { throw new Error("ENOTFOUND"); } });
  const out = parse(await connectTo(r, "nope.example.com:443"));
  assert.match(out.status, /^HTTP\/1\.1 502 /);
  assert.match(out.body, /nope\.example\.com does not resolve/);
});

test("plain http:// through the proxy: 405 that says to use https://", async () => {
  const r = await relay({ lookup: async () => [{ address: PUB, family: 4 }] });
  const out = parse(await talk(r.socketPath, "PROXY\nGET http://a.example.com/ HTTP/1.1\r\n\r\n"));
  assert.match(out.status, /^HTTP\/1\.1 405 /);
  assert.match(out.body, /Plain HTTP is not relayed/);
  assert.match(out.body, /Next: use the https:\/\/ address/);
});

test("the gateway doors: not-a-door and upgrades keep their code and gain a message", async () => {
  const gw = await gateway();
  const r = await relay({ gatewayPort: gw });
  const nd = parse(await talk(r.socketPath, `PORT ${gw}\nGET /internal/actor-sign HTTP/1.1\r\nHost: x\r\n\r\n`));
  assert.match(nd.status, /^HTTP\/1\.1 403/);
  const j = JSON.parse(nd.body);
  assert.equal(j.error, "forbidden", "the code stays");
  assert.match(j.message, /\/internal\/actor-sign is not one of Crow's bot doors/);
  assert.match(j.message, /Next: use the Crow tool/);
  const up = parse(await talk(r.socketPath, `PORT ${gw}\nGET /llm/v1/models HTTP/1.1\r\nHost: x\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n`));
  assert.match(up.status, /^HTTP\/1\.1 403/);
  const text = up.headers["content-type"]?.includes("json") ? JSON.parse(up.body).message : up.body;
  assert.match(text, /WebSocket upgrades .* not relayed.*never allowed/);
});

test("the relay's upstream cap: 503 that says to wait for requests in flight", async () => {
  const gw = await gateway();
  const r = await relay({ gatewayPort: gw, maxUpstream: 0 });
  const out = parse(await talk(r.socketPath, `PORT ${gw}\nGET /llm/v1/models HTTP/1.1\r\nHost: x\r\n\r\n`));
  assert.match(out.status, /^HTTP\/1\.1 503/);
  const j = JSON.parse(out.body);
  assert.equal(j.error, "unavailable");
  assert.match(j.message, /requests in flight.*Next: wait/);
});

test("a relay that cannot read its own view refuses, and says it is a host fault, not 'never allowed'", async () => {
  const r = await relay({ local: { v4: [], v6: [], v4Failed: true, v6Failed: true },
    lookup: async () => [{ address: PUB, family: 4 }] });
  const out = parse(await connectTo(r, "a.example.com:443"));
  assert.match(out.status, /^HTTP\/1\.1 403 /);
  assert.match(out.body, /could not check where a\.example\.com points/);
  assert.match(out.body, /fault on the Crow host/);
  assert.doesNotMatch(out.body, /never allowed/);
});

test("a report step's relay names the report's approved hosts, not a bot setting it does not have", async () => {
  const r = await relay({ lookup: async () => [{ address: PUB, family: 4 }], egressAllow: ["api.example.com"], refusalContext: "report-step" });
  const out = parse(await connectTo(r, "other.example.com:443"));
  assert.match(out.status, /^HTTP\/1\.1 403 /);
  assert.match(out.body, /other\.example\.com is not one of this report's approved hosts.*Next: ask the owner to approve the host for this report/);
  assert.doesNotMatch(out.body, /permission_policy|this bot/);
});

test("while the relay's view is broken, a non-public address still gets the generic non-public text", async () => {
  const r = await relay({ local: { v4: [], v6: [], v4Failed: true, v6Failed: true },
    lookup: async () => [{ address: "192.168.1.20", family: 4 }] });
  const out = parse(await connectTo(r, "nas.home.arpa:443"));
  assert.match(out.body, /resolves to a non-public address/);
  assert.equal(Number(out.headers["content-length"]), Buffer.byteLength(out.body));
});

// #219: an IP literal whose address is not public can never be reached by listing it — the address check
// refuses it whatever the egress list says — so it gets the relay's ONE non-public-address text, and is never
// told to add the address to a list that cannot help it.
test("#219: a non-public IP literal gets the non-public text, not the 'add it to the egress list' advice", async () => {
  for (const target of ["192.168.1.20:443", "[::ffff:192.168.1.20]:443"]) {
    const r = await relay({ lookup: async () => [], egressAllow: ["api.example.com"] });
    const out = parse(await connectTo(r, target));
    assert.match(out.status, /^HTTP\/1\.1 403 /, target);
    assert.match(out.body, /resolves to a non-public address/, target);
    assert.doesNotMatch(out.body, /egress/, target);
    assert.doesNotMatch(out.body, /permission_policy/, target);
    assert.equal(Number(out.headers["content-length"]), Buffer.byteLength(out.body), target);
  }
});

// #219: a bot editing its own definition only breaks its MAC, so the bot-facing text names no definition field:
// "ask the owner to allow this site" is the whole next step.
test("#219: an unlisted public host's text names no definition field", async () => {
  const r = await relay({ lookup: async () => [{ address: PUB, family: 4 }], egressAllow: ["api.example.com"] });
  const out = parse(await connectTo(r, "other.example.com:443"));
  assert.doesNotMatch(out.status + out.body, /permission_policy/);
  assert.match(out.body, /Next: ask the owner to allow this site\./);
});

// #219 round 3: an unlisted IP literal is judged on the ADDRESS ALONE. Judging it against the LIVE own-host view
// or the operator deny list made a narrowed egress list an oracle: a bot with no listed host could CONNECT to
// arbitrary public literals and learn, from which of the two texts came back, this box's own public address, the
// networks it is attached to and the ranges the operator refuses. What the address itself shows still gets the
// ONE non-public text; everything else unlisted is "not on this bot's egress list".
const OWN = "93.184.216.34";
const NON_PUBLIC_TEXT = /resolves to a non-public address/;
const NOT_LISTED_TEXT = /is not on this bot's egress list/;

test("#219: an unlisted literal that is one of this box's OWN addresses gets the not-listed text, never the non-public one", async () => {
  for (const own of [
    { label: "kernel LOCAL table", opts: { local: { v4: [OWN + "/32"], v6: [], v4Failed: false, v6Failed: false } } },
    { label: "hostAddrs seam", opts: { hostAddrs: [OWN] } },
  ]) {
    const logs = [];
    const r = await relay({ ...own.opts, lookup: async () => [], egressAllow: ["api.example.com"], log: (l) => logs.push(l) });
    const out = parse(await connectTo(r, `${OWN}:443`));
    assert.match(out.status, /^HTTP\/1\.1 403 /, own.label);
    assert.match(out.body, NOT_LISTED_TEXT, own.label);
    assert.doesNotMatch(out.body, NON_PUBLIC_TEXT, own.label + ": the live own-host view is no oracle");
    assert.doesNotMatch(out.body, /this host|own network/, own.label);
    assert.match(out.body, /Next: ask the owner to allow this site\./, own.label);
    assert.equal(Number(out.headers["content-length"]), Buffer.byteLength(out.body), own.label);
    assert.ok(logs.some((l) => l.includes(`deny ${OWN}:443 (host not in the bot's egress list)`)), own.label + ": logged as unlisted");
    assert.ok(!logs.some((l) => /\(this host\)/.test(l)), own.label + ": the live view is not consulted at all");
  }
});

test("#219: an unlisted literal inside an operator deny-net gets the not-listed text, never the non-public one", async () => {
  const logs = [];
  const r = await relay({ denyNets: ["93.184.216.0/24"], lookup: async () => [], egressAllow: ["api.example.com"], log: (l) => logs.push(l) });
  const out = parse(await connectTo(r, `${OWN}:443`));
  assert.match(out.status, /^HTTP\/1\.1 403 /);
  assert.match(out.body, NOT_LISTED_TEXT);
  assert.doesNotMatch(out.body, NON_PUBLIC_TEXT, "the operator deny list is no oracle");
  assert.doesNotMatch(out.body, /operator|deny list|denied/i);
  assert.equal(Number(out.headers["content-length"]), Buffer.byteLength(out.body));
  assert.ok(!logs.some((l) => /operator-denied/.test(l)), "the deny list is not consulted at all on this branch");
});

test("#219: an unlisted literal whose ADDRESS shows its own class keeps the ONE non-public text", async () => {
  const r = await relay({ lookup: async () => [], egressAllow: ["api.example.com"] });
  for (const target of ["192.168.1.20:443", "127.0.0.1:443", "169.254.169.254:443", "[::ffff:192.168.1.20]:443"]) {
    const out = parse(await connectTo(r, target));
    assert.match(out.status, /^HTTP\/1\.1 403 /, target);
    assert.match(out.body, NON_PUBLIC_TEXT, target);
    assert.match(out.body, /never allowed.*Next: use Crow's own tools/, target);
    assert.doesNotMatch(out.body, NOT_LISTED_TEXT, target);
  }
});

test("#219: a LISTED literal that is one of this box's own addresses is still refused by the address check", async () => {
  const r = await relay({ local: { v4: [OWN + "/32"], v6: [], v4Failed: false, v6Failed: false },
    lookup: async () => [], egressAllow: [OWN] });
  const out = parse(await connectTo(r, `${OWN}:443`));
  assert.match(out.status, /^HTTP\/1\.1 403 /);
  assert.match(out.body, NON_PUBLIC_TEXT, "the listed path keeps its own-host check");
  assert.doesNotMatch(out.body, NOT_LISTED_TEXT);
});

// #219 (item 2): the bot-facing not_selected text reaches the BOT on a stranger's turn, so its next step is the
// same as not_owner_turn's and it names no Bot Builder screen: a bot cannot open one, and naming it teaches
// whoever can steer the bot where the wall is. The "why" sentence stays.
test("#219: the bot-facing not_selected text names no Bot Builder screen (EN + ES)", () => {
  const T = { tool: "crow_notes_search" };
  const en = loopbackErrorText("not_selected", T);
  assert.match(en, /^Tool refused: this bot is not set up to use crow_notes_search\./);
  assert.match(en, /Next: tell the user this needs the owner\.$/);
  assert.doesNotMatch(en, /Bot Builder/i);
  assert.doesNotMatch(en, /Abilities/);
  const es = loopbackErrorText("not_selected", { ...T, lang: "es" });
  assert.match(es, /^Herramienta rechazada: este bot no está configurado para usar crow_notes_search\./);
  assert.match(es, /Siguiente: dile al usuario que esto necesita al propietario\.$/);
  assert.doesNotMatch(es, /Constructor de bots/i);
  assert.doesNotMatch(es, /Capacidades/);
});
