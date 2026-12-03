# Anatomy art (`server/moves/anatomy/art/`)

Developer notes for the P17 art loader. Nothing here is shown to a reader of the
app: the words a reader sees come from the library entry and the anatomy
vocabulary, never from these files.

## Layout

    art/<entryId>/<position>.svg

- `<entryId>` is a library entry id (`server/moves/library/<entryId>.json`), and
  only an entry the served library carries can have art.
- `<position>` is one of the entry's key positions: the index into the entry's
  `poses` array, and `0` for a single-pose entry (which has no `poses` array).
  A flow, a walk or a routine has no key positions and so no art.
- The route is `GET /api/ramble/moves/art/<entryId>/<position>.svg`
  (`panel/routes.js`). A file that is missing, over the size budget or not a
  regular file answers a plain 404, and the Learn card shows the stick figure.

Art arrives in batches, one small PR per batch of about five entries; the
loader is here first, so this directory may hold nothing but this file.

## Budget

At most **600 KB (614,400 bytes) uncompressed** per file (owner decision
2026-12-01). The route gzips a file once per (path, mtime) and sends that copy
when the request accepts gzip. A file over the budget is treated as absent.

## Coordinate frame

Each file is drawn in the coordinates `RambleFigure.solve(<its pose>, 100)`
returns: the hip joint at `(0, 0)`, `y` negative upwards, the figure 100 units
tall, both sides of the body in one sagittal plane. Its own `viewBox` frames the
drawing. That is what lets the Learn card move a rigid part with the segment it
belongs to (below) without rescaling anything.

## Layers and ids

Four groups, one per layer, each marked with its layer's id (`data-layer`
with the same name is accepted for a drawing made before the pipeline wrote
ids):

- `<g id="skin">`, `<g id="skeleton">`, `<g id="muscles">`, `<g id="nerves">`.

The Learn card's Skeleton, Muscles and Nerves chips show and hide the matching
layer group, so a file that draws a layer without the group cannot be toggled.

Inside them, paths carry three names:

- `id`: the body outline is `skin-outline`; a structure is
  `<part-id>--FJ<digits>`, where `<part-id>` is an anatomy vocabulary id from
  `../vocab.json` (`radius--FJ3277`, `foot-bones--FJ3364`) or one of the
  pipeline's own finer ids (`../art-parts.json`, below), and the atlas figure
  carries a trailing `M` when it has one (`back-extensors--FJ1545M`); a nerve
  path is named by its bare vocabulary id (`sciatic-nerve`, `median-nerve`). Any
  other id is dropped.
- `data-vocab`: the structure's part id — a vocabulary id, one of the
  pipeline's own finer ids, or the one word `skin` for the body outline, which
  is not a vocabulary record, so the loader accepts it by name. This — never the
  `id` — is how the card knows which part a path draws.
- `data-part`: the structure's own name from the atlas (`tarsal bone`), plain
  text: letters, digits, space and `, ( ) ' . -`, at most 80 characters.

### The pipeline's own finer ids (`../art-parts.json`)

The P17 pipeline splits five vocabulary records more finely than the vocabulary
itself does: `skull` into its bones, the tooth row and the hyoid, `rib-cage`
into each rib, the sternum and the costal cartilages, and the three spine
records into their vertebrae. Those ids are listed in `../art-parts.json`, each
mapped to the one vocabulary record it stands in for, or to `null` when it
stands in for none (the hyoid bone). The file carries ids only, never a name:
nothing in it is shown to a reader, and no vocabulary record is replaced by it.

The loader reads such a part as the record it replaces, so
`vertebra-c3--FJ2` moves with `cervical-spine` and a rib with `rib-cage`. A part
mapped to `null` is drawn and is never highlighted or carried by a segment.
`panel/routes.js` serves the map beside the vocabulary (`parts` in the
`/api/ramble/moves/anatomy` answer), so the panel keeps no second copy of it.

A vocab record that names exactly one `segments` entry is *rigid*: the card
moves that path with the segment (a translate plus a rotate between the pose the
file was drawn at and the pose on screen). A record with two or more segments,
and anything in `skin`, is cross-faded instead.

`class="far"` marks a part on the far side, drawn fainter. It is the only class
value the card keeps; any other is dropped.

## What the files may contain

`tests/ramble-moves-art.test.js` pins all of it:

- `<title>` and `<desc>` are dropped, whole, before a file reaches the page: a
  root `<title>` is a hover tooltip in a browser, and together they would be the
  drawing's accessible name and description, built out of art words.
  `<metadata>` is kept on the node because that is where the licence line
  travels, and nothing reads it: it is not drawn and it is not announced. The
  inserted root is `aria-hidden="true"` with `focusable="false"` and no role,
  so the card's own approved labels and chips are the accessible content;
- no `<script>`, no `<foreignObject>`, no `href` or `xlink:href`, no `on*`
  attribute, and no external `url(...)` — an internal `url(#id)` is allowed,
  with an id of `[A-Za-z][A-Za-z0-9_-]{0,63}`;
- no backslash anywhere: a CSS escape (`\75 rl(`) reaches the browser as
  `url(`, so a value carrying one is dropped whatever it looks like;
- no `style` attribute (the card keeps none), and the only colour-taking
  attributes are `fill` and `stroke`: a hex colour (`#rgb`, `#rrggbb`,
  `#rrggbbaa`), `none`, `currentColor`, a keyword from the card's short fixed
  list, or `url(#id)` for a gradient in the same file, and anything else drops
  the attribute;
- `opacity`, `fill-opacity` and `stroke-opacity` hold a number from 0 to 1 and
  nothing else;
- `id` follows the rule above; `data-vocab` names a part id the loader knows (a
  vocabulary id, one of `../art-parts.json`'s, or `skin`); `data-part` is plain
  bounded text, kept on the node and never read (no label, tooltip or accessible
  name comes from it); `class` is `far` or absent;
- the file is inside the budget.

The card parses the file with `DOMParser` as `image/svg+xml` and then keeps only
the elements and attributes it knows how to draw, so a file that slipped a
hostile construct through would still draw nothing that can run or load.

## Licence

See `../ATTRIBUTION.md` — the drawing is derived from BodyParts3D (CC BY 4.0)
and the credit line there must travel with the art.