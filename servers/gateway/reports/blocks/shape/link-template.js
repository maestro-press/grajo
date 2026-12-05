/**
 * The `link_template` block: build one link per item from the item's own fields, onto a host the report
 * already has approved. The motivating case is an SEC filing page built from `accessionNumber` and
 * `primaryDocument`.
 *
 * Settings: `{field, template}`. `field` is the NAME OF THE ITEM FIELD THE LINK IS WRITTEN TO (letters,
 * digits and `_`, at most 32, starting with a letter; an existing field of that name is replaced).
 * `template` is at most 512 characters of printable ASCII: an `https://` URL whose host is written out
 * literally (an exact lower-case DNS name, no userinfo, no port, no IP), then a path, with `{name}`
 * placeholders allowed ONLY after the host (in the path or the query), at most 8 of them. `name` is an
 * item key or a dotted path into its objects. The one filter is `{name|nodash}`, which removes `-`
 * (an EDGAR accession number, `0001045810-24-000316`, is `000104581024000316` in the URL).
 * NOTE: the EDGAR URL form in the docs example is UNVERIFIED against SEC documentation.
 *
 * SUBSTITUTION. Each value (a string or a finite number, at most 512 characters) goes through
 * `encodeURIComponent`, so a value cannot add a `/`, `?`, `#`, `@`, `:`, `\`, a space or a newline; the
 * host comes from the template alone, never from a field. A value that is exactly `.` or `..` is
 * refused (a dot segment would climb the path). The result must be at most 2048 characters and parse
 * as an https URL on the template's own host with no userinfo or port, and that parsed host is asked
 * of the report's host approvals AGAIN at run time (`link_host_unapproved`).
 *
 * A missing, empty or unusable value means no link for that item (`link_value_missing`,
 * `link_value_invalid`; one warning per code per run). At most one link per item, and at most
 * `MAX_LINKS_PER_BLOCK` (500) links per block (`links_capped`): `allowed_links_json` is digested into
 * the mail seal and silently truncates at 2000 (artifact-bridge.js), so no block may fill it.
 *
 * SEAL. The block is SOURCE-BEARING: its output becomes a mailable allowed link (every string field of a
 * trusted item is one, document.js `itemLinks`), so the template sits in the owner-tapped `sourcesHash`;
 * otherwise a bot could mint a link to any approved host's path at will. The host is sealed by the host
 * approval. The links land in `allowed_links_json` through the same `itemLinks` path every item field
 * uses, so mail carries only links on that list. An item a custom step produced keeps its untrusted
 * mark (untrusted-items.js), so its link does not join the list.
 */
import { isIP } from "node:net";
import { carryUntrusted } from "../../untrusted-items.js";
import { sourceHostApproved } from "../sources/http-json.js";

export const MAX_LINKS_PER_BLOCK = 500;
export const TEMPLATE_MAX_CHARS = 512;
export const MAX_PLACEHOLDERS = 8;
export const LINK_MAX_CHARS = 2048;
export const VALUE_MAX_CHARS = 512;

const FIELD_RE = /^[A-Za-z][A-Za-z0-9_]{0,31}$/;
const PRINTABLE_ASCII = /^[\x21-\x7e]+$/;
const LABEL_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const NAME_RE = /^[A-Za-z_][A-Za-z0-9_]*(?:\.[A-Za-z_][A-Za-z0-9_]*)*$/;
// A field named like an Object.prototype member would shadow it on the item; `__` names are never fields.
const RESERVED_FIELDS = Object.freeze([
  "toString", "valueOf", "hasOwnProperty", "isPrototypeOf", "propertyIsEnumerable", "toLocaleString",
  "constructor", "toJSON",
]);
const KNOWN_KEYS = Object.freeze(["field", "template"]);

function isPlainObject(value) {
  return value != null && typeof value === "object" && !Array.isArray(value);
}

/** The item reader the shape blocks share: an item's own key, or a dotted path into its objects. */
function readField(item, field) {
  if (item == null || typeof field !== "string" || !field) return undefined;
  if (Object.hasOwn(item, field)) return item[field];
  let cursor = item;
  for (const part of field.split(".")) {
    if (cursor == null || typeof cursor !== "object" || !Object.hasOwn(cursor, part)) return undefined;
    cursor = cursor[part];
  }
  return cursor;
}

/**
 * Split a template into its literal host and the rest (path and query), or an error token.
 * @returns {{host: string, rest: string}|{error: string}}
 */
function splitTemplate(template) {
  if (typeof template !== "string" || !template || template.length > TEMPLATE_MAX_CHARS) return { error: "template" };
  if (!PRINTABLE_ASCII.test(template)) return { error: "template" };
  if (template.includes("#")) return { error: "template" };
  const match = /^([A-Za-z][A-Za-z0-9+.-]*):\/\/([^/?]*)(.*)$/.exec(template);
  if (!match) return { error: "template.origin" };
  const [, scheme, authority, rest] = match;
  if (scheme !== "https") return { error: "template.origin" };
  // The authority must be exactly one literal lower-case DNS name: this refuses userinfo (`@`), a port
  // (`:`), a placeholder (`{`), an IP, a single label and an upper-case spelling in one rule.
  const labels = authority.split(".");
  if (labels.length < 2 || isIP(authority) || !labels.every((label) => LABEL_RE.test(label))) {
    return { error: "template.origin" };
  }
  if (!/^[a-z][a-z0-9-]*$/.test(labels[labels.length - 1])) return { error: "template.origin" };
  if (!rest.startsWith("/")) return { error: "template" };
  return { host: authority, rest };
}

