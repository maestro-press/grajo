/**
 * The Box guide (`docs/guide/box.md`, phase 4) and the guide sidebar.
 *
 * The page is the owner-facing documentation for Box: the five setup steps, approving changes, the
 * pending list, tasks and comments, what a bot may do, disconnecting and backups. This file pins the
 * three things that would silently rot:
 *
 *   1. the page EXISTS with its front matter and the headings the rest of the docs cross-link to;
 *   2. the ENGLISH guide sidebar carries it (`docs/.vitepress/config.ts`), beside the other service
 *      guides — a page no sidebar lists is a page nobody finds;
 *   3. the page's own word for the changes-waiting list is the WORD THE BOX PAGE SHOWS
 *      (`boxFiles.pending.title`), so the guide can never tell the owner to look for a label the
 *      dashboard does not carry.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { translations } from "../servers/gateway/dashboard/shared/i18n.js";

const DOC = new URL("../docs/guide/box.md", import.meta.url);
const CONFIG = new URL("../docs/.vitepress/config.ts", import.meta.url);

test("the Box guide exists, with its front matter and its sections", () => {
  const page = readFileSync(DOC, "utf8");
  assert.ok(page.startsWith("---\ntitle: Box\n---\n"), "the front matter names the page");
  assert.ok(page.includes("\n# Box\n"), "the page's own heading");
  for (const heading of [
    "## Set it up",
    "### If your Box is managed by your organisation",
    "## Approving changes",
    "### Tasks and comments",
    "## Bots and Box",
    "## Disconnecting",
    "## Backups",
  ]) {
    assert.ok(page.includes(`\n${heading}\n`), `the guide carries "${heading}"`);
  }
});

test("the English guide sidebar links the Box page, beside the other service guides", () => {
  const cfg = readFileSync(CONFIG, "utf8");
  const entry = "{ text: 'Box', link: '/guide/box' }";
  assert.ok(cfg.includes(entry), "the sidebar entry is there");
  const mail = cfg.indexOf("{ text: 'Mail', link: '/guide/mail' }");
  const box = cfg.indexOf(entry);
  assert.ok(mail > 0, "the Mail guide is still listed");
  assert.ok(box > mail, "Box follows Mail, with the other service guides");
  assert.equal(cfg.split(entry).length - 1, 1, "one entry, not a second copy in another sidebar");
});

test("the guide's word for the waiting list is the one the Box page shows", () => {
  const page = readFileSync(DOC, "utf8");
  const label = translations["boxFiles.pending.title"].en;
  assert.ok(label && label !== "boxFiles.pending.title", "the label is a real sentence");
  assert.ok(page.includes(`**${label}**`), `the guide names the link as the page labels it: ${label}`);
});