/* Ramble Moves Learn card -- the figure with its anatomy layers, the chips that
 * turn those layers on, the entry's own step list, and the sheet behind
 * "See the anatomy".
 *
 * A classic browser script (no modules, no template literals) so the panel can
 * load it with a plain script tag next to figure.cjs and session.cjs. It draws
 * a pose or an exercise that carries anatomy; every other entry mounts nothing.
 *
 * The timeline is the engine's own shape (session.cjs), one hold segment per
 * entry step, run on RambleSession.createClock with the clock the caller hands
 * in -- the same { now, setInterval } contract the player uses, so a caller can
 * own the time. It loops: the last step is followed by the first.
 *
 * Text is written with textContent only, out of the library entry and the
 * anatomy vocabulary; the one innerHTML write is the figure, which is
 * RambleFigure.poseSvg's own output (the same write moves.js figureInto makes).
 *
 * The anatomy ART (P17) is a second layer beside that figure: one layered SVG
 * per entry and key position, fetched from /api/ramble/moves/art/ while the
 * card is open. It is parsed as image/svg+xml and then cut down to the elements
 * and attributes this card draws, and it is inserted as DOM nodes -- never as
 * markup -- so no file can bring a script, an event handler or a link with it.
 *
 * Nothing that comes from an art file, and nothing from an art-only part id,
 * ever becomes words a reader meets: no <title> or <desc> (a root <title> is a
 * hover tooltip in a browser), no role, no aria-label, and the root is
 * aria-hidden with focusable="false", so the drawing is ornament and the
 * card's own approved labels and chips stay the accessible content. Every
 * place the card names a part reads a vocabulary record's approved name: an
 * art-only id is named by the record it replaces, and one that replaces none
 * (the hyoid bone) is named nowhere at all. A file's data-part is kept on the
 * node and never read.
 * A part the vocabulary pins to ONE segment (found by the path's data-vocab,
 * never by its id) is moved with that segment; the rest of the drawing is
 * cross-faded. A position with no art (a 404, a failed request, an entry the
 * library serves without poses) leaves the stick figure exactly as it was.
 *
 * mount(host, { entry, vocab, parts, library, storage, clock, copy, reducedMotion })
 *   -> { destroy(), select(stepIndex), chips() }   (null when nothing is drawn)
 *
 * The options' "parts" is the art pipeline's own finer list of part ids
 * (server/moves/anatomy/art-parts.json, served beside the vocabulary): ids only,
 * each naming the vocabulary id it stands in for, or null for a part that
 * stands in for none. A drawing made by the pipeline names those ids, so the
 * card reads one as the record it replaces; a page that never got the list
 * knows the vocabulary ids alone.
 */
