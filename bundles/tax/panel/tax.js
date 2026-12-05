/**
 * Crow Tax — Dashboard Panel
 *
 * Full tax filing panel with:
 * - Returns list with status and summary
 * - Document upload with PDF ingestion
 * - Extracted value verification with edit capability
 * - Investments: upload a Coinbase file or a 1099, look it over, then confirm
 *
 * Uses handler pattern for Express req/res access.
 */

export default {
  id: "tax",
  name: "Tax Filing",
  icon: "file-text",
  route: "/dashboard/tax",
  navOrder: 40,

  async handler(req, res, { db, layout, appRoot }) {
    const { pathToFileURL } = await import("node:url");
    const { join } = await import("node:path");
    const { existsSync } = await import("node:fs");
    const { escapeHtml, badge } = await import(
      pathToFileURL(join(appRoot, "servers/gateway/dashboard/shared/components.js")).href
    );
    // This instance's routes module holds the key lookup and the bundle directory. An
    // installed panel runs from <CROW_HOME>/panels, where the routes file is copied beside
    // it as <id>-routes.js; in the repo it is routes.js next to this file.
    const routesFile = [join(import.meta.dirname, "routes.js"), join(import.meta.dirname, "tax-routes.js")]
      .find((path) => existsSync(path));
    const { taxKeys, taxBundleDir } = await import(pathToFileURL(routesFile).href);
    const bundleDir = taxBundleDir();
    // Figures in the database are sealed: they are opened here, in memory, and never shown
    // as stored. A record the key does not open shows a plain message instead.
    const { getKeyring, openJson, openReturnResult, aadFor, listOutputs, taxOutputDir, verifiedDocument, readVerifiedReturn } = await import(
      pathToFileURL(join(bundleDir, "server", "at-rest.js")).href
    );
    const { renderW2Details } = await import(pathToFileURL(join(bundleDir, "panel", "w2-labels.js")).href);

    let keyring = null;
    let keyProblem = null;
    try {
      const { key, previous } = taxKeys();
      keyring = key ? await getKeyring(db, { key, previous }) : null;
      if (!keyring) keyProblem = "No tax encryption key is set, so the saved figures cannot be shown.";
    } catch (err) {
      keyProblem = err.message;
    }

    // A sealed column is opened with the label of the record it belongs to: a value from
    // another row or column does not open and shows as a plain problem instead.
    async function openStored(value, aad) {
      if (!keyring) throw new Error(keyProblem);
      return openJson(keyring, value, aad);
    }

    // --- Load data ---
    let returns = [];
    try {
      const r = await db.execute({
        sql: "SELECT id, tax_year, filing_status, status, result, data, updated_at FROM tax_returns WHERE status != 'purged' ORDER BY updated_at DESC LIMIT 10",
        args: [],
      });
      returns = r.rows;
    } catch {}

    // Each return's own status, as its own seal says it is (`readVerifiedReturn`): the column
    // alone decides nothing here, and a row that cannot be checked is absent from this map.
    const verifiedStatus = new Map();

    let documents = [];
    try {
      const d = await db.execute({
        sql: "SELECT * FROM tax_documents ORDER BY uploaded_at DESC LIMIT 20",
        args: [],
      });
      documents = d.rows;
    } catch {}

    const tab = req.query.tab || "returns";

    // --- Returns tab ---
    let returnsContent;
    if (returns.length === 0) {
      returnsContent = `
        <div class="empty-state" style="padding: 2rem; text-align: center; color: var(--text-muted);">
          <p style="font-size: 1.1rem;">No tax returns yet</p>
          <p>Upload your W-2s and other tax documents in the <a href="/dashboard/tax?tab=documents">Documents</a> tab, then ask Crow to prepare your return.</p>
        </div>
      `;
    } else {
      const rows = [];
      for (const r of returns) {
        let result = null;
        let problem = keyProblem;
        let status = null;
        let statusProblem = null;
        if (keyring) {
          // The status is the return's own statement about itself, so it is shown as the
          // row's seal holds it. A status or household changed by hand is a plain note, and
          // no button that would act on the row is offered.
          try {
            const verified = await readVerifiedReturn(db, keyring, r.id);
            status = verified?.status ?? null;
            if (status !== null) verifiedStatus.set(r.id, status);
          } catch (err) {
            statusProblem = err.message;
          }
          try { result = await openReturnResult(keyring, r); } catch (err) { problem = err.message; }
        }
        let forms = [];
        try { forms = await listOutputs(taxOutputDir(), r.id); } catch { forms = []; }

        const statusMap = {
          draft: badge("Draft", "warning"),
          calculated: badge("Calculated", "info"),
          filed: badge("Filed", "success"),
        };
        const statusBadge = status === null
          ? badge("Could not be checked", "warning")
          : statusMap[status] || badge(status);

        let summary = '<span style="color:var(--text-muted)">Not calculated</span>';
        if (problem) {
          summary = `<span style="color:var(--danger)">${escapeHtml(problem)}</span>`;
        } else if (result) {
          const refund = result.result.refundOrOwed;
          summary = `AGI: $${result.agi.toLocaleString(undefined, {minimumFractionDigits: 2})} &middot; ` +
            (refund >= 0
              ? `<strong style="color:var(--success)">Refund: $${refund.toFixed(2)}</strong>`
              : `<strong style="color:var(--danger)">Owed: $${Math.abs(refund).toFixed(2)}</strong>`);
        }
        if (statusProblem) {
          summary = `<span style="color:var(--danger)">${escapeHtml(statusProblem)}</span> ${summary}`;
        }

        // The generated forms are stored encrypted; each downloads through the panel.
        const formsHtml = forms.length > 0
          ? `<div style="margin-top:0.35rem; font-size:0.85rem;">Download my forms: ` +
            forms.map((name) =>
              `<a href="/api/tax/returns/${encodeURIComponent(r.id)}/pdfs/${encodeURIComponent(name)}">${escapeHtml(name)}</a>`
            ).join(", ") + `</div>`
          : "";

        // The person's own statement about the return, and the way back from it. A filed
        // return shows the reopen button; anything else can be marked filed. A row whose
        // status could not be checked offers neither.
        const idInUrl = encodeURIComponent(r.id);
        const filedAction = status === null
          ? ""
          : status === "filed"
            ? `<form method="POST" action="/api/tax/returns/${idInUrl}/undo-filed" style="margin:0;"
                   onsubmit="return confirm('Reopen this return? Undoing filed reopens a return you already sent.')">
               <input type="hidden" name="confirm" value="1" />
               <button type="submit" class="btn btn-sm">Undo mark filed</button>
             </form>`
            : `<form method="POST" action="/api/tax/returns/${idInUrl}/mark-filed" style="margin:0;"
                   onsubmit="return confirm('Mark this return filed? Nothing about it can be changed afterwards.')">
               <label style="display:block; font-size:0.8rem; margin-bottom:0.3rem;">
                 <input type="checkbox" name="extension_filed" value="1" /> I filed an extension
               </label>
               <button type="submit" class="btn btn-sm btn-primary">Mark filed</button>
             </form>`;

        // A return both the imported transactions and the typed-in entries carry gains on
        // needs the person to say which one the year's figures are. A filed return is
        // frozen, so its choice is not offered again.
        const gainsSourceForm = status === null || status === "filed"
          ? ""
          : `<form method="POST" action="/api/tax/returns/${idInUrl}/capital-gains-source"
                   style="margin:0.6rem 0 0;">
               <label style="display:block; font-size:0.8rem; margin-bottom:0.3rem;">Capital gains come from:</label>
               <select name="source" style="padding:0.25rem 0.4rem; border:1px solid var(--border); border-radius:4px; background:var(--bg); font-size:0.85rem;">
                 <option value="ledger">Imported transactions</option>
                 <option value="manual">Entries I typed in</option>
               </select>
               <button type="submit" class="btn btn-sm">Save choice</button>
             </form>`;

        // "Get my filing packet": the entry guide, the 8949 CSV, the worksheets and the
        // pre-season checklist, made on request and stored encrypted.
        const packetForm = status === null || status === "filed"
          ? ""
          : `<form method="POST" action="/api/tax/returns/${idInUrl}/packet" style="margin:0.6rem 0 0;">
               <button type="submit" class="btn btn-sm btn-primary">Get my filing packet</button>
             </form>`;

        const actionHtml = filedAction + gainsSourceForm + packetForm;

        rows.push(`<tr>
          <td><code>${escapeHtml(r.id)}</code></td>
          <td>${r.tax_year}</td>
          <td>${escapeHtml(r.filing_status.toUpperCase())}</td>
          <td>${statusBadge}</td>
          <td>${summary}${formsHtml}</td>
          <td>${escapeHtml(r.updated_at || "")}</td>
          <td>${actionHtml}</td>
        </tr>`);
      }

      returnsContent = `
        <div class="table-scroll"><table class="table">
          <thead><tr><th>ID</th><th>Year</th><th>Filing</th><th>Status</th><th>Summary</th><th>Updated</th><th>Filed</th></tr></thead>
          <tbody>${rows.join("")}</tbody>
        </table></div>
      `;
    }

    // --- Backups, under the returns table ---
    // The safety copies the ledger migration leaves behind are listed, never deleted on
    // their own: each one goes only when the person clicks its own button and confirms.
    const sizeText = (bytes) => {
      const count = Number(bytes) || 0;
      if (count >= 1024 * 1024) return `${(count / (1024 * 1024)).toFixed(1)} MB`;
      if (count >= 1024) return `${Math.round(count / 1024)} KB`;
      return `${count} bytes`;
    };
    const banner = (text) => `<div style="margin:0.6rem 0; padding:0.7rem; border:1px solid var(--border); border-radius:8px; background:rgba(255,193,7,0.08); font-size:0.9rem;">${escapeHtml(text)}</div>`;

    let backupsSection = "";
    try {
      const { backupNotice, listBackups, rotationNotice } = await import(
        pathToFileURL(join(bundleDir, "server", "backups.js")).href
      );
      let entries = [];
      let backupsProblem = keyProblem;
      if (keyring) {
        try {
          entries = await listBackups(db, keyring);
        } catch (err) {
          backupsProblem = err.message;
        }
      }

      // An extension was filed for some returns: the notice waits for the later date.
      const extensionFiled = new Map();
      if (keyring) {
        try {
          const filed = await db.execute({
            sql: "SELECT id, extension_filed FROM tax_returns WHERE status = 'filed'",
            args: [],
          });
          for (const row of filed.rows) extensionFiled.set(row.id, row.extension_filed);
        } catch { /* the column is not there yet: no extension is read */ }
      }
      // Which of them really is filed is the row's own seal's answer (`verifiedStatus`): a
      // status that does not match its record neither delays nor invites anything here.
      const filedRows = returns
        .filter((row) => verifiedStatus.get(row.id) === "filed")
        .map((row) => ({
          tax_year: Number(row.tax_year),
          status: verifiedStatus.get(row.id),
          extension_filed: extensionFiled.get(row.id),
        }));

      const notice = backupNotice({ returns: filedRows, today: new Date(), backupCount: entries.length });
      const rotation = rotationNotice(entries);

      const rowsHtml = entries.map((entry) => `<tr>
        <td><code>${escapeHtml(entry.name)}</code></td>
        <td>${escapeHtml(entry.madeAt)}</td>
        <td>${sizeText(entry.sizeBytes)}</td>
        <td><form method="POST" action="/api/tax/backups/delete" style="margin:0;"
                  onsubmit="return confirm('Delete this backup file? It is only a safety copy, and asking again will not bring it back.')">
              <input type="hidden" name="name" value="${escapeHtml(entry.name)}" />
              <input type="hidden" name="confirm" value="1" />
              <button type="submit" class="btn btn-sm btn-danger">Delete backup</button>
            </form></td>
      </tr>`).join("");

      const table = entries.length > 0
        ? `<div class="table-scroll"><table class="table">
             <thead><tr><th>Backup</th><th>Made</th><th>Size</th><th></th></tr></thead>
             <tbody>${rowsHtml}</tbody>
           </table></div>`
        : `<p style="color:var(--text-muted); font-size:0.9rem;">No safety backups on this machine.</p>`;

      backupsSection = `
        <h3 style="margin-top:1.5rem;">Backups</h3>
        <p style="font-size:0.9rem; color:var(--text-muted); margin-top:0;">
          A copy of the whole tax database, taken before anything about it was changed.
          Nothing here deletes one on its own: each goes when you delete it and confirm.
        </p>
        ${notice.show ? banner(notice.message) : ""}
        ${rotation.show ? banner(rotation.message) : ""}
        ${backupsProblem ? `<p style="color:var(--danger); font-size:0.9rem;">${escapeHtml(backupsProblem)}</p>` : table}
      `;
    } catch (err) {
      backupsSection = `
        <h3 style="margin-top:1.5rem;">Backups</h3>
        <p style="color:var(--danger); font-size:0.9rem;">${escapeHtml(err.message)}</p>
      `;
    }
    returnsContent += backupsSection;

    // What "Get my filing packet" came to, in words (sent back on the address by its route).
    const packetNotice = req.query.packet_notice ? String(req.query.packet_notice) : "";
    const packetProblem = req.query.packet_problem ? String(req.query.packet_problem) : "";
    if (packetNotice) returnsContent = `<p style="color:var(--success); font-size:0.9rem;">${escapeHtml(packetNotice)}</p>` + returnsContent;
    if (packetProblem) returnsContent = `<p style="color:var(--danger); font-size:0.9rem;">${escapeHtml(packetProblem)}</p>` + returnsContent;

    // --- Documents tab ---
    const uploadForm = `
      <form method="POST" action="/api/tax/upload" enctype="multipart/form-data" style="margin-bottom:1.5rem; padding:1rem; border:1px dashed var(--border); border-radius:8px;">
        <div style="display:flex; gap:0.5rem; align-items:center; flex-wrap:wrap;">
          <select name="doc_type" required style="padding:0.4rem 0.6rem; border:1px solid var(--border); border-radius:4px; background:var(--bg);">
            <option value="">Document type...</option>
            <optgroup label="Income">
              <option value="w2">W-2</option>
              <option value="1099-sa">1099-SA (HSA)</option>
              <option value="1099-int">1099-INT (Interest)</option>
              <option value="1099-div">1099-DIV (Dividends)</option>
              <option value="1099-nec">1099-NEC (Self-employment)</option>
              <option value="1099-g">1099-G (Government)</option>
              <option value="1099-misc">1099-MISC</option>
            </optgroup>
            <optgroup label="Deductions &amp; Credits">
              <option value="1098-t">1098-T (Education)</option>
              <option value="1098-e">1098-E (Student Loan)</option>
              <option value="1098">1098 (Mortgage)</option>
            </optgroup>
          </select>
          <select name="owner" style="padding:0.4rem 0.6rem; border:1px solid var(--border); border-radius:4px; background:var(--bg);">
            <option value="taxpayer">Taxpayer</option>
            <option value="spouse">Spouse</option>
            <option value="joint">Joint/Shared</option>
          </select>
          <input type="file" name="document" accept=".pdf" required style="flex:1;" />
          <button type="submit" class="btn btn-primary">Upload &amp; Extract</button>
        </div>
        <p style="margin:0.5rem 0 0; font-size:0.85rem; color:var(--text-muted);">
          A W-2 belongs to one person: pick Taxpayer or Spouse.
        </p>
        <p style="margin:0.35rem 0 0; font-size:0.85rem; color:var(--text-muted);">
          Upload a PDF — Crow will extract the values and ask you to verify before adding to your return.
        </p>
      </form>
    `;

    let docsContent;
    if (documents.length === 0) {
      docsContent = `
        ${uploadForm}
        <div class="empty-state" style="padding:2rem; text-align:center; color:var(--text-muted);">
          <p>No documents uploaded yet.</p>
          <p>Upload your W-2, 1099, or 1098 PDFs above.</p>
        </div>
      `;
    } else {
      const docCards = [];
      for (const d of documents) {
        const statusMap = {
          uploaded: badge("Uploaded", "warning"),
          ingested: badge("Review", "info"),
          confirmed: badge("Confirmed", "success"),
          error: badge("Error", "danger"),
        };
        const statusBadge = statusMap[d.status] || badge(d.status);
        let extracted = null;
        let docProblem = keyProblem;
        // The status and the owner are shown only as the row's own seal says they are: a
        // document changed by hand shows a plain message instead of its figures.
        if (keyring) {
          try { verifiedDocument(keyring, d); } catch (err) { docProblem = err.message; }
        }
        if (!docProblem) {
          try { extracted = await openStored(d.extracted_data, aadFor("tax_documents", "extracted_data", d.id)); } catch (err) { docProblem = err.message; }
        }
        // The warnings are sealed like the figures: opened in memory, or a plain message.
        let warnings = [];
        try {
          warnings = (await openStored(d.warnings, aadFor("tax_documents", "warnings", d.id))) || [];
        } catch (err) {
          docProblem = docProblem || err.message;
        }
        const confidence = d.confidence ? JSON.parse(d.confidence) : {};

        // W-2 field labels for display
        const w2Labels = {
          employer: "Employer name", ein: "EIN", wages: "Box 1 — Wages",
          federalWithheld: "Box 2 — Federal tax withheld",
          ssWages: "Box 3 — Social security wages", ssTaxWithheld: "Box 4 — SS tax withheld",
          medicareWages: "Box 5 — Medicare wages", medicareTaxWithheld: "Box 6 — Medicare tax",
          stateWages: "Box 16 — State wages", stateWithheld: "Box 17 — State tax",
          code12: "Box 12 — Codes",
        };
        const docLabels = (d.doc_type || "").startsWith("w2") ? w2Labels : {};

        // Define which fields to show based on document type
        const fieldDefs = {
          w2: [
            { key: "employeeName", label: "Employee name", type: "text" },
            { key: "employeeSsn", label: "Employee SSN", type: "text" },
            { key: "employer", label: "Employer name", type: "text" },
            { key: "ein", label: "EIN", type: "text" },
            { key: "wages", label: "Box 1 — Wages", type: "number" },
            { key: "federalWithheld", label: "Box 2 — Federal tax withheld", type: "number" },
            { key: "ssWages", label: "Box 3 — Social security wages", type: "number" },
            { key: "ssTaxWithheld", label: "Box 4 — SS tax withheld", type: "number" },
            { key: "medicareWages", label: "Box 5 — Medicare wages", type: "number" },
            { key: "medicareTaxWithheld", label: "Box 6 — Medicare tax", type: "number" },
            { key: "stateWages", label: "Box 16 — State wages", type: "number" },
            { key: "stateWithheld", label: "Box 17 — State tax", type: "number" },
          ],
          "1099-sa": [
            { key: "payer", label: "Payer/Trustee", type: "text" },
            { key: "grossDistribution", label: "Box 1 — Gross distribution", type: "number" },
            { key: "distributionCode", label: "Box 3 — Distribution code", type: "text" },
          ],
          "1098-t": [
            { key: "studentName", label: "Student name", type: "text" },
            { key: "institution", label: "Institution", type: "text" },
            { key: "tuitionPaid", label: "Box 1 — Tuition paid", type: "number" },
            { key: "scholarships", label: "Box 5 — Scholarships", type: "number" },
            { key: "isGraduate", label: "Box 9 — Graduate student", type: "text" },
            { key: "isHalfTime", label: "Box 8 — At least half-time", type: "text" },
          ],
          "1098-e": [
            { key: "lender", label: "Lender", type: "text" },
            { key: "interest", label: "Box 1 — Student loan interest", type: "number" },
          ],
          "1098": [
            { key: "lender", label: "Lender", type: "text" },
            { key: "interest", label: "Box 1 — Mortgage interest", type: "number" },
          ],
        };
        const fields = fieldDefs[d.doc_type] || Object.keys(extracted || {}).map(k => ({ key: k, label: k, type: typeof extracted[k] === "number" ? "number" : "text" }));

        // Plain-language W-2 details: whose form it is, every Box 12 code, Box 14 entries.
        // The owner comes from the row's owner column, never from a second copy.
        const w2Details = (d.doc_type || "").startsWith("w2")
          ? renderW2Details({ ...(extracted || {}), owner: d.owner }, escapeHtml)
          : "";

        let detailHtml = "";
        if ((d.status === "ingested" || d.status === "uploaded") && extracted) {
          const warningHtml = warnings.length > 0
            ? `<div style="margin:0.5rem 0; padding:0.5rem; background:rgba(255,193,7,0.1); border:1px solid rgba(255,193,7,0.3); border-radius:4px; font-size:0.85rem;">
                <strong>Review needed.</strong> PDF extraction may be inaccurate — please verify and correct.
                ${warnings.map(w => `<div style="margin-top:0.25rem">&#9888; ${escapeHtml(w)}</div>`).join("")}
              </div>`
            : "";

          const fieldInputs = fields.map(({ key, label }) => {
            const val = extracted[key];
            const conf = confidence[key];
            const confPct = conf ? Math.round(conf * 100) : null;
            const isLow = confPct !== null && confPct < 80;
            const displayVal = val === null || val === undefined ? "" : (typeof val === "number" ? val : String(val));
            const inputStyle = isLow ? "border-color:var(--warning, orange)" : "";
            return `<div style="display:flex; gap:0.5rem; align-items:center; margin-bottom:0.4rem;">
              <label style="width:200px; font-size:0.85rem; font-weight:500; flex-shrink:0">${escapeHtml(label)}</label>
              <input type="text" name="field_${key}" value="${escapeHtml(String(displayVal))}" style="flex:1; padding:0.3rem 0.5rem; border:1px solid var(--border); border-radius:4px; font-size:0.85rem; ${inputStyle}" />
              ${isLow ? '<span style="color:var(--warning, orange); font-size:0.75rem; flex-shrink:0">low conf</span>' : ""}
            </div>`;
          }).join("");

          // A W-2 belongs to one person: the owner is a dropdown, preselected from
          // the row's owner column, and it is the only place the tag is stored.
          const currentOwner = d.owner === "spouse" ? "spouse" : "taxpayer";
          const ownerSelect = (d.doc_type || "").startsWith("w2")
            ? `<div style="display:flex; gap:0.5rem; align-items:center; margin-bottom:0.4rem;">
                 <label for="owner-${d.id}" style="width:200px; font-size:0.85rem; font-weight:500; flex-shrink:0">Whose W-2 is this?</label>
                 <select id="owner-${d.id}" name="owner" style="flex:1; padding:0.3rem 0.5rem; border:1px solid var(--border); border-radius:4px; font-size:0.85rem;">
                   <option value="taxpayer"${currentOwner === "taxpayer" ? " selected" : ""}>Taxpayer</option>
                   <option value="spouse"${currentOwner === "spouse" ? " selected" : ""}>Spouse</option>
                 </select>
               </div>`
            : "";

          detailHtml = `
            <div style="margin-top:0.75rem;">
              ${warningHtml}
              ${w2Details}
              <form method="POST" action="/api/tax/documents/${d.id}/confirm">
                ${ownerSelect}
                ${fieldInputs}
                <div style="display:flex; gap:0.5rem; margin-top:0.75rem;">
                  <button type="submit" class="btn btn-primary btn-sm">Confirm Values</button>
                  <span style="font-size:0.8rem; color:var(--text-muted); align-self:center;">
                    Correct any values above, then confirm to save.
                  </span>
                </div>
              </form>
              <form method="POST" action="/api/tax/documents/${d.id}/delete" style="margin-top:0.5rem;"
                    onsubmit="return confirm('Delete this document?')">
                <button type="submit" class="btn btn-sm btn-danger">Delete Document</button>
              </form>
            </div>
          `;
        } else if (d.status === "confirmed") {
          const confirmedData = extracted || {};
          const summaryRows = fields.filter(f => confirmedData[f.key]).map(({ key, label }) => {
            const val = confirmedData[key];
            const display = typeof val === "number" ? `$${val.toLocaleString(undefined, {minimumFractionDigits: 2})}` : escapeHtml(String(val));
            return `<tr><td style="font-weight:500">${escapeHtml(label)}</td><td>${display}</td></tr>`;
          }).join("");
          detailHtml = `<div style="margin-top:0.5rem;">
            ${w2Details}
            <div class="table-scroll"><table class="table" style="font-size:0.85rem;"><tbody>${summaryRows}</tbody></table></div>
            <div style="display:flex; gap:0.5rem; margin-top:0.5rem;">
              <form method="POST" action="/api/tax/documents/${d.id}/edit" style="display:inline">
                <button type="submit" class="btn btn-sm">Edit</button>
              </form>
              <form method="POST" action="/api/tax/documents/${d.id}/delete" style="display:inline"
                    onsubmit="return confirm('Delete this document?')">
                <button type="submit" class="btn btn-sm btn-danger">Delete</button>
              </form>
            </div>
          </div>`;
        } else if (d.status === "error") {
          detailHtml = `<div style="margin-top:0.5rem; font-size:0.85rem;">
            <div style="color:var(--danger); margin-bottom:0.5rem;">${warnings.map(w => escapeHtml(w)).join("<br>")}</div>
            <p>The PDF couldn't be read. Enter the values manually using the form above (upload again) or tell Crow directly.</p>
          </div>`;
        }

        const body = docProblem
          ? `<div style="margin-top:0.5rem; font-size:0.85rem; color:var(--danger)">${escapeHtml(docProblem)}</div>`
          : detailHtml;

        docCards.push(`
          <div style="border:1px solid var(--border); border-radius:8px; padding:1rem; margin-bottom:0.75rem;">
            <div style="display:flex; justify-content:space-between; align-items:center;">
              <div>
                <strong>${escapeHtml(d.filename || "Unknown")}</strong>
                <span style="margin-left:0.5rem; text-transform:uppercase; font-size:0.8rem; color:var(--text-muted);">${escapeHtml(d.doc_type || "")}</span>
              </div>
              <div>${statusBadge}</div>
            </div>
            ${body}
          </div>
        `);
      }

      docsContent = `${uploadForm}${docCards.join("")}`;
    }

    // --- Investments tab (T3c): upload, look it over, confirm ---
    let investmentsContent = "";
    if (tab === "investments") {
      try {
        const flow = await import(pathToFileURL(join(bundleDir, "server", "import-flow.js")).href);
        const { renderInvestments } = await import(pathToFileURL(join(bundleDir, "panel", "investments.js")).href);
        if (!keyring) throw new Error(keyProblem);
        const householdId = "default";
        const status = await flow.reviewLedger(db, keyring, { householdId });
        // The preview waiting for this household is drawn from memory: its number is never in the address.
        const waiting = flow.latestPreview(householdId);
        investmentsContent = renderInvestments({
          escapeHtml, status, householdId, importId: waiting?.importId, review: waiting?.review,
          message: req.query.message ? String(req.query.message) : undefined,
          problem: req.query.problem ? String(req.query.problem) : undefined,
        });
      } catch (err) {
        investmentsContent = `<p style="color:var(--danger)">${escapeHtml(err.message)}</p>`;
      }
    }

    // --- Tab navigation ---
    const tabBtn = (name, label, count) => {
      const active = tab === name ? 'style="border-bottom:2px solid var(--primary); font-weight:600;"' : '';
      const countBadge = count > 0 ? ` (${count})` : "";
      return `<a href="/dashboard/tax?tab=${name}" ${active} style="padding:0.5rem 1rem; text-decoration:none; color:inherit;">${label}${countBadge}</a>`;
    };

    const content = `
      <div style="border-bottom:1px solid var(--border); margin-bottom:1rem; display:flex; gap:0;">
        ${tabBtn("returns", "Returns", returns.length)}
        ${tabBtn("documents", "Documents", documents.length)}
        ${tabBtn("investments", "Investments", 0)}
      </div>
      <div>
        ${tab === "documents" ? docsContent : (tab === "investments" ? investmentsContent : returnsContent)}
      </div>
    `;

    return layout({
      title: "Tax Filing",
      content,
    });
  },
};
