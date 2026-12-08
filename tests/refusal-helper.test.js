import { test } from "node:test";
import assert from "node:assert/strict";
import { refusal, refusalPhrase } from "../servers/shared/refusal.js";

test("refusal(): what, why, then the next step", () => {
  assert.equal(
    refusal({ what: "Write refused", why: "/etc is outside this bot's folders", next: "save it inside its workspace." }),
    "Write refused: /etc is outside this bot's folders. Next: save it inside its workspace.",
  );
});

test("refusal(): never says so plainly, and may still point somewhere", () => {
  assert.equal(
    refusal({ what: "Request refused", why: "upgrades are not relayed", never: true }),
    "Request refused: upgrades are not relayed. This is never allowed.",
  );
  assert.equal(
    refusal({ what: "Request refused", why: "x is private", never: true, next: "use Crow's own tools." }),
    "Request refused: x is private. This is never allowed. Next: use Crow's own tools.",
  );
});

test("refusal(): one line whatever the inputs hold, and never empty of why", () => {
  const out = refusal({ what: "Refused\r\nX-Evil: 1", why: "a\nb\u0000c", next: "d\re." });
  assert.doesNotMatch(out, /[\r\n\u0000]/);
  assert.equal(out, "Refused X-Evil: 1: a b c. Next: d e.");
  assert.throws(() => refusal({ what: "Refused" }), /why/);
  assert.throws(() => refusal({ why: "no what" }), /what/);
  assert.equal(refusal({ what: "Refused", why: "ends with a stop." }), "Refused: ends with a stop.", "no doubled stop");
});

test("refusalPhrase(): an HTTP reason phrase is printable ASCII, one line, and capped", () => {
  assert.equal(refusalPhrase("Host api.example.com is not on this bot's egress list"),
    "Host api.example.com is not on this bot's egress list");
  const p = refusalPhrase("café\r\nX: y " + "z".repeat(300));
  assert.match(p, /^[\x20-\x7e]+$/);
  assert.ok(p.length <= 120);
  assert.equal(refusalPhrase(""), "Refused");
});

test("refusal(): Spanish connectors when lang is es", () => {
  assert.equal(
    refusal({ what: "Herramienta rechazada", why: "x es privada", never: true, next: "usa otra.", lang: "es" }),
    "Herramienta rechazada: x es privada. Esto nunca está permitido. Siguiente: usa otra.",
  );
});
