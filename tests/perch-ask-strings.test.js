// #101: the owner's copy and the stylesheet pins the review depends on.
//
// §4 of the approved design is a TABLE: these are the exact words, in EN and
// ES, and no other owner-visible text was added (the shell.* rows in that
// table belong to #102). The stylesheet half pins the shape of the question
// sheet — one docked card whose BODY is the only scroller, a head and a foot
// that never scroll, a Selected that is not colour alone, and a waiting banner
// in ink on the card instead of orange on dark.
import { test } from "node:test";
import assert from "node:assert/strict";
import { t, translations } from "../servers/gateway/dashboard/shared/i18n.js";
import { perchHubCss } from "../servers/gateway/dashboard/perch-hub/css.js";
import { perchHubContent } from "../servers/gateway/dashboard/perch-hub/html.js";

/** §4, verbatim: every perch.* row of the approved table. */
const COPY = {
  "perch.waitingBanner": [
    "Waiting for your answer. The question is below.",
    "Esperando tu respuesta. La pregunta está abajo.",
  ],
  "perch.askOtherPlaceholder": [
    "Other: type your own answer",
    "Otro: escribe tu propia respuesta",
  ],
  "perch.askMultiHint": ["Pick all that apply", "Elige todas las que correspondan"],
  "perch.askNeedOne": [
    "Pick an option or type your own answer to send.",
    "Elige una opción o escribe tu propia respuesta para enviar.",
  ],
  "perch.askNeedMany": [
    "{n} questions left before you can send.",
    "Faltan {n} preguntas para poder enviar.",
  ],
  "perch.askNeedManyOne": [
    "1 question left before you can send.",
    "Falta 1 pregunta para poder enviar.",
  ],
  "perch.askStep": ["Question {i} of {n}", "Pregunta {i} de {n}"],
  "perch.askNext": ["Next", "Siguiente"],
  "perch.askBack": ["Back", "Atrás"],
  "perch.askSelected": ["Selected", "Seleccionada"],
  "perch.askChoicesHidden": [
    "{n} choices hidden while you type",
    "{n} opciones ocultas mientras escribes",
  ],
  "perch.askShowChoices": ["Show choices", "Mostrar opciones"],
  "perch.toolNameAskUser": ["Question for you", "Pregunta para ti"],
  "perch.toolWaiting": ["waiting for you", "esperando tu respuesta"],
};

test("§4: every approved row is in the table, EN and ES, word for word", () => {
  for (const [key, [en, es]] of Object.entries(COPY)) {
    assert.equal(translations[key]?.en, en, key + " (en)");
    assert.equal(translations[key]?.es, es, key + " (es)");
    assert.equal(t(key, "en"), en);
    assert.equal(t(key, "es"), es);
  }
});

test("§4: the rows marked \"changed\" carry the new wording (the old dashes are gone)", () => {
  // The three owner-visible rewordings of #101 — each one lost its em dash.
  assert.doesNotMatch(translations["perch.waitingBanner"].en, /—/);
  assert.doesNotMatch(translations["perch.waitingBanner"].es, /—/);
  assert.doesNotMatch(translations["perch.askOtherPlaceholder"].en, /—/);
  assert.doesNotMatch(translations["perch.askOtherPlaceholder"].es, /—/);
  assert.doesNotMatch(translations["perch.askMultiHint"].en, /select all/);
  assert.doesNotMatch(translations["perch.askMultiHint"].es, /seleccione/);
});

test("{n}/{i} placeholders are identical in both languages", () => {
  const ph = (s) => (s.match(/\{[a-zA-Z0-9_]+\}/g) || []).sort().join(",");
  for (const key of Object.keys(COPY)) {
    assert.equal(ph(translations[key].en), ph(translations[key].es), key);
  }
});

// ─── the sheet's stylesheet ───────────────────────────────────────────────

