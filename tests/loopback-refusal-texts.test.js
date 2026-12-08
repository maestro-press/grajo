// #73 step 3, audit item 7: one "Not available on this turn." covered six codes. Each code whose
// meaning is certain now says why and what to do; the fail-closed codes stay generic but name the tool.
import { test } from "node:test";
import assert from "node:assert/strict";
import { loopbackErrorText } from "../servers/gateway/loopback-tool-mount.js";

const T = { tool: "crow_notes_search" };

test("not_owner_turn: owner's own turns only, with no setting named to the bot", () => {
  const en = loopbackErrorText("not_owner_turn", T);
  assert.match(en, /crow_notes_search runs only on the owner's own turns/);
  assert.match(en, /Next: tell the user this needs the owner\./);
  const es = loopbackErrorText("not_owner_turn", { ...T, lang: "es" });
  assert.match(es, /solo funciona en los turnos del propietario/);
  assert.match(es, /Siguiente: dile al usuario que esto necesita al propietario\./);
});

test("not_selected: says the bot is not set up for it, then needs the owner", () => {
  assert.match(loopbackErrorText("not_selected", T), /not set up to use crow_notes_search.*Next: tell the user this needs the owner/);
  assert.match(loopbackErrorText("not_selected", { ...T, lang: "es" }), /no está configurado para usar crow_notes_search.*Siguiente: dile al usuario que esto necesita al propietario/);
});

test("wrong_project: says a bot uses only its own project's services", () => {
  assert.match(loopbackErrorText("wrong_project", T), /belongs to a different project.*only its own project's services/);
});

test("owner_mismatch: another person's connection, never allowed", () => {
  assert.match(loopbackErrorText("owner_mismatch", T), /another person's connection.*This is never allowed\./);
  assert.match(loopbackErrorText("owner_mismatch", { ...T, lang: "es" }), /Esto nunca está permitido\./);
});

test("the fail-closed codes stay generic, name the tool, and claim no reason they cannot know", () => {
  for (const code of ["not_granted", "scope_unknown", "something_new"]) {
    const t = loopbackErrorText(code, T);
    if (code === "something_new") { assert.equal(t, "crow_notes_search failed."); continue; }
    assert.equal(t, "Tool refused: crow_notes_search is not available to this bot on this turn.");
    assert.doesNotMatch(t, /never|Next:/);
  }
});

test("with no tool name, the turn texts use a neutral name in the caller's own language", () => {
  assert.match(loopbackErrorText("not_owner_turn"), /^Tool refused: this tool runs only/);
  const es = loopbackErrorText("not_owner_turn", { lang: "es" });
  assert.match(es, /^Herramienta rechazada: esta herramienta solo funciona/);
  assert.doesNotMatch(es, /The tool/);
  assert.equal(loopbackErrorText("failed"), "The tool failed.", "the non-turn texts keep their old default");
});

// #219: this text reaches the BOT on a stranger's turn (an email, a Discord message), and a bot-facing text
// never names an owner setting: the bot cannot open Bot Builder, and naming the switch teaches a caller who
// can steer the bot where the wall is. The dashboard and the operator log may still name it; this text may not.
test("not_owner_turn, bot-facing: says it needs the owner, never names the Bot Builder setting", () => {
  const en = loopbackErrorText("not_owner_turn", T);
  assert.match(en, /runs only on the owner's own turns/);
  assert.doesNotMatch(en, /Bot Builder/i);
  assert.doesNotMatch(en, /Safety/);
  assert.doesNotMatch(en, /other people's turns/i);
  const es = loopbackErrorText("not_owner_turn", { ...T, lang: "es" });
  assert.match(es, /solo funciona en los turnos del propietario/);
  assert.doesNotMatch(es, /Constructor de bots/i);
  assert.doesNotMatch(es, /Seguridad/);
  assert.doesNotMatch(es, /turnos de otras personas/i);
});

// #219: a tool name is a string the caller chose. It is substituted LITERALLY: replace()'s string form
// reads $& / $1 in a replacement, so a name could rewrite the text around it.
test("a tool name is inserted literally: $& and $1 never expand", () => {
  const t = loopbackErrorText("not_granted", { tool: "weird$&name$1" });
  assert.ok(t.includes("weird$&name$1"), t);
  assert.doesNotMatch(t, /\{tool\}/);
});
