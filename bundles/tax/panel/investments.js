/**
 * Crow Tax — the Investments section of the panel, as HTML.
 *
 * Pure: the data in, a string out (the caller passes its own `escapeHtml`). Every word on the
 * screen is a plain sentence or a label a person would use; nothing here prints a stored
 * record, an internal name or an id (ids and keys only ever sit inside form attributes).
 *
 * Screens:
 *   - home      the status view, the accounts (and a way to add one), what needs a cost, and the
 *               ways to bring something in
 *   - preview   what saving a file would do, with a choice beside every row that needs one;
 *               nothing is saved until "Save these"
 */

const SOURCE_CHOICES = [
  ["coinbase_history", "Coinbase transaction history (a CSV file)"],
  ["coinbase_fills", "Coinbase trading-engine fills (a CSV file)"],
  ["1099_statement", "Form 1099 statement (a PDF, or its text pasted in)"],
];

const ACCOUNT_TYPES = [
  ["taxable", "Regular (taxable) account"],
  ["ira", "Retirement (IRA)"],
  ["roth_ira", "Retirement (Roth IRA)"],
  ["employer_plan", "Retirement (employer plan)"],
];
const OWNERS = [["taxpayer", "Taxpayer"], ["spouse", "Spouse"], ["joint", "Joint"]];

const box = "margin:0.8rem 0; padding:0.8rem; border:1px solid var(--border); border-radius:8px;";
const input = "padding:0.3rem 0.5rem; border:1px solid var(--border); border-radius:4px; background:var(--bg); font-size:0.9rem;";
const small = "font-size:0.85rem; color:var(--text-muted);";

export function renderInvestments({ escapeHtml: esc, status, review, importId, message, problem, householdId } = {}) {
  const accounts = status?.accounts ?? [];
  const options = (pairs, selected) => pairs.map(([value, label]) =>
    `<option value="${esc(value)}"${value === selected ? " selected" : ""}>${esc(label)}</option>`).join("");
  // Every form says which household it is for, so a confirm or a cancel is checked against it.
  const hid = householdId ? `<input type="hidden" name="household_id" value="${esc(householdId)}" />` : "";
  const accountOptions = accounts.map((a) => `<option value="${esc(a.id)}">${esc(a.name)} (${esc(a.ownerText)})</option>`).join("");
  const banner = (text, color) => `<div style="${box} border-color:${color};">${esc(text)}</div>`;

  const parts = [];
  if (message) parts.push(banner(message, "var(--success, green)"));
  if (problem) parts.push(banner(problem, "var(--danger, red)"));
  if (review && importId) parts.push(renderPreview({ esc, review, importId, accounts, accountOptions, hid }));
  parts.push(renderHome({ esc, status, accounts, options, accountOptions, input, small, hid }));
  return parts.join("\n");
}

function table(esc, head, rows) {
  if (rows.length === 0) return "";
  return `<div class="table-scroll"><table class="table" style="font-size:0.9rem;">
    <thead><tr>${head.map((h) => `<th>${esc(h)}</th>`).join("")}</tr></thead>
    <tbody>${rows.join("")}</tbody></table></div>`;
}