const CSS = perchHubCss().replace(/\/\*[\s\S]*?\*\//g, "");
const rule = (sel) => {
  const i = CSS.indexOf(sel + "{");
  assert.ok(i >= 0, "missing rule " + sel);
  return CSS.slice(i, CSS.indexOf("}", i) + 1);
};
/** The rule for `sel` whose body contains `needle` (a selector can appear more
 *  than once — a short-screen override comes first in this sheet). */
const ruleWith = (sel, needle) => {
  let i = -1;
  for (let at = CSS.indexOf(sel + "{"); at >= 0; at = CSS.indexOf(sel + "{", at + 1)) {
    const body = CSS.slice(at, CSS.indexOf("}", at) + 1);
    if (body.includes(needle)) { i = at; break; }
  }
  assert.ok(i >= 0, "missing rule " + sel + " containing " + needle);
  return CSS.slice(i, CSS.indexOf("}", i) + 1);
};

test("one docked sheet: a head and a foot that never scroll, and a body that is the ONLY scroller", () => {
  assert.match(rule("#perch-ask"), /flex:0 1 auto/);
  assert.match(rule("#perch-ask"), /min-height:0/);
  assert.match(rule("#perch-hub-root .ask-card"), /flex-direction:column/);
  assert.match(rule("#perch-hub-root .ask-head"), /flex:0 0 auto/, "the head never gives up its room");
  assert.match(rule("#perch-hub-root .ask-foot"), /flex:0 0 auto/, "nor does the foot");
  assert.match(rule("#perch-hub-root .ask-body"), /min-height:0/);
  assert.match(rule("#perch-hub-root .ask-body"), /overflow-y:auto/);
  // Exactly one more overflow-y:auto in the whole ask block, and it is the
  // short-screen fallback where the pane's floor is smaller than head + foot.
  const askPart = CSS.slice(CSS.indexOf("#perch-hub-root .ask-card{border"), CSS.indexOf("#perch-hub-root #perch-secret"));
  const autos = askPart.match(/overflow-y:auto/g) || [];
  assert.equal(autos.length, 2, "the body, plus the landscape card fallback: " + JSON.stringify(autos));
  const media = askPart.slice(askPart.indexOf("@media (max-height:500px)"));
  assert.match(media, /#perch-ask > \.ask-card\{overflow-y:auto\}/, "the fallback is scoped to a phone on its side");
  assert.match(media, /\.ask-body\{min-height:96px\}/, "which still keeps a row of choices");
  // The card itself clips (nothing scrolls on top of the body's own scroll).
  assert.match(rule("#perch-hub-root #perch-ask > .ask-card"), /overflow:hidden/);
});

test("the page never scrolls behind the card: the ask pane shrinks, and the keyboard takes the banner's room", () => {
  assert.match(rule("#perch-ask"), /flex:0 1 auto;min-height:0/);
  assert.match(CSS, /#perch-ask:not\(:empty\)\{min-height:min\(120px,30vh\)\}/,
    "the landscape floor stays (it is the backstop that keeps Send on the page)");
  assert.match(CSS, /body\[data-perch-kb\] #perch-hub-root \.attn-banner\{display:none\}/,
    "with the keyboard up the banner gives its room to the card");
  assert.match(CSS, /body\[data-perch-kb\] #perch-hub-root #perch-transcript\{min-height:0\}/,
    "and so does the transcript");
});

test("Selected is not colour alone: a 2 px edge, a tick, and the word; round mark vs square", () => {
  assert.match(rule("#perch-hub-root .ask-opt.sel"), /border:2px solid var\(--teal\)/);
  assert.match(rule("#perch-hub-root .ask-mk"), /border-radius:50%/);
  assert.match(rule("#perch-hub-root .ask-opt.multi .ask-mk"), /border-radius:5px/,
    "a multi-choice option's mark is a square");
  assert.match(rule("#perch-hub-root .ask-opt.sel .ask-mk"), /background:var\(--teal\)/);
  assert.match(CSS, /#perch-hub-root \.ask-selword\{/, "the word has its own rule");
});

test("Send never looks disabled: no :disabled dimming, and the hint line carries the reason", () => {
  assert.doesNotMatch(CSS, /\.ask-send:disabled/, "aria-disabled carries the state; nothing dims it");
  assert.doesNotMatch(rule("#perch-hub-root .ask-send"), /opacity|color:/,
    "the primary action keeps its full contrast fill and label");
  assert.match(rule("#perch-hub-root .ask-hint"), /display:flex/);
  assert.match(rule("#perch-hub-root .ask-hint"), /color:var\(--ink\)/);
});

test("a long question clamps to three lines and a tap expands it (aria-expanded, no new string)", () => {
  const q = rule("#perch-hub-root .ask-q");
  assert.match(q, /-webkit-line-clamp:3/);
  assert.match(q, /overflow:hidden/);
  assert.match(rule('#perch-hub-root .ask-q[aria-expanded="true"]'), /display:block/);
});

test("the fold while you type is one row, not a list", () => {
  const fold = rule("#perch-hub-root .ask-fold");
  assert.match(fold, /display:flex/);
  assert.match(fold, /justify-content:space-between/);
  assert.match(rule("#perch-hub-root .ask-fold[hidden]"), /display:none/);
});

test("the waiting banner is ink on the card with a 1.5 px ink border — never orange text", () => {
  const banner = ruleWith("#perch-hub-root .attn-banner", "border:1.5px");
  assert.match(banner, /background:var\(--card\)/);
  assert.match(banner, /border:1\.5px solid var\(--ink\)/);
  assert.match(banner, /color:var\(--ink\)/);
  assert.doesNotMatch(banner, /var\(--attn\)/, "no orange text on the card");
  assert.match(rule("#perch-hub-root .attn-ico"), /width:18px/);
  // And the markup that goes with it: a question icon, aria-hidden, above the
  // chat — its meaning is icon + words + place, not colour.
  for (const lang of ["en", "es"]) {
    const html = perchHubContent(lang);
    const seg = html.slice(html.indexOf('id="perch-attn"'), html.indexOf('id="perch-transcript"'));
    assert.match(seg, /<svg class="attn-ico"[^>]*aria-hidden="true"/, lang + ": the question icon");
    assert.ok(seg.includes(t("perch.waitingBanner", lang)), lang + ": the approved sentence");
    assert.doesNotMatch(seg, /⚠/, lang + ": no warning glyph");
  }
});