/** The placeholders of the path-and-query part, or an error token. */
function placeholdersOf(rest) {
  const found = [];
  for (const match of rest.matchAll(/\{([^{}]*)\}/g)) {
    const [name, ...filters] = match[1].split("|");
    if (!NAME_RE.test(name)) return { error: "template.placeholder" };
    if (filters.length > 1 || (filters.length === 1 && filters[0] !== "nodash")) return { error: "template.placeholder" };
    found.push({ token: match[0], name, nodash: filters.length === 1 });
  }
  if (rest.replace(/\{[^{}]*\}/g, "").match(/[{}]/)) return { error: "template.placeholder" };
  if (found.length < 1 || found.length > MAX_PLACEHOLDERS) return { error: "template.placeholder" };
  return { found };
}

/**
 * Is any literal path or query segment a dot segment once percent-decoded (`%2e%2e`, `.%2E`)? Decoded
 * up to three times so a double-encoded spelling is caught too; a bad escape counts as refused.
 */
function hasDotSegment(literal) {
  for (const segment of literal.split(/[/?]/)) {
    let current = segment;
    for (let i = 0; i < 4; i += 1) {
      if (current === "." || current === "..") return true;
      let next;
      try {
        next = decodeURIComponent(current);
      } catch {
        return true;
      }
      if (next === current) break;
      current = next;
    }
  }
  return false;
}

function validate(settings) {
  if (!isPlainObject(settings)) return ["settings"];
  const errors = [];
  if (Object.keys(settings).some((key) => !KNOWN_KEYS.includes(key))) errors.push("settings");
  if (typeof settings.field !== "string" || !FIELD_RE.test(settings.field)
    || settings.field.startsWith("__") || RESERVED_FIELDS.includes(settings.field)) errors.push("field");
  const split = splitTemplate(settings.template);
  if (split.error) {
    errors.push(split.error);
  } else {
    const literal = split.rest.replace(/\{[^{}]*\}/g, "x");
    if (hasDotSegment(literal)) errors.push("template");
    const parsed = placeholdersOf(split.rest);
    if (parsed.error) errors.push(parsed.error);
  }
  return errors;
}

/** One value into its URL-safe form: a string, or `{missing: true}` / `{invalid: true}`. */
function encodeValue(value, nodash) {
  if (value === undefined || value === null) return { missing: true };
  let textValue;
  if (typeof value === "string") textValue = value;
  else if (typeof value === "number" && Number.isFinite(value)) textValue = String(value);
  else return { invalid: true };
  if (nodash) textValue = textValue.replace(/-/g, "");
  if (textValue === "") return { missing: true };
  if (textValue.length > VALUE_MAX_CHARS) return { invalid: true };
  if (textValue === "." || textValue === "..") return { invalid: true };
  try {
    return { text: encodeURIComponent(textValue) };
  } catch {
    return { invalid: true }; // a lone surrogate
  }
}

async function run(ctx, input) {
  const items = Array.isArray(input?.items) ? input.items : [];
  const settings = isPlainObject(ctx?.block?.settings) ? ctx.block.settings : {};
  // A stored recipe that no longer validates builds nothing: the block's own check is the rule, not the save.
  const split = validate(settings).length === 0 ? splitTemplate(settings.template) : { error: "template" };
  if (split.error) return { items, warnings: ["link_template_invalid"] };
  const { found } = placeholdersOf(split.rest);

  const approvedHosts = new Map();
  const hostIsApproved = async (hostname) => {
    if (!approvedHosts.has(hostname)) {
      let ok = false;
      try {
        ok = (await sourceHostApproved(ctx, new URL(`https://${hostname}/`))) === true;
      } catch {
        ok = false;
      }
      approvedHosts.set(hostname, ok);
    }
    return approvedHosts.get(hostname);
  };
  if (!(await hostIsApproved(split.host))) return { items, warnings: ["link_host_unapproved"] };

  const warnings = new Set();
  let built = 0;
  const out = [];
  for (const item of items) {
    if (!isPlainObject(item)) {
      out.push(item);
      continue;
    }
    if (built >= MAX_LINKS_PER_BLOCK) {
      warnings.add("links_capped");
      out.push(item);
      continue;
    }
    let ok = true;
    let rest = split.rest;
    for (const { token, name, nodash } of found) {
      const encoded = encodeValue(readField(item, name), nodash);
      if (encoded.text === undefined) {
        warnings.add(encoded.missing ? "link_value_missing" : "link_value_invalid");
        ok = false;
        break;
      }
      rest = rest.replace(token, () => encoded.text);
    }
    let link = null;
    if (ok) {
      try {
        // Substitution can BUILD a dot segment from parts (`/{a}./x` with a=".", `/.{a}/x`), so the built
        // path is judged again, segment by segment and percent-decoded, before it is parsed.
        const builtPath = rest.split("?")[0];
        const parsed = new URL(`https://${split.host}${rest}`);
        const clean = !hasDotSegment(builtPath) && parsed.pathname === builtPath && parsed.protocol === "https:" && parsed.hostname === split.host
          && parsed.username === "" && parsed.password === "" && parsed.port === ""
          && parsed.hash === "" && parsed.href.length <= LINK_MAX_CHARS;
        if (!clean) warnings.add("link_value_invalid");
        else if (!(await hostIsApproved(parsed.hostname))) warnings.add("link_host_unapproved");
        else link = parsed.href;
      } catch {
        warnings.add("link_value_invalid");
      }
    }
    if (link === null) {
      out.push(item);
      continue;
    }
    built += 1;
    out.push(carryUntrusted(item, { ...item, [settings.field]: link }));
  }
  return { items: out, warnings: [...warnings] };
}

export const linkTemplateBlock = Object.freeze({
  type: "link_template",
  kind: "shape",
  sourceBearing: true,
  validate,
  run,
});