function renderPreview({ esc, review, importId, accounts, accountOptions, hid }) {
  const heldSelect = (row, fallback = "skip") => `<select name="held:${esc(row.key)}" style="${input}">${
    row.options.map((o) => `<option value="${esc(o.value)}"${o.value === fallback ? " selected" : ""}>${esc(o.label)}</option>`).join("")
  }</select>`;
  const section = (title, intro, body) => (body ? `<h4 style="margin:1rem 0 0.3rem;">${esc(title)}</h4>${intro ? `<p style="${small} margin:0 0 0.4rem;">${esc(intro)}</p>` : ""}${body}` : "");

  const willWrite = table(esc, ["What will be saved"], review.willWrite.map((w) => `<tr><td>${esc(w.text)}${w.isNew ? "" : ` <span style="${small}">(already saved: this updates it)</span>`}</td></tr>`));
  const held = table(esc, ["Row", "Why it was held back", "What to do"], review.duplicates.map((d) =>
    `<tr><td>${esc(d.text)}</td><td>${esc(d.reason)}</td><td>${heldSelect(d)}</td></tr>`));
  const moved = table(esc, ["Row", "Why it was left alone", "What to do"], review.moved.map((m) =>
    `<tr><td>${esc(m.text)}</td><td>${esc(m.reason)}</td><td>${heldSelect(m, "leave")}</td></tr>`));
  const answeredBefore = review.alreadyAnswered.length > 0
    ? `<ul style="margin:0.3rem 0; font-size:0.85rem;">${review.alreadyAnswered.map((n) => `<li>${esc(n.text)}</li>`).join("")}</ul>` : "";
  const replaced = table(esc, ["Row", "What happened"], review.replaced.map((r) => `<tr><td>${esc(r.text)}</td><td>${esc(r.reason)}</td></tr>`));
  const stored = table(esc, ["Row", "What happened", "What to do"], review.alreadyStored.map((r) =>
    `<tr><td>${esc(r.text)}</td><td>${esc(r.reason)}</td><td>${heldSelect(r)}</td></tr>`));
  const classify = table(esc, ["Row", "What was it?", "More"], review.needsClassification.map((c) => {
    const out = c.direction === "out";
    return `<tr><td>${esc(c.text)}<div style="${small}">${esc(c.reason)}</div></td>
      <td><select name="classify:${esc(c.key)}" style="${input}">${c.options.map((o) => `<option value="${esc(o.value)}"${o.value === "skip" ? " selected" : ""}>${esc(o.label)}</option>`).join("")}</select></td>
      <td><label style="${small}">${esc(c.otherAccountLabel)} (if it was a move between your accounts)<br />
        <select name="other:${esc(c.key)}" style="${input}"><option value="">Choose an account</option>${accountOptions}</select></label>
        ${out ? `<br /><label style="${small}">What was it worth in dollars? (if you spent it, and the file has no value)<br /><input type="text" name="value:${esc(c.key)}" style="${input}" /></label>` : ""}</td></tr>`;
  }));
  const needsBasis = table(esc, ["Purchase", "Type its cost in dollars"], review.needsBasis.map((b) =>
    `<tr><td>${esc(b.text)}</td><td>${b.isGift
      ? `<span style="${small}">A gift needs the giver's cost and its value on the day it was given; this screen cannot take those yet.</span>`
      : `<input type="text" name="basis:${esc(b.key)}" placeholder="Leave empty to do it later" style="${input}" />`}</td></tr>`));
  const kept = review.keptYourBasis.length > 0
    ? `<ul style="margin:0.3rem 0;">${review.keptYourBasis.map((k) => `<li>${esc(k.text)}</li>`).join("")}</ul>` : "";
  const notes = review.notes.length > 0
    ? `<ul style="margin:0.3rem 0; font-size:0.85rem;">${review.notes.map((n) => `<li>${esc(n.text)}</li>`).join("")}</ul>` : "";

  return `<div style="${box} border-color:var(--primary, #4a7);">
    <h3 style="margin-top:0;">Look this over: ${esc(review.source)}</h3>
    <p>${esc(review.headline)}</p>
    <form method="POST" action="/api/tax/investments/confirm" style="margin:0;">
      <input type="hidden" name="import_id" value="${esc(importId)}" />${hid}
      ${section("What will be saved", "", willWrite)}
      ${section("Held back as likely repeats", "Crow did not add these, because Crow already has what looks like the same thing. If one is really separate, choose how to add it.", held)}
      ${section("Already saved under another account", "These were left where they are. If you want one moved to this account, choose Move it here.", moved)}
      ${section("Answers you already gave", "", answeredBefore)}
      ${section("Replaced by the broker's own form", "", replaced)}
      ${section("Already saved from this form", "Nothing changed for these. If one is a second real sale with the same day and size, add it as a separate sale.", stored)}
      ${section("Needs your answer", "Crow cannot tell what these were. Only you know.", classify)}
      ${section("Needs a cost", "Crow will not guess a cost. Type it now, or leave it empty and do it later.", needsBasis)}
      ${section("Your own cost is kept", "", kept)}
      ${section("Worth a look", "", notes)}
      <div style="display:flex; gap:0.6rem; margin-top:1rem;">
        <button type="submit" class="btn btn-primary">Save these</button>
      </div>
    </form>
    <form method="POST" action="/api/tax/investments/cancel" style="margin:0.5rem 0 0;">
      <input type="hidden" name="import_id" value="${esc(importId)}" />${hid}
      <button type="submit" class="btn">Cancel (nothing is saved)</button>
    </form>
  </div>`;
}

function renderHome({ esc, status, accounts, options, accountOptions, input, small, hid }) {
  const accountRows = accounts.map((a) => `<tr><td>${esc(a.name)}</td><td>${esc(a.typeText)}</td><td>${esc(a.ownerText)}</td>
    <td>${esc(a.custodian)}</td><td>${a.closed ? "Closed" : "Open"}</td></tr>`);
  const accountList = accounts.length > 0
    ? table(esc, ["Account", "Kind", "Whose", "Held at", "Status"], accountRows)
    : `<p style="${small}">No accounts yet. Add one below, then bring in a file.</p>`;

  const needs = status?.needsBasis ?? [];
  const needsList = needs.length > 0
    ? `<h4 style="margin:1rem 0 0.3rem;">Needs a cost</h4>
       <p style="${small} margin:0 0 0.4rem;">Crow will not guess what these cost. Type each cost in dollars (fees included).</p>
       ${table(esc, ["Purchase", "Cost in dollars", ""], needs.map((n) => (n.isGift
         ? `<tr><td>${esc(n.text)}</td><td colspan="2" style="${small}">A gift needs the giver's cost and its value on the day it was given; this screen cannot take those yet.</td></tr>`
         : `<tr><td>${esc(n.text)}</td><td colspan="2"><form method="POST" action="/api/tax/investments/basis" style="margin:0; display:flex; gap:0.4rem;">
              <input type="hidden" name="lot_id" value="${esc(n.id)}" />${hid}
              <input type="text" name="cost" required style="${input}" />
              <button type="submit" class="btn btn-sm">Save cost</button></form></td></tr>`)))}`
    : "";
  const stale = (status?.stale ?? []).map((s) => `<li>${esc(s.text)}</li>`).join("");
  const looks = (status?.needsReview ?? []).slice(0, 20).map((n) => `<li>${esc(n.text)}</li>`).join("");

  const accountSelect = (name = "account_id") => `<label style="${small}">Which account is this for?<br />
    <select name="${name}" required style="${input}"><option value="">Choose an account</option>${accountOptions}</select></label>`;
  const noAccounts = accounts.length === 0 ? `<p style="${small}">Add an account first.</p>` : "";

  return `<h3 style="margin-top:0;">Investments</h3>
  <p>${esc(status?.headline ?? "")}</p>
  ${stale ? `<div style="${box}"><strong>Out of date</strong><ul style="margin:0.3rem 0;">${stale}</ul></div>` : ""}
  ${accountList}
  ${needsList}
  ${looks ? `<h4 style="margin:1rem 0 0.3rem;">Worth a look</h4><ul style="font-size:0.85rem;">${looks}</ul>` : ""}

  <div style="${box}">
    <h4 style="margin-top:0;">Add an account</h4>
    <form method="POST" action="/api/tax/investments/accounts" style="margin:0; display:flex; gap:0.5rem; flex-wrap:wrap; align-items:end;">${hid}
      <label style="${small}">Name<br /><input type="text" name="name" required placeholder="Main exchange" style="${input}" /></label>
      <label style="${small}">Kind<br /><select name="account_type" style="${input}">${options(ACCOUNT_TYPES, "taxable")}</select></label>
      <label style="${small}">Whose is it?<br /><select name="owner" style="${input}">${options(OWNERS, "taxpayer")}</select></label>
      <label style="${small}">Held at (optional)<br /><input type="text" name="custodian" placeholder="Coinbase" style="${input}" /></label>
      <button type="submit" class="btn btn-primary">Add account</button>
    </form>
  </div>

  <div style="${box}">
    <h4 style="margin-top:0;">Bring in a file</h4>
    <p style="${small} margin-top:0;">Crow shows you what it found before it saves anything.</p>
    <form method="POST" action="/api/tax/investments/preview" enctype="multipart/form-data" style="margin:0;">${hid}
      ${noAccounts}${accountSelect()}
      <label style="${small}"><br />What kind of file is it?<br /><select name="source" style="${input}">${options(SOURCE_CHOICES)}</select></label>
      <label style="${small}"><br />The file<br /><input type="file" name="file" accept=".csv,.pdf,.txt" style="${input}" /></label>
      <label style="${small}"><br />Or paste the text of a 1099 statement here<br /><textarea name="text" rows="3" style="${input} width:100%;"></textarea></label>
      <label style="display:block; ${small} margin-top:0.4rem;"><input type="checkbox" name="corrected" value="1" /> This corrects an entry I made earlier (a corrected 1099)</label>
      <button type="submit" class="btn btn-primary" style="margin-top:0.5rem;">Look at it</button>
    </form>
  </div>

  <div style="${box}">
    <h4 style="margin-top:0;">Type in a Form 1099-B or 1099-DA</h4>
    <p style="${small} margin-top:0;">Copy one sale from the form, box by box. Leave a box empty if it is empty on your form.</p>
    <form method="POST" action="/api/tax/investments/preview" style="margin:0; display:grid; gap:0.4rem; max-width:34rem;">${hid}
      ${accountSelect()}
      <label style="${small}">Which form?<br /><select name="source" style="${input}"><option value="1099_b">Form 1099-B</option><option value="1099_da">Form 1099-DA</option></select></label>
      <label style="${small}">Tax year<br /><input type="text" name="form_tax_year" required placeholder="2026" style="${input}" /></label>
      <label style="${small}">Who sent it (the payer)<br /><input type="text" name="form_payer" style="${input}" /></label>
      <label style="${small}">What was sold (ticker or name)<br /><input type="text" name="row_description" required style="${input}" /></label>
      <label style="${small}">How many units<br /><input type="text" name="row_units" style="${input}" /></label>
      <label style="${small}">Date acquired (YYYY-MM-DD, or leave empty)<br /><input type="text" name="row_acquired" style="${input}" /></label>
      <label style="${small}">Date sold (YYYY-MM-DD)<br /><input type="text" name="row_sold" required style="${input}" /></label>
      <label style="${small}">Proceeds in dollars<br /><input type="text" name="row_proceeds" required style="${input}" /></label>
      <label style="${small}">Cost basis in dollars (leave empty if the form shows none)<br /><input type="text" name="row_basis" style="${input}" /></label>
      <label style="${small}">Wash sale loss disallowed (if any)<br /><input type="text" name="row_wash" style="${input}" /></label>
      <label style="${small}">Short term or long term?<br /><select name="row_term" style="${input}"><option value="">Not on the form</option><option value="short">Short term</option><option value="long">Long term</option></select></label>
      <label style="${small}">Did the broker report your cost to the IRS?<br /><select name="row_basis_reported" style="${input}"><option value="">The form does not say</option><option value="yes">Yes</option><option value="no">No</option></select></label>
      <label style="${small}"><input type="checkbox" name="corrected" value="1" /> This corrects an entry I made earlier</label>
      <button type="submit" class="btn btn-primary">Look at it</button>
    </form>
  </div>

  <div style="${box}">
    <h4 style="margin-top:0;">Type in the box totals of a Form 1099</h4>
    <p style="${small} margin-top:0;">Use this when you only have the totals. If you also enter the sales one by one, the same sales would be counted twice: use one or the other.</p>
    <form method="POST" action="/api/tax/investments/preview" style="margin:0; display:grid; gap:0.4rem; max-width:34rem;">${hid}
      ${accountSelect()}
      <input type="hidden" name="source" value="1099_summary" />
      <label style="${small}">Which form?<br /><select name="form" style="${input}"><option value="1099-B">Form 1099-B</option><option value="1099-DA">Form 1099-DA</option></select></label>
      <label style="${small}">Tax year<br /><input type="text" name="form_tax_year" required placeholder="2026" style="${input}" /></label>
      <label style="${small}">Who sent it (the payer)<br /><input type="text" name="form_payer" style="${input}" /></label>
      <label style="${small}">Box letter (A, B, D, E for a 1099-B; G, H, J, K for a 1099-DA)<br /><input type="text" name="box_code" required style="${input}" /></label>
      <label style="${small}">Total proceeds in dollars<br /><input type="text" name="box_proceeds" required style="${input}" /></label>
      <label style="${small}">Total cost basis in dollars<br /><input type="text" name="box_basis" style="${input}" /></label>
      <label style="${small}">Total wash sale loss disallowed (if any)<br /><input type="text" name="box_wash" style="${input}" /></label>
      <label style="${small}">How many sales<br /><input type="text" name="box_count" style="${input}" /></label>
      <label style="${small}"><input type="checkbox" name="corrected" value="1" /> This corrects an entry I made earlier</label>
      <button type="submit" class="btn btn-primary">Look at it</button>
    </form>
  </div>`;
}