(function (root, factory) {
  var api = factory();
  if (typeof module === "object" && module.exports) module.exports = api;
  if (typeof window !== "undefined") window.RambleLearnCard = api;
})(this, function () {
  "use strict";

  /* One step is one held pose. */
  var STEP_SECONDS = 5;
  /* Twice a second is enough for a 5 s hold, and cheap. */
  var TICK_MS = 250;
  /* The figure moves from the last pose to this one over the first part of the
   * step; the rest of the step is the pose held still. */
  var TWEEN_SECONDS = 1.2;
  /* The chips belong to the device, not to the entry. */
  var CHIPS_KEY = "ramble.moves.learncard.chips";
  /* The two kinds the card draws. A flow, a walk or a routine has its own page. */
  var FIGURE_KINDS = { pose: true, exercise: true };
  /* In the order they are drawn: colour first, then the pins, the nerves, the
   * names. */
  var CHIPS = [
    { key: "skeleton", label: "Skeleton" },
    { key: "muscles", label: "Muscles" },
    { key: "nerves", label: "Nerves" },
    { key: "labels", label: "Labels" }
  ];
  /* Colour only, until the reader asks for more. */
  var DEFAULT_CHIPS = { skeleton: false, muscles: true, nerves: false, labels: false };
  /* The sheet's sections, in the order it shows them, keyed by the vocabulary's
   * own layer names and headed with the chips' own words. */
  var SECTION_ORDER = [
    { layer: "muscle", heading: "Muscles" },
    { layer: "bone", heading: "Skeleton" },
    { layer: "nerve", heading: "Nerves" }
  ];
  var SEE_ANATOMY = "See the anatomy";
  var BACK = "Back";

  /* ---------- the anatomy art (P17) ---------- */

  /* One layered SVG per entry and key position, from this route. A miss (no
   * file, a file over the route's budget, an entry with no key positions) is
   * simply no art: the stick figure stays. */
  var ART_URL = "/api/ramble/moves/art/";
  /* A little over the route's 600 KB budget: a longer body is not a drawing
   * this card will read. */
  var ART_MAX_CHARS = 700000;
  /* The longest one attribute value may be. */
  var ART_ATTR_MAX = 4000;
  /* The elements an art file may draw with. Everything else goes before the
   * file reaches the page: no script, no foreignObject, no use, no a -- and no
   * <title> or <desc> either, since those are the drawing's own words (a root
   * <title> is a hover tooltip in a browser, and together they are the
   * accessible name and description of an SVG). The two are dropped whole, with
   * their text. */
  var ART_ELEMENTS = {
    svg: true, g: true, path: true, circle: true, ellipse: true,
    rect: true, line: true, polyline: true, polygon: true, metadata: true
  };
  /* <metadata> carries words, never shapes: its element children go, its text
   * stays, and the browser draws none of it. It is kept because it is where a
   * file carries its licence line, and nothing reads it: it is not rendered, it
   * is not announced, and no name on the card comes from it. */
  var ART_TEXT_ONLY = { metadata: true };
  /* The attributes each kind of node may keep. A name in none of these lists is
   * removed, which is what drops every event handler and every href (a
   * namespaced xlink:href included: no list carries that name). */
  var ART_ROOT_ATTRS = {
    viewBox: true, width: true, height: true, preserveAspectRatio: true,
    fill: true, "fill-rule": true, stroke: true, "stroke-width": true,
    "stroke-linecap": true, "stroke-linejoin": true, "stroke-dasharray": true,
    opacity: true, "aria-hidden": true, "focusable": true
  };
  var ART_GROUP_ATTRS = {
    id: true, "data-layer": true, "data-vocab": true, "data-part": true,
    class: true, transform: true, fill: true, "fill-rule": true,
    "fill-opacity": true, stroke: true, "stroke-width": true, "stroke-linecap": true,
    "stroke-linejoin": true, "stroke-dasharray": true, "stroke-opacity": true,
    opacity: true
  };
  var ART_SHAPE_ATTRS = {
    id: true, "data-layer": true, "data-vocab": true, "data-part": true,
    class: true, d: true, cx: true, cy: true, r: true, rx: true,
    ry: true, x: true, y: true, x1: true, y1: true, x2: true, y2: true,
    width: true, height: true, points: true, transform: true, fill: true,
    "fill-rule": true, "fill-opacity": true, stroke: true, "stroke-width": true,
    "stroke-linecap": true, "stroke-linejoin": true, "stroke-dasharray": true,
    "stroke-opacity": true, opacity: true
  };
  /* The four layers an art file draws, and the chip each one answers to. Skin
   * has no chip of its own: it is the body every other layer is seen through. */
  var ART_LAYERS = { skin: null, skeleton: "skeleton", muscles: "muscles", nerves: "nerves" };
  /* The two attributes that take a paint, and everything one of them may hold:
   * a hex colour, a CSS colour keyword from this short fixed list, none,
   * currentColor, or this file's own gradient by id. Anything else — a data: or
   * javascript: URL, an escaped url() — drops the attribute. No other attribute
   * is read as a paint, so this list is the whole of what can be coloured. */
  var ART_PAINT_ATTRS = { fill: true, stroke: true };
  var ART_PAINT_KEYWORDS = {
    none: true, transparent: true, currentcolor: true,
    black: true, white: true, grey: true, gray: true, silver: true,
    red: true, maroon: true, orange: true, gold: true, yellow: true,
    olive: true, lime: true, green: true, teal: true, aqua: true,
    blue: true, navy: true, purple: true, fuchsia: true, magenta: true,
    pink: true, brown: true, tan: true, beige: true, ivory: true
  };
  /* #rgb, #rrggbb or #rrggbbaa. */
  var ART_HEX_COLOUR = /^#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{6}|[0-9a-fA-F]{8})$/;
  /* url(#id), where the id is a plain name: no quote, no escape, no second
   * argument, nothing that could point outside this file. */
  var ART_PAINT_REF = /^url\(#[A-Za-z][A-Za-z0-9_-]{0,63}\)$/;
  /* The body outline's id, the one path id that is not a structure: the skin is
   * drawn as a single outline, not as a vocabulary part. */
  var ART_OUTLINE_ID = "skin-outline";
  /* A structure's id, the shape the art pipeline writes:
   * "<part-id>--FJ<digits>", the atlas figure sometimes carrying a trailing
   * capital M ("<part-id>--FJ<digits>M"). <part-id> is a vocabulary id, or one
   * of the pipeline's own finer ids (see art-parts.json). Any other id is
   * dropped, so a drawing can name nothing of the page's own. */
  var ART_PART_ID = /^([A-Za-z][A-Za-z0-9_-]{0,63})--FJ\d{1,6}M?$/;
  /* A structure's own name from the atlas: plain text, never read as markup and
   * never read at all. It is kept on the node so a drawing round-trips, and the
   * card never reads it for a label, a tooltip or an accessible name. */
  var ART_DATA_PART = /^[A-Za-z0-9 ,()'.-]{1,80}$/;
  /* The one class token the pipeline writes: a part on the far side, drawn
   * fainter. Any other class value is dropped. */
  var ART_CLASS_FAR = "far";
  /* The three attributes that take an opacity, each a number from 0 to 1. */
  var ART_OPACITY_ATTRS = { opacity: true, "fill-opacity": true, "stroke-opacity": true };
  /* The word the pipeline writes for the body outline, which is not a
   * vocabulary record of its own. */
  var ART_OUTLINE_VOCAB = "skin";

  /* ---------- the page around us ---------- */

  function globalScope() {
    if (typeof window !== "undefined" && window) return window;
    if (typeof globalThis !== "undefined" && globalThis) return globalThis;
    return {};
  }

  function documentOf() {
    var scope = globalScope();
    if (scope.document) return scope.document;
    if (typeof document !== "undefined" && document) return document;
    return null;
  }

  function sessionApi() {
    var scope = globalScope();
    return scope.RambleSession ? scope.RambleSession : null;
  }

  function figureApi() {
    var scope = globalScope();
    return scope.RambleFigure ? scope.RambleFigure : null;
  }

  function defaultSetInterval(fn, ms) {
    var scope = globalScope();
    if (typeof scope.setInterval === "function") return scope.setInterval(fn, ms);
    return null;
  }

  function defaultClearInterval(id) {
    var scope = globalScope();
    if (typeof scope.clearInterval === "function") scope.clearInterval(id);
  }

  /* ---------- small helpers ---------- */

  function isObject(v) {
    return Boolean(v) && typeof v === "object" && !Array.isArray(v);
  }

  function isStr(v) {
    return typeof v === "string" && v !== "";
  }

  function clearHost(host) {
    if (!host || typeof host.removeChild !== "function") return;
    while (host.firstChild) host.removeChild(host.firstChild);
  }

  function removeNode(node, host) {
    if (!node) return;
    if (node.parentNode && typeof node.parentNode.removeChild === "function") {
      node.parentNode.removeChild(node);
      return;
    }
    if (host && typeof host.removeChild === "function") {
      try {
        host.removeChild(node);
      } catch (err) {
        /* already gone */
      }
    }
  }

  /* One library step as { text, cue, say, at }, read the way moves/library.js
   * reads it: a plain string is its own text, cue falls back to text, say to
   * cue. */
  function stepOf(step) {
    var raw = isObject(step) ? step : {};
    var text = typeof step === "string" ? step : (typeof raw.text === "string" ? raw.text : "");
    var cue = typeof raw.cue === "string" ? raw.cue : text;
    var say = typeof raw.say === "string" ? raw.say : cue;
    var at = Number.isInteger(raw.at) && raw.at >= 0 ? raw.at : 0;
    return { text: text, cue: cue, say: say, at: at };
  }

  /* The vocabulary as id -> record, whichever way it was handed in (an array of
   * records, or a Map of them). Anything else is an empty lookup. */
  function vocabIndex(vocab) {
    var byId = new Map();
    function add(record, id) {
      if (!isObject(record)) return;
      var key = isStr(record.id) ? record.id : (isStr(id) ? id : null);
      if (!key || byId.has(key)) return;
      byId.set(key, record);
    }
    if (Array.isArray(vocab)) {
      for (var i = 0; i < vocab.length; i += 1) add(vocab[i], null);
      return byId;
    }
    if (vocab && typeof vocab.forEach === "function" && typeof vocab.get === "function") {
      vocab.forEach(function (record, id) { add(record, id); });
    }
    return byId;
  }

  function recordOf(byId, id) {
    if (!isStr(id) || byId.size === 0) return null;
    var record = byId.get(id);
    return isObject(record) ? record : null;
  }

  /* The art-only part ids as id -> vocabulary id, whichever way they were
   * handed in (the route's plain object, or a Map). A value that is not a
   * vocabulary id (null, or anything else) is kept as null: the part is drawn,
   * and stands in for no record. Anything else is an empty lookup. */
  function artPartsIndex(parts) {
    var out = new Map();
    function add(id, replaces) {
      if (!isStr(id) || out.has(id)) return;
      out.set(id, isStr(replaces) ? replaces : null);
    }
    if (parts && typeof parts.forEach === "function" && typeof parts.get === "function") {
      parts.forEach(function (replaces, id) { add(id, replaces); });
      return out;
    }
    if (isObject(parts)) {
      for (var id in parts) {
        if (Object.prototype.hasOwnProperty.call(parts, id)) add(id, parts[id]);
      }
    }
    return out;
  }

  function listOf(record, field) {
    var value = record ? record[field] : null;
    if (!Array.isArray(value)) return [];
    var out = [];
    for (var i = 0; i < value.length; i += 1) {
      if (isStr(value[i])) out.push(value[i]);
    }
    return out;
  }

  /* ---------- the card ---------- */

  function mount(host, opts) {
    var options = isObject(opts) ? opts : {};
    var doc = documentOf();
    var Session = sessionApi();
    var Figure = figureApi();
    var entry = isObject(options.entry) ? options.entry : null;
    if (!doc || !host || typeof host.appendChild !== "function" || !Session || !Figure || !entry) return null;
    if (FIGURE_KINDS[entry.kind] !== true) return null;

    /* The entry's one anatomy record. No record, nothing to draw or explain. */
    var record = null;
    var anatomy = Array.isArray(entry.anatomy) ? entry.anatomy : [];
    for (var a = 0; a < anatomy.length; a += 1) {
      if (isObject(anatomy[a])) { record = anatomy[a]; break; }
    }
    if (!record) return null;

    var byId = vocabIndex(options.vocab);
    /* The art pipeline's finer part ids, which no vocabulary record names. */
    var partsById = artPartsIndex(options.parts);

    /* Whether the card knows a part id: a vocabulary id, or one of the art
     * pipeline's own (see art-parts.json). */
    function partKnown(id) {
      if (!isStr(id)) return false;
      if (recordOf(byId, id) !== null) return true;
      return partsById.has(id);
    }

    /* The vocabulary record a part id stands in for: a vocabulary id is its own
     * record, and an art-only id is the record it replaces, if it replaces one
     * (hyoid-bone replaces none, so it is drawn and never carried or listed). */
    function partRecord(id) {
      var own = recordOf(byId, id);
      if (own !== null) return own;
      if (!isStr(id) || !partsById.has(id)) return null;
      return recordOf(byId, partsById.get(id));
    }

    var copy = isObject(options.copy) ? options.copy : {};
    var backText = isStr(copy.back) ? copy.back : BACK;
    var storage = options.storage === undefined ? null : options.storage;
    var reduced = typeof options.reducedMotion === "boolean"
      ? options.reducedMotion
      : false;

    /* ---------- the steps, and the pose each one holds ---------- */

    var rawSteps = Array.isArray(entry.steps) ? entry.steps : [];
    var steps = [];
    for (var s = 0; s < rawSteps.length; s += 1) steps.push(stepOf(rawSteps[s]));
    /* The clock needs at least one segment to run. */
    if (steps.length === 0) steps.push(stepOf(""));

    /* A pose entry holds its one pose on every step; an exercise step names the
     * key position it holds with its own "at". The position is the index into
     * the entry's poses array, and it is also which art file the card asks for. */
    var poses = [];
    var positions = [];
    function poseOfPosition(position) {
      if (entry.kind === "pose") return isObject(entry.pose) ? entry.pose : null;
      var list = Array.isArray(entry.poses) ? entry.poses : [];
      return isObject(list[position]) ? list[position] : null;
    }
    function positionFor(step) {
      if (entry.kind === "pose") return 0;
      var list = Array.isArray(entry.poses) ? entry.poses : [];
      return isObject(list[step.at]) ? step.at : 0;
    }
    function poseFor(step) {
      var pose = poseOfPosition(positionFor(step));
      return isObject(pose) ? pose : null;
    }
    for (var p = 0; p < steps.length; p += 1) {
      var pose = poseFor(steps[p]);
      poses.push(pose || (poses.length > 0 ? poses[poses.length - 1] : null));
      positions.push(positionFor(steps[p]));
    }
    /* A first step whose own pose is missing borrows the first one there is. */
    var firstPose = null;
    for (var f = 0; f < poses.length; f += 1) {
      if (poses[f]) { firstPose = poses[f]; break; }
    }
    if (!firstPose) return null;
    for (var g = 0; g < poses.length; g += 1) {
      if (!poses[g]) poses[g] = firstPose;
    }

    /* The record is lit on the step it names; an entry whose steps never name it
     * shows it on every step. */
    var recordAt = Number.isInteger(record.at) && record.at >= 0 ? record.at : 0;
    var named = false;
    for (var n = 0; n < steps.length; n += 1) {
      if (steps[n].at === recordAt) named = true;
    }
    var lit = [];
    for (var l = 0; l < steps.length; l += 1) lit.push(named ? steps[l].at === recordAt : true);

    /* ---------- the timeline, in the engine's segment shape ---------- */

    var segments = [];
    var count = steps.length;
    for (var i = 0; i < count; i += 1) {
      segments.push({
        type: "hold",
        chunkIndex: 0,
        block: "main",
        entryId: isStr(entry.id) ? entry.id : "",
        stepIndex: i,
        seconds: STEP_SECONDS,
        active: true,
        fromPose: poses[(i + count - 1) % count],
        toPose: poses[i],
        reps: null,
        side: null,
        cue: steps[i].cue,
        say: steps[i].say,
        anatomyStep: lit[i] ? record : null,
        tempoSeconds: null,
        still: false
      });
    }
    var planned = STEP_SECONDS * count;
    var timeline = {
      segments: segments,
      chunks: [{ chunkId: isStr(entry.id) ? entry.id : "", index: 0, plannedSeconds: planned }],
      totalSeconds: planned,
      chain: [{ chunkId: isStr(entry.id) ? entry.id : "", extraRounds: 0 }],
      opts: { guidance: "full", stage: undefined, perSideOrder: "left" }
    };

    /* ---------- the clock ---------- */

    var timeSource = isObject(options.clock) ? options.clock : null;
    var nowFn = timeSource && typeof timeSource.now === "function"
      ? function () { return timeSource.now(); }
      : function () { return Date.now(); };
    var setIntervalFn = timeSource && typeof timeSource.setInterval === "function"
      ? function (fn, ms) { return timeSource.setInterval(fn, ms); }
      : defaultSetInterval;
    var clearIntervalFn = timeSource && typeof timeSource.clearInterval === "function"
      ? function (id) { return timeSource.clearInterval(id); }
      : defaultClearInterval;

    var clock = null;
    try {
      clock = Session.createClock({ timeline: timeline, now: nowFn });
    } catch (err) {
      clock = null;
    }
    if (!clock) return null;

    /* ---------- the chips, and where they were left ---------- */

    var state = {
      skeleton: DEFAULT_CHIPS.skeleton,
      muscles: DEFAULT_CHIPS.muscles,
      nerves: DEFAULT_CHIPS.nerves,
      labels: DEFAULT_CHIPS.labels
    };

    function storageGet(key) {
      if (!storage || typeof storage.getItem !== "function") return null;
      try {
        var value = storage.getItem(key);
        return typeof value === "string" ? value : null;
      } catch (err) {
        return null;
      }
    }

    function storageSet(key, value) {
      if (!storage || typeof storage.setItem !== "function") return;
      try {
        storage.setItem(key, value);
      } catch (err) {
        /* a storage that will not take it just forgets it */
      }
    }

    function readChips() {
      var raw = storageGet(CHIPS_KEY);
      if (raw === null || raw === "") return;
      var saved = null;
      try {
        saved = JSON.parse(raw);
      } catch (err) {
        return;
      }
      if (!isObject(saved)) return;
      for (var c = 0; c < CHIPS.length; c += 1) {
        var key = CHIPS[c].key;
        if (typeof saved[key] === "boolean") state[key] = saved[key];
      }
    }

    function saveChips() {
      storageSet(CHIPS_KEY, JSON.stringify({
        skeleton: state.skeleton,
        muscles: state.muscles,
        nerves: state.nerves,
        labels: state.labels
      }));
    }

    readChips();

    /* ---------- the vocabulary, read for the layers ---------- */

    var workingIds = listOf(record, "working");
    var lengtheningIds = listOf(record, "lengthening");

    /* The bands' segments: every segment of every named part that the side view
     * can draw. A part drawn from another angle is skipped, never guessed. */
    function bandSegments(ids) {
      var out = [];
      var seen = Object.create(null);
      for (var b = 0; b < ids.length; b += 1) {
        var part = recordOf(byId, ids[b]);
        if (!part || part.sideView === false) continue;
        var list = listOf(part, "segments");
        for (var k = 0; k < list.length; k += 1) {
          if (seen[list[k]]) continue;
          seen[list[k]] = true;
          out.push(list[k]);
        }
      }
      return out;
    }

    /* Names beside the figure: the main part and the parts that work or
     * lengthen, each at its first segment, in the reader's own words. The words
     * are the vocabulary record's approved name (partRecord), never an art-only
     * id and never a drawing's own text: an id the pipeline made up is named by
     * the record it replaces, and one that replaces none is named nowhere. */
    function labelList() {
      var out = [];
      var seen = Object.create(null);
      function add(id, muscleOnly) {
        if (!isStr(id)) return;
        var part = partRecord(id);
        if (!part || part.sideView === false) return;
        if (muscleOnly && part.layer !== "muscle") return;
        var list = listOf(part, "segments");
        if (list.length === 0) return;
        /* One label per record: two art-only ids that stand in for the same
         * record (two ribs, two vertebrae) name it once. */
        var key = isStr(part.id) ? part.id : id;
        if (seen[key]) return;
        seen[key] = true;
        out.push({ segment: list[0], text: isStr(part.name) ? part.name : "" });
      }
      if (isStr(record.main)) add(record.main, false);
      for (var w = 0; w < workingIds.length; w += 1) add(workingIds[w], true);
      for (var g2 = 0; g2 < lengtheningIds.length; g2 += 1) add(lengtheningIds[g2], true);
      return out;
    }

    /* What the figure is drawn with for one step: the chips, and the record's
     * own colour, arrows and names when that step lights it. */
    function decorationFor(segment) {
      var opts = { layers: { skeleton: state.skeleton, muscles: state.muscles, nerves: state.nerves } };
      var litRecord = segment ? segment.anatomyStep : null;
      if (!litRecord) return opts;
      var bands = {
        working: bandSegments(listOf(litRecord, "working")),
        lengthening: bandSegments(listOf(litRecord, "lengthening"))
      };
      opts.bands = bands;
      var arrows = Array.isArray(litRecord.arrows) ? litRecord.arrows : [];
      if (arrows.length > 0) opts.arrows = arrows;
      if (state.labels) {
        var labels = labelList();
        if (labels.length > 0) opts.labels = labels;
      }
      return opts;
    }

    /* ---------- the elements ---------- */

    clearHost(host);

    var nodes = [];
    var els = {};

    function build(tag, role) {
      var node = doc.createElement(tag);
      if (role) node.setAttribute("data-role", role);
      return node;
    }

    function append(node) {
      if (!node) return;
      host.appendChild(node);
      nodes.push(node);
    }

    els.card = build("div", "learn-card");
    els.card.className = "rb-learn-card";
    els.figure = build("div", "figure");
    els.figure.className = "rb-learn-figure";
    /* The art layer sits where the figure does, and takes its place once a
     * drawing for the current position is up. */
    els.art = build("div", "art");
    els.art.className = "rb-learn-art";
    els.chips = build("div", "chips");
    els.chips.className = "rb-learn-chips";
    els.anatomy = build("button", "anatomy");
    els.anatomy.setAttribute("type", "button");
    els.anatomy.className = "rb-btn rb-btn-ghost";
    els.anatomy.textContent = SEE_ANATOMY;
    els.steps = build("div", "steps");
    els.steps.className = "rb-learn-steps";

    els.card.appendChild(els.figure);
    els.card.appendChild(els.art);
    els.card.appendChild(els.chips);
    els.card.appendChild(els.anatomy);
    els.card.appendChild(els.steps);
    append(els.card);

    var chipNodes = [];
    function onChip(key) {
      return function () {
        state[key] = !state[key];
        saveChips();
        paintChips();
        paintFigure();
      };
    }
    for (var ch = 0; ch < CHIPS.length; ch += 1) {
      var chip = build("button", "chip");
      chip.setAttribute("type", "button");
      chip.setAttribute("data-chip", CHIPS[ch].key);
      chip.className = "rb-chip";
      chip.textContent = CHIPS[ch].label;
      var chipHandler = onChip(CHIPS[ch].key);
      chip.addEventListener("click", chipHandler);
      els.chips.appendChild(chip);
      chipNodes.push({ key: CHIPS[ch].key, node: chip, handler: chipHandler });
    }

    /* One button per step, holding that step's own words. */
    var stepNodes = [];
    function stepClick(index) {
      return function () { select(index); };
    }
    for (var st = 0; st < steps.length; st += 1) {
      var stepBtn = build("button", "step");
      stepBtn.setAttribute("type", "button");
      stepBtn.setAttribute("data-step", String(st));
      stepBtn.className = "rb-learn-step";
      stepBtn.textContent = steps[st].text;
      var stepHandler = stepClick(st);
      stepBtn.addEventListener("click", stepHandler);
      els.steps.appendChild(stepBtn);
      stepNodes.push({ node: stepBtn, handler: stepHandler });
    }

    /* ---------- the anatomy art: fetching, cutting down, drawing ---------- */

    var entryKey = isStr(entry.id) ? entry.id : "";
    var art = {
      /* "entryId/position" -> a drawing, "none" for a position with no art, or
       * "loading". Kept for the life of the card, so a step back to a position
       * already fetched never asks the route again. */
      cache: Object.create(null),
      /* The position the card wants on screen now. */
      want: "",
      /* The drawing showing, and the one fading out under it. */
      shown: null,
      leaving: null,
      /* Bumped by destroy, so a response landing later paints nothing. */
      token: 0
    };

    function artTag(node) {
      var name = node && node.tagName ? String(node.tagName) : "";
      return name.toLowerCase();
    }

    function artDrop(node) {
      if (node && node.parentNode && typeof node.parentNode.removeChild === "function") {
        node.parentNode.removeChild(node);
      }
    }

    /* A value that can neither load nor run anything: no backslash (a CSS
     * escape would let "\75 rl(" reach the browser as url( after this check
     * read it as plain text), no script or data URL, no expression or
     * at-import, no control characters, and a url() only as an internal "#id"
     * reference inside the same file. */
    function artSafeValue(value) {
      var text = String(value === null || value === undefined ? "" : value);
      if (text.length > ART_ATTR_MAX) return false;
      if (text.indexOf("\\") >= 0) return false;
      if (/[\u0000-\u001f\u007f]/.test(text)) return false;
      var lower = text.toLowerCase();
      if (lower.indexOf("javascript:") >= 0) return false;
      if (lower.indexOf("data:") >= 0) return false;
      if (lower.indexOf("@import") >= 0) return false;
      if (lower.indexOf("expression(") >= 0) return false;
      if (/url\s*\(/.test(lower) && !ART_PAINT_REF.test(lower)) return false;
      return true;
    }

    /* A paint value, held to the list above: a colour this card draws with, or
     * this file's own gradient. Anything else is not a paint the card keeps. */
    function artPaintValue(value) {
      var text = String(value === null || value === undefined ? "" : value).trim();
      if (text === "" || text.length > ART_ATTR_MAX) return false;
      if (text.indexOf("\\") >= 0) return false;
      if (ART_HEX_COLOUR.test(text)) return true;
      if (ART_PAINT_REF.test(text)) return true;
      return ART_PAINT_KEYWORDS[text.toLowerCase()] === true;
    }

    /* An id the card keeps: one of the four layer groups, the body outline, a
     * bare part id, or a structure as "<part-id>--FJ<digits>" (the figure
     * sometimes carrying a trailing M) whose part id the card knows. A nerve
     * path is named by its bare vocabulary id ("sciatic-nerve"), with no atlas
     * figure suffixed. A part id is a vocabulary id or one of the art
     * pipeline's own (art-parts.json). Any other id is dropped, so a drawing can
     * name nothing of the page's own (no DOM clobbering through a kept id). */
    function artSafeId(value) {
      var text = String(value === null || value === undefined ? "" : value);
      if (text === "") return false;
      if (Object.prototype.hasOwnProperty.call(ART_LAYERS, text)) return true;
      if (text === ART_OUTLINE_ID) return true;
      if (partKnown(text)) return true;
      var match = ART_PART_ID.exec(text);
      return Boolean(match) && partKnown(match[1]);
    }

    /* The structure a path draws, as data-vocab names it: a part id the card
     * knows (a vocabulary id or one of the pipeline's own), or the one word the
     * pipeline writes for the body outline. The card reads a part's identity
     * from here, never from its id, so a structure keeps moving with its
     * segment whatever suffix the atlas figure left on its id. */
    function artVocabValue(value) {
      var text = String(value === null || value === undefined ? "" : value);
      if (text === "") return false;
      if (text === ART_OUTLINE_VOCAB) return true;
      return partKnown(text);
    }

    /* A structure's own name: bounded plain text, and still held to the general
     * safe-value check (no backslash, no URL, no control character). It is kept
     * on the node and never read: no label, tooltip or accessible name on the
     * card comes from it. */
    function artDataPartValue(value) {
      var text = String(value === null || value === undefined ? "" : value);
      if (!ART_DATA_PART.test(text)) return false;
      return artSafeValue(value);
    }

    /* The one class token kept. A class value is never read as markup, but the
     * card draws only the far-side hint, so anything else is dropped whole. */
    function artClassValue(value) {
      var text = String(value === null || value === undefined ? "" : value).trim();
      return text === ART_CLASS_FAR;
    }

    /* An opacity: a plain decimal number from 0 to 1, never a calc() or a
     * percentage, so the attribute cannot carry anything but a number. */
    function artOpacityValue(value) {
      var text = String(value === null || value === undefined ? "" : value).trim();
      if (!/^(?:\d+(?:\.\d+)?|\.\d+)$/.test(text)) return false;
      var number = Number(text);
      return isFinite(number) && number >= 0 && number <= 1;
    }

    /* Keep only the listed attributes, each by its own rule: a paint one by the
     * paint list, an id by the ids the card keeps, the rest by the general
     * safe-value check (which is what drops every style attribute, every event
     * handler and every href). The names are collected first: removeAttribute
     * on a live attribute map shifts the rest. */
    function artAttributes(node, allowed) {
      var attrs = node ? node.attributes : null;
      var names = [];
      var i;
      if (attrs && typeof attrs.length === "number") {
        for (i = 0; i < attrs.length; i += 1) {
          var item = attrs[i];
          if (item && typeof item.name === "string") names.push(item.name);
        }
      }
      for (i = 0; i < names.length; i += 1) {
        var name = names[i];
        var value = node.getAttribute(name);
        var keep = false;
        if (allowed[name] === true) {
          if (ART_PAINT_ATTRS[name] === true) keep = artPaintValue(value);
          else if (name === "id") keep = artSafeId(value);
          else if (name === "data-vocab") keep = artVocabValue(value);
          else if (name === "data-part") keep = artDataPartValue(value);
          else if (name === "class") keep = artClassValue(value);
          else if (ART_OPACITY_ATTRS[name] === true) keep = artOpacityValue(value);
          else keep = artSafeValue(value);
        }
        if (!keep) node.removeAttribute(name);
      }
    }

    /* The segment span a one-segment vocabulary part is drawn on, read from the
     * figure engine so the card keeps no second copy of the joint pairs. */
    function spanOf(segmentName) {
      var table = Figure.SEGMENT_JOINTS;
      if (!table || !Object.prototype.hasOwnProperty.call(table, segmentName)) return null;
      var spans = table[segmentName];
      return Array.isArray(spans) && Array.isArray(spans[0]) ? spans[0] : null;
    }

    /* The layer a group draws, or null. The art pipeline marks the group with
     * its layer's id (<g id="muscles">); data-layer is the older spelling and
     * is accepted for a drawing made before it. */
    function artLayerOf(node) {
      var byId = node.getAttribute("id");
      if (isStr(byId) && Object.prototype.hasOwnProperty.call(ART_LAYERS, byId)) return byId;
      var byAttr = node.getAttribute("data-layer");
      if (isStr(byAttr) && Object.prototype.hasOwnProperty.call(ART_LAYERS, byAttr)) return byAttr;
      return null;
    }

    /* Cut one parsed art tree down IN PLACE to the elements and attributes this
     * card draws, collecting the rigid parts and the layer groups with it.
     * Nothing is rebuilt from a string: every kept node is one the parser made,
     * still in the SVG namespace, and no markup is ever assigned. A node the
     * keep list does not name is dropped with its whole subtree -- which is what
     * takes <title> and <desc> out before the file reaches the page. */
    function artScrub(node, isRoot, drawn) {
      var name = artTag(node);
      if (!isRoot && ART_ELEMENTS[name] !== true) {
        artDrop(node);
        return;
      }
      artAttributes(node, isRoot ? ART_ROOT_ATTRS
        : (name === "g" ? ART_GROUP_ATTRS : ART_SHAPE_ATTRS));
      if (isRoot) {
        /* The drawing is ornament. Every word a reader meets on this card comes
         * from the entry and the vocabulary, so the art is hidden from assistive
         * tech, takes no focus and carries no role that could expose it. */
        node.setAttribute("aria-hidden", "true");
        node.setAttribute("focusable", "false");
      }
      if (name === "g") {
        var layer = artLayerOf(node);
        if (isStr(layer)) drawn.layers.push({ node: node, layer: layer });
      }
      if (name === "path") {
        var part = partRecord(node.getAttribute("data-vocab"));
        var segments = listOf(part, "segments");
        /* Exactly one drawable segment is what makes a part rigid: a part that
         * spans two segments (a kneecap, a whole limb) cannot be carried by
         * either of them, so it is part of what cross-fades. An art-only part is
         * its replaces record here too, so a vertebra is carried by the spine
         * record it belongs to, and one that replaces none is never moved. */
        if (segments.length === 1) {
          var span = spanOf(segments[0]);
          if (span) drawn.rigid.push({ node: node, span: span });
        }
      }
      var kids = [];
      var kid = node ? node.firstChild : null;
      while (kid) {
        kids.push(kid);
        kid = kid.nextSibling;
      }
      for (var k = 0; k < kids.length; k += 1) {
        var child = kids[k];
        if (ART_TEXT_ONLY[name] === true) {
          if (child && child.nodeType === 1) artDrop(child);
          continue;
        }
        if (!child || child.nodeType !== 1) continue;
        artScrub(child, false, drawn);
      }
    }

    /* One art file, parsed and cut down, or null. The pose it was drawn at is
     * read here too, so its rigid parts can be moved to the pose on screen. */
    function buildArt(text, position) {
      if (typeof text !== "string" || text === "" || text.length > ART_MAX_CHARS) return null;
      var scope = globalScope();
      var parser = null;
      if (typeof scope.DOMParser === "function") {
        try {
          parser = new scope.DOMParser();
        } catch (err) {
          parser = null;
        }
      }
      if (!parser || typeof parser.parseFromString !== "function") return null;
      var parsed = null;
      try {
        parsed = parser.parseFromString(text, "image/svg+xml");
      } catch (err) {
        parsed = null;
      }
      var root = parsed && parsed.documentElement ? parsed.documentElement : null;
      if (!root || artTag(root) !== "svg") return null;
      var drawn = { root: root, rigid: [], layers: [], joints: null };
      artScrub(root, true, drawn);
      var pose = poseOfPosition(position);
      if (pose) {
        try {
          drawn.joints = Figure.solve(pose, 100).joints;
        } catch (err) {
          drawn.joints = null;
        }
      }
      return drawn;
    }

    function setStickFigure(on) {
      if (!els.figure) return;
      if (on) els.figure.removeAttribute("hidden");
      else els.figure.setAttribute("hidden", "hidden");
    }

    /* No art to show: the stick figure comes back and the layer is emptied. */
    function clearArt() {
      if (art.shown && art.shown.root) removeNode(art.shown.root, els.art);
      if (art.leaving && art.leaving.root) removeNode(art.leaving.root, els.art);
      art.shown = null;
      art.leaving = null;
      setStickFigure(true);
    }

    /* The chips over an art drawing: each layer group answers to the chip it
     * names, and skin has none, so it always stays. */
    function paintArtLayers() {
      var drawings = [];
      if (art.shown) drawings.push(art.shown);
      if (art.leaving) drawings.push(art.leaving);
      for (var d = 0; d < drawings.length; d += 1) {
        var groups = drawings[d].drawn.layers;
        if (!groups) continue;
        for (var i = 0; i < groups.length; i += 1) {
          var chip = ART_LAYERS[groups[i].layer];
          var on = !isStr(chip) || state[chip] === true;
          if (on) groups[i].node.removeAttribute("display");
          else groups[i].node.setAttribute("display", "none");
        }
      }
    }

    function artNumber(value) {
      var n = Number(value);
      if (!isFinite(n)) return "0";
      return String(Math.round(n * 1000) / 1000);
    }

    function artJoint(joints, name) {
      var joint = joints && joints[name] ? joints[name] : null;
      return joint && typeof joint.x === "number" && typeof joint.y === "number" ? joint : null;
    }

    /* The transform that carries one segment from where the art file drew it to
     * where the figure has it now: the span's midpoint moves and its angle
     * turns. A segment keeps its length, so nothing is scaled. Null is the
     * identity, which the caller writes as "no transform". */
    function segmentTransform(span, fromJoints, toJoints) {
      if (!span) return null;
      var a1 = artJoint(fromJoints, span[0]);
      var a2 = artJoint(fromJoints, span[1]);
      var b1 = artJoint(toJoints, span[0]);
      var b2 = artJoint(toJoints, span[1]);
      if (!a1 || !a2 || !b1 || !b2) return null;
      var ax = (a1.x + a2.x) / 2;
      var ay = (a1.y + a2.y) / 2;
      var bx = (b1.x + b2.x) / 2;
      var by = (b1.y + b2.y) / 2;
      var turn = (Math.atan2(b2.y - b1.y, b2.x - b1.x) - Math.atan2(a2.y - a1.y, a2.x - a1.x)) * 180 / Math.PI;
      while (turn > 180) turn -= 360;
      while (turn < -180) turn += 360;
      if (Math.abs(turn) < 0.01 && Math.abs(bx - ax) < 0.01 && Math.abs(by - ay) < 0.01) return null;
      return "translate(" + artNumber(bx) + " " + artNumber(by) + ") rotate(" + artNumber(turn) +
        ") translate(" + artNumber(-ax) + " " + artNumber(-ay) + ")";
    }

    /* Every rigid part of one drawing, moved with its segment. */
    function moveRigid(drawing, joints) {
      var list = drawing.drawn ? drawing.drawn.rigid : null;
      if (!list || !joints) return;
      for (var i = 0; i < list.length; i += 1) {
        var item = list[i];
        var transform = segmentTransform(item.span, drawing.drawn.joints, joints);
        if (transform) item.node.setAttribute("transform", transform);
        else item.node.removeAttribute("transform");
      }
    }

    /* Show one drawing, and let the one it replaces fade out under it. */
    function showArt(drawn, position) {
      if (!drawn) {
        clearArt();
        return;
      }
      if (art.shown && art.shown.drawn === drawn) return;
      if (art.leaving && art.leaving.drawn !== drawn) {
        removeNode(art.leaving.root, els.art);
        art.leaving = null;
      }
      if (art.shown) art.leaving = art.shown;
      art.shown = { drawn: drawn, position: position, root: drawn.root };
      /* A drawing arriving over another one fades in; the first one is simply
       * there, so opening a card never starts on an empty frame. */
      var crossFade = !!art.leaving && !reduced;
      drawn.root.setAttribute("opacity", crossFade ? "0" : "1");
      if (drawn.root.parentNode !== els.art) els.art.appendChild(drawn.root);
      setStickFigure(false);
      paintArtLayers();
      paintArt();
    }

    /* One beat of the art: rigid parts follow their segment from the pose their
     * file was drawn at to the pose on screen, and the drawing being replaced
     * cross-fades out. Reduced motion does neither: the drawing is swapped. */
    function paintArt() {
      if (!art.shown) return;
      var snap = clock.state();
      var segment = segments[snap.segmentIndex] || segments[0];
      var pose = poseAt(segment, snap.segmentElapsed);
      var joints = null;
      if (pose && !reduced) {
        try {
          joints = Figure.solve(pose, 100).joints;
        } catch (err) {
          joints = null;
        }
      }
      if (art.leaving) {
        moveRigid(art.leaving, joints);
        if (reduced) {
          removeNode(art.leaving.root, els.art);
          art.leaving = null;
        }
      }
      moveRigid(art.shown, joints);
      if (!art.leaving) {
        art.shown.root.setAttribute("opacity", "1");
        return;
      }
      var span = Math.min(TWEEN_SECONDS, segment.seconds);
      var into = typeof snap.segmentElapsed === "number" && isFinite(snap.segmentElapsed) ? snap.segmentElapsed : 0;
      var t = span > 0 ? Math.min(1, Math.max(0, into / span)) : 1;
      art.shown.root.setAttribute("opacity", String(t));
      art.leaving.root.setAttribute("opacity", String(1 - t));
      if (t >= 1) {
        removeNode(art.leaving.root, els.art);
        art.leaving = null;
        art.shown.root.setAttribute("opacity", "1");
      }
    }

    /* Ask the route for one position's art, once. A miss is remembered, so a
     * step back to it never asks again; a card with no fetch (or no entry id)
     * simply has no art. */
    function requestArt(key, position) {
      var hit = art.cache[key];
      if (hit === "none") {
        showArt(null);
        return;
      }
      if (hit === "loading") return;
      if (hit) {
        showArt(hit, position);
        return;
      }
      var scope = globalScope();
      if (typeof scope.fetch !== "function" || entryKey === "") {
        art.cache[key] = "none";
        showArt(null);
        return;
      }
      art.cache[key] = "loading";
      var token = art.token;
      var url = ART_URL + encodeURIComponent(entryKey) + "/" + position + ".svg";
      var pending = null;
      try {
        pending = scope.fetch(url, {
          credentials: "same-origin",
          headers: { Accept: "image/svg+xml" }
        });
      } catch (err) {
        art.cache[key] = "none";
        showArt(null);
        return;
      }
      Promise.resolve(pending).then(function (res) {
        if (!res || res.ok !== true || typeof res.text !== "function") return null;
        return res.text();
      }).then(function (text) {
        if (destroyed || token !== art.token) return;
        var drawn = text ? buildArt(text, position) : null;
        art.cache[key] = drawn || "none";
        if (art.want === key) showArt(drawn, position);
      }).catch(function () {
        if (destroyed || token !== art.token) return;
        art.cache[key] = "none";
        if (art.want === key) showArt(null);
      });
    }

    /* Want the art for the position the card is on now. */
    function wantArt(position) {
      if (destroyed) return;
      var key = entryKey + "/" + position;
      if (art.want === key) return;
      art.want = key;
      requestArt(key, position);
    }

    /* ---------- the sheet ---------- */

    var sheetNode = null;
    var sheetBody = null;
    var sheetClose = null;
    /* Whatever had focus when the sheet opened, so closing hands it back. */
    var sheetOpener = null;
    var sheetKeysLive = false;
    /* The step index the sheet body was last built for. The sheet says the same
     * thing for the whole of one hold, so a tick inside that step leaves it be. */
    var sheetStep = -1;

    /* The parts one section lists: the main part first in Muscles, then the
     * parts that work and the parts that lengthen. The row's words are the
     * record's approved name and anatomical name (partRecord), so an art-only id
     * is listed as the record it replaces and one that replaces none is not
     * listed at all. */
    function structuresOf(layer) {
      var out = [];
      var seen = Object.create(null);
      function add(id) {
        var part = partRecord(id);
        if (!part || part.layer !== layer) return;
        var key = isStr(part.id) ? part.id : id;
        if (seen[key]) return;
        seen[key] = true;
        out.push(part);
      }
      if (layer === "muscle") add(record.main);
      var ids = layer === "muscle" ? workingIds.concat(lengtheningIds)
        : (layer === "bone" ? listOf(record, "bones") : listOf(record, "nerves"));
      for (var i2 = 0; i2 < ids.length; i2 += 1) add(ids[i2]);
      return out;
    }

    function structureRow(part) {
      var row = build("div", "structure");
      row.className = "rb-learn-structure";
      var name = doc.createElement("strong");
      name.setAttribute("data-role", "structure-name");
      name.textContent = isStr(part.name) ? part.name : "";
      var anatomical = doc.createElement("span");
      anatomical.setAttribute("data-role", "structure-anatomical");
      anatomical.className = "rb-muted rb-fine";
      anatomical.textContent = isStr(part.anatomical) ? part.anatomical : "";
      row.appendChild(name);
      row.appendChild(anatomical);
      return row;
    }

    /* The sheet's own content: the entry's why line, then one section per layer
     * the record names. A layer the record says nothing about has no section. */
    function paintSheetBody() {
      if (!sheetBody) return;
      sheetStep = clock.state().segmentIndex;
      while (sheetBody.firstChild) sheetBody.removeChild(sheetBody.firstChild);
      if (isStr(record.why)) {
        var why = build("p", "why");
        why.className = "rb-learn-why";
        why.textContent = record.why;
        sheetBody.appendChild(why);
      }
      for (var i3 = 0; i3 < SECTION_ORDER.length; i3 += 1) {
        var parts = structuresOf(SECTION_ORDER[i3].layer);
        if (parts.length === 0) continue;
        var section = build("div", "section");
        section.setAttribute("data-section", SECTION_ORDER[i3].layer);
        var head = build("div", "section-title");
        head.className = "rb-eyebrow";
        head.textContent = SECTION_ORDER[i3].heading;
        section.appendChild(head);
        for (var j = 0; j < parts.length; j += 1) section.appendChild(structureRow(parts[j]));
        sheetBody.appendChild(section);
      }
    }

    function buildSheet() {
      sheetNode = build("div", "sheet");
      sheetNode.className = "rb-learn-sheet";
      sheetNode.setAttribute("role", "dialog");
      sheetNode.setAttribute("aria-modal", "true");
      var panel = build("div", "sheet-panel");
      panel.className = "rb-learn-sheet-panel";
      sheetBody = build("div", "sheet-body");
      var close = build("button", "sheet-close");
      close.setAttribute("type", "button");
      close.className = "rb-btn rb-btn-ghost";
      close.textContent = backText;
      close.addEventListener("click", closeSheet);
      sheetClose = close;
      panel.appendChild(sheetBody);
      panel.appendChild(close);
      sheetNode.appendChild(panel);
    }

    var sheetOpen = false;

    /* Whether a node is still inside the card's host, so focus is never handed
     * to something the page has already taken away. */
    function onHost(node) {
      var at = node;
      while (at) {
        if (at === host) return true;
        at = at.parentNode;
      }
      return false;
    }

    /* Back to where the reader was before the sheet, or to the button that opens
     * it when that element is gone. */
    function returnFocus() {
      var target = sheetOpener && onHost(sheetOpener) ? sheetOpener : els.anatomy;
      sheetOpener = null;
      if (target && onHost(target) && typeof target.focus === "function") target.focus();
    }

    /* Escape only, and only while the sheet is up; every other key is left to
     * whoever else listens for it. */
    function onSheetKey(ev) {
      if (!sheetOpen) return;
      if (!ev || ev.key !== "Escape") return;
      closeSheet();
    }

    function listenForEscape() {
      if (sheetKeysLive) return;
      if (!doc || typeof doc.addEventListener !== "function") return;
      sheetKeysLive = true;
      doc.addEventListener("keydown", onSheetKey);
    }

    function forgetEscape() {
      if (!sheetKeysLive) return;
      sheetKeysLive = false;
      if (doc && typeof doc.removeEventListener === "function") {
        doc.removeEventListener("keydown", onSheetKey);
      }
    }

    function openSheet() {
      if (sheetOpen) return;
      sheetOpen = true;
      sheetOpener = doc.activeElement || null;
      buildSheet();
      paintSheetBody();
      append(sheetNode);
      listenForEscape();
      if (sheetClose && typeof sheetClose.focus === "function") sheetClose.focus();
    }

    function closeSheet() {
      if (!sheetOpen) return;
      sheetOpen = false;
      forgetEscape();
      var node = sheetNode;
      sheetNode = null;
      sheetBody = null;
      sheetClose = null;
      for (var i4 = nodes.length - 1; i4 >= 0; i4 -= 1) {
        if (nodes[i4] === node) nodes.splice(i4, 1);
      }
      removeNode(node, host);
      returnFocus();
    }

    els.anatomy.addEventListener("click", openSheet);

    /* ---------- painting ---------- */

    function poseAt(segment, elapsed) {
      if (!segment) return null;
      if (reduced) return segment.toPose;
      var span = Math.min(TWEEN_SECONDS, segment.seconds);
      var into = typeof elapsed === "number" && isFinite(elapsed) && elapsed > 0 ? elapsed : 0;
      var t = span > 0 ? Math.min(1, into / span) : 1;
      try {
        return Figure.tween(segment.fromPose, segment.toPose, t);
      } catch (err) {
        return segment.toPose;
      }
    }

    function paintFigure() {
      var snap = clock.state();
      var segment = segments[snap.segmentIndex] || segments[0];
      if (!segment) return;
      var pose = poseAt(segment, snap.segmentElapsed);
      if (!pose) return;
      var markup = "";
      try {
        markup = Figure.poseSvg(pose, decorationFor(segment));
      } catch (err) {
        markup = "";
      }
      els.figure.innerHTML = markup;
      /* The art, if a drawing for this position is up, then follows the beat. */
      paintArt();
    }

    function paintChips() {
      for (var i5 = 0; i5 < chipNodes.length; i5 += 1) {
        chipNodes[i5].node.setAttribute("aria-pressed", state[chipNodes[i5].key] ? "true" : "false");
      }
      paintArtLayers();
    }

    function paintSteps() {
      var index = clock.state().segmentIndex;
      for (var i6 = 0; i6 < stepNodes.length; i6 += 1) {
        if (i6 === index) stepNodes[i6].node.setAttribute("aria-current", "true");
        else stepNodes[i6].node.removeAttribute("aria-current");
      }
    }

    function paint() {
      /* The key position the current step holds, and the art for it. A step
       * that names a position already fetched never asks the route again. */
      var index = clock.state().segmentIndex;
      wantArt(Number.isInteger(positions[index]) ? positions[index] : 0);
      paintFigure();
      paintSteps();
      /* Rebuild the sheet's body only when the step it names has changed (or when
       * it has just been opened), never on every clock tick: replacing its nodes
       * under a reader's finger for nothing is what this avoids. */
      if (sheetOpen && sheetStep !== clock.state().segmentIndex) paintSheetBody();
    }

    /* ---------- moving, and the beat ---------- */

    function select(index) {
      if (!Number.isInteger(index)) return;
      try {
        clock.seek(index);
      } catch (err) {
        return;
      }
      if (clock.state().paused) clock.play();
      paint();
    }

    var intervalId = null;
    var intervalLive = false;
    var destroyed = false;

    /* The last step is followed by the first, for as long as the card is up. */
    function onTick() {
      if (destroyed) return;
      clock.tick();
      if (clock.state().ended) {
        try {
          clock.seek(0);
          clock.play();
        } catch (err) {
          /* a clock that will not loop stays where it is */
        }
      }
      paint();
    }

    function startInterval() {
      if (intervalLive) return;
      intervalLive = true;
      intervalId = setIntervalFn(onTick, TICK_MS);
    }

    function destroy() {
      if (destroyed) return;
      destroyed = true;
      /* Before the listeners go: a request already in the air must paint
       * nothing when it lands. */
      art.token += 1;
      clearArt();
      art.cache = Object.create(null);
      art.want = "";
      if (intervalLive) {
        clearIntervalFn(intervalId);
        intervalLive = false;
        intervalId = null;
      }
      els.anatomy.removeEventListener("click", openSheet);
      for (var i7 = 0; i7 < chipNodes.length; i7 += 1) {
        chipNodes[i7].node.removeEventListener("click", chipNodes[i7].handler);
      }
      for (var i8 = 0; i8 < stepNodes.length; i8 += 1) {
        stepNodes[i8].node.removeEventListener("click", stepNodes[i8].handler);
      }
      if (sheetOpen) {
        /* The card is being taken down, so there is nothing to hand focus back
         * to: only the Escape listener is forgotten. */
        sheetOpen = false;
        forgetEscape();
      }
      sheetStep = -1;
      sheetNode = null;
      sheetBody = null;
      sheetClose = null;
      nodes.length = 0;
      chipNodes.length = 0;
      stepNodes.length = 0;
      clearHost(host);
    }

    function chips() {
      return {
        skeleton: state.skeleton,
        muscles: state.muscles,
        nerves: state.nerves,
        labels: state.labels
      };
    }

    paintChips();
    paint();
    clock.play();
    startInterval();

    return { destroy: destroy, select: select, chips: chips };
  }

  return {
    STEP_SECONDS: STEP_SECONDS,
    TICK_MS: TICK_MS,
    CHIPS_KEY: CHIPS_KEY,
    mount: mount
  };
});
