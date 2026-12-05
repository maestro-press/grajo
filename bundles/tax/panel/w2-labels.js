/**
 * Crow Tax — Plain-language W-2 details for the dashboard panel.
 *
 * A Box 12 code on its own tells a person nothing, so every code shown in the
 * panel is preceded by what it means in ordinary words.
 */

const BOX12_LABELS = {
  D: "401(k) pre-tax contributions",
  E: "403(b) pre-tax contributions",
  G: "457(b) pre-tax contributions",
  AA: "Roth 401(k) after-tax contributions",
  BB: "Roth 403(b) after-tax contributions",
  EE: "Roth 457(b) after-tax contributions",
  W: "Employer contribution to your HSA",
  DD: "Cost of employer health coverage (informational)",
  TP: "Qualified tips (2026 W-2 code)",
  TT: "Qualified overtime premium (2026 W-2 code)",
  TA: "New 2026 code TA — meaning to be confirmed against the final 2026 W-2 instructions",
};

/**
 * Plain-language meaning of a Box 12 code.
 */
export function box12Label(code) {
  const key = String(code || "").trim().toUpperCase();
  return BOX12_LABELS[key] || `Unrecognized code ${code} — ask Crow what it means`;
}

// A W-2 belongs to one person; other documents may belong to both.
const PERSON_OWNERS = ["taxpayer", "spouse"];
const SHARED_DOC_OWNERS = ["taxpayer", "spouse", "joint"];

/**
 * Read the owner tag a document row may hold.
 *
 * A W-2 belongs to one person (the taxpayer or the spouse), so a shared tag is
 * refused with a plain explanation instead of being stored. Other document
 * types may belong to both people. No tag at all means the taxpayer's own.
 *
 * @param {string} docType - the row's doc_type
 * @param {string|undefined} owner - the tag from the form or the API call
 * @returns {{ ok: true, owner: string } | { ok: false, error: string }}
 */
export function normalizeW2Owner(docType, owner) {
  const isW2 = String(docType || "").trim().toLowerCase() === "w2";
  const raw = owner === undefined || owner === null ? "" : String(owner).trim().toLowerCase();

  if (raw === "") return { ok: true, owner: "taxpayer" };

  if (isW2) {
    if (raw === "joint") {
      return { ok: false, error: "A W-2 belongs to one person, so it cannot be shared: pick taxpayer or spouse." };
    }
    if (!PERSON_OWNERS.includes(raw)) {
      return { ok: false, error: "A W-2 belongs to one person: pick taxpayer or spouse." };
    }
    return { ok: true, owner: raw };
  }

  if (!SHARED_DOC_OWNERS.includes(raw)) {
    return { ok: false, error: "Owner must be taxpayer, spouse or joint." };
  }
  return { ok: true, owner: raw };
}

/**
 * Read-only W-2 detail block: whose form it is, each Box 12 code in plain
 * language, the Box 14 entries and the Box 14b occupation code.
 *
 * @param {object} data - extracted or stored W-2 data
 * @param {(text: string) => string} escapeHtml - the dashboard's escaper
 * @returns {string} HTML
 */
export function renderW2Details(data, escapeHtml) {
  const w2 = data || {};
  const esc = typeof escapeHtml === "function" ? escapeHtml : (value) => String(value);
  const owner = w2.owner === "spouse" ? "Spouse" : "Taxpayer";
  const rows = [];

  rows.push(
    `<div style="font-size:0.85rem; margin-bottom:0.35rem;">` +
    `<strong>Whose W-2: ${esc(owner)}</strong></div>`
  );

  const code12 = Array.isArray(w2.code12) ? w2.code12 : [];
  if (code12.length > 0) {
    rows.push(
      `<div style="font-size:0.85rem; margin-bottom:0.2rem;">Box 12 — codes on this W-2:</div>` +
      `<ul style="margin:0 0 0.5rem 1.1rem; padding:0; font-size:0.85rem;">` +
      code12.map((entry) => {
        const amount = typeof entry?.amount === "number" ? `$${entry.amount.toFixed(2)}` : esc(String(entry?.amount ?? ""));
        return `<li>${esc(box12Label(entry?.code))} (code ${esc(String(entry?.code ?? ""))}) — ${amount}</li>`;
      }).join("") +
      `</ul>`
    );
  }

  const box14a = Array.isArray(w2.box14a) ? w2.box14a : [];
  if (box14a.length > 0) {
    rows.push(
      `<div style="font-size:0.85rem; margin-bottom:0.2rem;">Box 14 — other amounts reported for information:</div>` +
      `<ul style="margin:0 0 0.5rem 1.1rem; padding:0; font-size:0.85rem;">` +
      box14a.map((entry) => {
        const amount = typeof entry?.amount === "number" ? `$${entry.amount.toFixed(2)}` : esc(String(entry?.amount ?? ""));
        const note = /414\s*\(h\)/i.test(String(entry?.description || ""))
          ? ` <span style="color:var(--text-muted);">— Pension contribution reported for information; ` +
            `it is not added to Box 1 wages</span>`
          : "";
        return `<li>${esc(String(entry?.description ?? ""))}: ${amount}${note}</li>`;
      }).join("") +
      `</ul>`
    );
  }

  if (w2.box14b) {
    rows.push(
      `<div style="font-size:0.85rem; margin-bottom:0.2rem;">Tipped occupation code (Box 14b): ` +
      `${esc(String(w2.box14b))}</div>`
    );
  }

  return `<div style="margin:0.5rem 0; padding:0.5rem 0.75rem; border:1px solid var(--border); border-radius:6px;">` +
    rows.join("") +
    `</div>`;
}