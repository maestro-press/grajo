/**
 * Crow Tax — Panel API Routes
 *
 * Express router factory for the tax dashboard panel.
 * Handles document upload, ingestion, verification, and return management.
 *
 * Pattern: export default function(authMiddleware) → Router
 */

import { Router } from "express";
import multer from "multer";
import { readFileSync, mkdirSync, existsSync } from "node:fs";
import { join } from "node:path";
import { homedir } from "node:os";
import { pathToFileURL } from "node:url";
import { randomBytes } from "node:crypto";

// This instance's documents folder (CROW_HOME). Files stored before 2026-10 went to
// ~/.crow/tax-documents for every instance; their rows keep absolute paths, so the
// encryption pass below also looks there.
const TAX_DOCS_DIR = join(process.env.CROW_HOME || join(homedir(), ".crow"), "tax-documents");
const LEGACY_TAX_DOCS_DIR = join(homedir(), ".crow", "tax-documents");

/** The tax key, read when needed, in the SAME order the tax MCP server gets it (its env is
 * the gateway env overlaid by this instance's tax entry in mcp-addons.json, proxy.js): the
 * entry first (its `keychainEnv` names unsealed by this gateway process), then the gateway
 * env. A generated key reaches only that entry. Never logged. */
const ADDONS_FILE = join(process.env.CROW_HOME || join(homedir(), ".crow"), "mcp-addons.json");
function addonEnv() {
  let entry;
  try { entry = JSON.parse(readFileSync(ADDONS_FILE, "utf8"))?.tax; } catch { return {}; }
  if (!entry || typeof entry !== "object") return {};
  try {
    return hydrateAddonEntry("tax", entry, { unsealer: processUnsealer(), ...gatewayKeychainPaths() })?.env || {};
  } catch (err) {
    if (!(err instanceof AddonKeysUnavailableError)) throw err;
    // A listed name has no plain value to fall back to; the env override below still applies.
    return entry.env && typeof entry.env === "object" ? entry.env : {};
  }
}
export function taxKeys() {
  const a = addonEnv();
  return {
    key: a.CROW_TAX_ENCRYPTION_KEY || process.env.CROW_TAX_ENCRYPTION_KEY || "",
    previous: a.CROW_TAX_ENCRYPTION_KEY_PREVIOUS || process.env.CROW_TAX_ENCRYPTION_KEY_PREVIOUS || "",
  };
}

// Resolve bundle directory (installed vs repo)
function resolveBundleDir() {
  // This instance's installed copy (CROW_HOME: co-hosted instances each have their own).
  const installed = join(process.env.CROW_HOME || join(homedir(), ".crow"), "bundles", "tax");
  if (existsSync(installed)) return installed;
  return join(import.meta.dirname, "..");
}

/** The bundle's own directory, for panel code that must load a module it ships (an
 * installed panel runs from <CROW_HOME>/panels, never inside the bundle). */
export function taxBundleDir() {
  return resolveBundleDir();
}

// The add-on secrets reader, through the bundle's existing app root (never a direct import of a
// gateway module — an installed copy must resolve the running checkout's core).
const { appImport } = await import(pathToFileURL(join(resolveBundleDir(), "server", "app-root.js")).href);
const { AddonKeysUnavailableError, hydrateAddonEntry, processUnsealer } = await appImport("servers/shared/addon-secrets.js");
const { gatewayKeychainPaths } = await appImport("servers/gateway/addon-keys-paths.js");

// L2: a response never carries an error's own text (it can name a path, a column or a key id).
// A record nothing opens has a plain sentence of its own; everything else gets a fixed one.
const GENERIC_FAILURE = "Something went wrong on our side, so nothing was changed. Please try again.";
function plainMessage(err) {
  const message = String(err?.message ?? "");
  if (err?.name === "TaxKeyError" || err?.name === "TaxEraError" || /different encryption key|not encrypted|older format|damaged|does not match its record/i.test(message)) return message;
  console.warn(`[tax] ${message.split("\n")[0]}`);
  return GENERIC_FAILURE;
}

// Resolve the crow db module
function resolveDbModule() {
  const repoPath = join(import.meta.dirname, "..", "..", "..", "servers", "db.js");
  if (existsSync(repoPath)) return repoPath;
  const bundlePath = join(resolveBundleDir(), "server", "db.js");
  if (existsSync(bundlePath)) return bundlePath;
  return repoPath;
}

// Lazy-loaded db client
let _createDbClient = null;
async function getDb() {
  if (!_createDbClient) {
    const mod = await import(pathToFileURL(resolveDbModule()).href);
    _createDbClient = mod.createDbClient;
  }
  // L5: the same file the MCP server opens when CROW_TAX_DB_PATH names one.
  return _createDbClient(process.env.CROW_TAX_DB_PATH || undefined);
}

// Multer setup — store uploads locally (PII safety, not S3)
const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 20 * 1024 * 1024 }, // 20MB max
  fileFilter: (req, file, cb) => {
    if (file.mimetype === "application/pdf") {
      cb(null, true);
    } else {
      cb(new Error("Only PDF files are allowed"));
    }
  },
});

// Investment files (a Coinbase CSV, a pasted or PDF 1099 statement): kept in memory only.
const investmentUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 20 * 1024 * 1024 },
  fileFilter: (req, file, cb) => {
    const name = String(file.originalname || "").toLowerCase();
    if (/\.(csv|pdf|txt)$/.test(name) || /^(text\/|application\/pdf)/.test(file.mimetype)) cb(null, true);
    else cb(new Error("Choose a CSV file, a PDF or a text file"));
  },
});

export default function taxRouter(authMiddleware) {
  const router = Router();
  const bundleDir = resolveBundleDir();
  const docsCrypto = import(pathToFileURL(join(bundleDir, "server", "documents-crypto.js")).href);
  const atRest = import(pathToFileURL(join(bundleDir, "server", "at-rest.js")).href);
  // This bundle's own panel helpers (an installed panel runs from <CROW_HOME>/panels).
  const panelHelpers = import(pathToFileURL(join(bundleDir, "panel", "w2-labels.js")).href);
  // A filed return and its safety backups live in this bundle's own server modules.
  const filing = import(pathToFileURL(join(bundleDir, "server", "filing.js")).href);
  const backups = import(pathToFileURL(join(bundleDir, "server", "backups.js")).href);
  // The packet module builds PDFs, so it pulls in pdf-lib — a package this bundle installs for
  // itself and the root install does not have. It is loaded on first use, never when the router
  // is mounted; a load that fails clears the memo so the next request tries again.
  let packetModule;
  const loadPacket = () => (packetModule ??= import(pathToFileURL(join(bundleDir, "server", "packet.js")).href)
    .catch((err) => { packetModule = null; throw err; }));
  // Which side a return's capital gains come from is stored by that module's own rules.
  const gainsSource = import(pathToFileURL(join(bundleDir, "server", "gains-source.js")).href);

  /** A body value that means yes, whether a JSON boolean, a form checkbox or a 1/0. */
  function isTrue(value) {
    if (value === true) return true;
    if (typeof value === "number") return value === 1;
    const text = String(value ?? "").trim().toLowerCase();
    return text === "true" || text === "1" || text === "on" || text === "yes";
  }

  /** The filed returns the backup notice counts, with the extension flag when it is there.
   * The list is filtered by the raw column, but every row is used only as its own seal says
   * it is (`readVerifiedReturn`): a status that does not match its record is not counted as
   * filed, so it neither delays nor invites anything. */
  async function filedReturns(db, keyring) {
    let rows = [];
    try {
      rows = (await db.execute({
        sql: "SELECT id, tax_year, status, extension_filed FROM tax_returns WHERE status = 'filed'",
        args: [],
      })).rows;
    } catch {
      try {
        rows = (await db.execute({
          sql: "SELECT id, tax_year, status FROM tax_returns WHERE status = 'filed'",
          args: [],
        })).rows;
      } catch {
        return [];
      }
    }
    const { readVerifiedReturn } = await atRest;
    const filed = [];
    for (const row of rows) {
      let verified;
      try {
        verified = await readVerifiedReturn(db, keyring, row.id, ["tax_year"]);
      } catch {
        continue; // a status nothing checked is never counted as filed
      }
      if (!verified || verified.status !== "filed") continue;
      filed.push({ tax_year: verified.row.tax_year, status: verified.status, extension_filed: row.extension_filed });
    }
    return filed;
  }

  // The keyring for the records this instance stores, or a plain message when the key is gone.
  async function keyringFor(db) {
    const { getKeyring } = await atRest;
    const { key, previous } = taxKeys();
    return getKeyring(db, { key, previous });
  }

  /**
   * Insert one document row and seal its own id, status, owner and type in the same write, so a
   * reader never finds a row whose seal has not been written yet. Returns the new row's id.
   */
  async function insertDocument(db, keyring, { filename, docType, owner, filePath }) {
    const { documentMac } = await atRest;
    const sealOf = (id) => documentMac(keyring, { id, status: "uploaded", owner, doc_type: docType });
    const insert = {
      sql: "INSERT INTO tax_documents (filename, doc_type, owner, file_path, status) VALUES (?, ?, ?, ?, 'uploaded')",
      args: [filename, docType, owner, filePath],
    };
    if (typeof db.runTransaction === "function") {
      return db.runTransaction((run) => {
        const made = run(insert);
        const id = made?.lastInsertRowid ?? run({ sql: "SELECT last_insert_rowid() AS id", args: [] }).rows[0]?.id;
        run({ sql: "UPDATE tax_documents SET doc_mac = ? WHERE id = ?", args: [sealOf(id), id] });
        return id;
      });
    }
    await db.execute(insert);
    const id = (await db.execute({ sql: "SELECT last_insert_rowid() AS id", args: [] })).rows[0]?.id;
    await db.execute({ sql: "UPDATE tax_documents SET doc_mac = ? WHERE id = ?", args: [sealOf(id), id] });
    return id;
  }

  // Any record nothing opens answers a plain message, never stored ciphertext.
  async function atRestProblem(res, err) {
    const { isAtRestError } = await atRest;
    if (!isAtRestError(err)) return false;
    res.status(409).json({ error: plainMessage(err) });
    return true;
  }

  // The investments import flow (preview, confirm, cancel) and its checks live in this bundle's server.
  const importFlow = import(pathToFileURL(join(bundleDir, "server", "import-flow.js")).href);

  // Ensure directories and tables exist
  mkdirSync(TAX_DOCS_DIR, { recursive: true, mode: 0o700 });
  (async () => {
    try {
      const db = await getDb();
      await db.execute({
        sql: `CREATE TABLE IF NOT EXISTS tax_documents (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          filename TEXT NOT NULL,
          doc_type TEXT NOT NULL,
          owner TEXT DEFAULT 'taxpayer',
          file_path TEXT NOT NULL,
          status TEXT DEFAULT 'uploaded',
          return_id TEXT,
          extracted_data TEXT,
          confidence TEXT,
          warnings TEXT,
          uploaded_at TEXT DEFAULT (datetime('now')),
          ingested_at TEXT,
          doc_mac TEXT
        )`,
        args: [],
      });
      // Add owner column if table already exists without it
      try {
        await db.execute({ sql: "ALTER TABLE tax_documents ADD COLUMN owner TEXT DEFAULT 'taxpayer'", args: [] });
      } catch {} // Column already exists
      // Records an older release stored as plain text are sealed here (and values sealed
      // with the previous passphrase move to the current one), together with plain documents
      // stored before encryption at rest. Idempotent; a record nothing opens is reported.
      const { key, previous } = taxKeys();
      // CROW_TAX_KEEP_PLAIN_DOCUMENTS=1: after `scripts/documents.mjs decrypt --in-place` (a downgrade).
      if (key) {
        const { atRestPassDone, getKeyring, migrateAtRest, taxOutputDir } = await atRest;
        const keyring = await getKeyring(db, { key, previous });
        const pass = await migrateAtRest(db, keyring, {
          outputDir: taxOutputDir(),
          docsDirs: process.env.CROW_TAX_KEEP_PLAIN_DOCUMENTS === "1" ? undefined : [TAX_DOCS_DIR, LEGACY_TAX_DOCS_DIR],
        });
        for (const message of pass.errors) console.warn(`[tax] ${message}`);

        // Then the ledger: its tables, the household column and any migrated capital-gains
        // rows, behind a safety backup of the whole database. Warned, never thrown — the
        // panel keeps serving the returns from a database the migration could not touch.
        try {
          if (!(await atRestPassDone(db, keyring))) throw new Error("the at-rest pass has not finished");
          const ledger = await import(pathToFileURL(join(bundleDir, "server", "ledger-db.js")).href);
          await ledger.migrateLedger(db, keyring, {
            log: (line) => console.warn(line),
            backupDir: process.env.CROW_TAX_LEDGER_BACKUP_DIR || undefined,
          });
        } catch (ledgerError) {
          console.warn(`[tax] ledger migration could not run: ${ledgerError.message}`);
        }
      }
    } catch (err) {
      console.warn(`[tax] at-rest pass could not run: ${err.message}`);
    }

    // The columns and the log the filed-return buttons write. Made here for a database that
    // predates them; never fatal, and marking a return filed makes them too.
    try {
      const { ensureFilingSchema } = await filing;
      await ensureFilingSchema(await getDb());
    } catch (err) {
      console.warn(`[tax] the filed-return columns could not be made: ${err.message}`);
    }
  })();

  // GET /api/tax/returns — list all returns. The rows are listed as they are stored: this
  // route decides nothing about them (the panel's page and the routes that act on a return
  // read its status through the row's own seal).
  router.get("/api/tax/returns", authMiddleware, async (req, res) => {
    try {
      const db = await getDb();
      const result = await db.execute({
        sql: "SELECT id, tax_year, filing_status, status, updated_at FROM tax_returns WHERE status != 'purged' ORDER BY updated_at DESC",
        args: [],
      });
      res.json({ returns: result.rows });
    } catch (err) {
      res.status(500).json({ error: plainMessage(err) });
    }
  });

  // GET /api/tax/returns/:id/summary — get calculated summary (no PII). A display read: the
  // status is reported as stored, and nothing here decides anything from it.
  router.get("/api/tax/returns/:id/summary", authMiddleware, async (req, res) => {
    try {
      const db = await getDb();
      const result = await db.execute({
        sql: "SELECT id, tax_year, filing_status, status, result, data FROM tax_returns WHERE id = ?",
        args: [req.params.id],
      });
      if (result.rows.length === 0) {
        return res.status(404).json({ error: "Not found" });
      }
      const row = result.rows[0];
      const { openReturnResult } = await atRest;
      const keyring = await keyringFor(db);
      res.json({
        id: row.id,
        taxYear: row.tax_year,
        filingStatus: row.filing_status,
        status: row.status,
        // A saved result that does not belong to the data saved beside it is refused, never
        // shown as this return's figures.
        result: await openReturnResult(keyring, row),
      });
    } catch (err) {
      if (await atRestProblem(res, err)) return;
      res.status(500).json({ error: plainMessage(err) });
    }
  });

  // GET /api/tax/returns/:id/pdfs — the generated forms stored for this return
  router.get("/api/tax/returns/:id/pdfs", authMiddleware, async (req, res) => {
    try {
      const db = await getDb();
      // A form can only belong to a return this database knows: the files alone do not count.
      const stored = await db.execute({ sql: "SELECT id FROM tax_returns WHERE id = ?", args: [req.params.id] });
      if (stored.rows.length === 0) return res.status(404).json({ error: "Not found" });
      const { listOutputs, taxOutputDir } = await atRest;
      const names = await listOutputs(taxOutputDir(), req.params.id);
      res.json({ names });
    } catch (err) {
      res.status(400).json({ error: plainMessage(err) });
    }
  });

  // POST /api/tax/returns/:id/packet — "Get my filing packet": make the year's outputs and
  // store each one encrypted. Whether the return is filed is the row's own seal's answer: a
  // status or household changed by hand is refused (409, in plain words) rather than packed.
  router.post("/api/tax/returns/:id/packet", authMiddleware, async (req, res) => {
    const wantsPage = req.headers.accept?.includes("text/html");
    const back = (query) => res.redirectAfterPost(`/dashboard/tax?${new URLSearchParams({ tab: "returns", ...query }).toString()}`);
    try {
      const db = await getDb();
      const { readVerifiedReturn } = await atRest;
      const verified = await readVerifiedReturn(db, await keyringFor(db), req.params.id);
      if (!verified) return res.status(404).json({ ok: false, message: "Not found" });
      if (verified.status === "filed") {
        const message = "This return is marked filed, so a new packet is not made. Reopen it first if you need one.";
        return wantsPage ? back({ packet_problem: message }) : res.status(409).json({ ok: false, message });
      }
      const { makeFilingPacket, packetSummaryText } = await loadPacket();
      const { taxOutputDir } = await atRest;
      const { key } = taxKeys();
      const made = await makeFilingPacket(db, await keyringFor(db), { returnId: req.params.id, dir: taxOutputDir(), key });
      if (!made.ok) {
        return wantsPage ? back({ packet_problem: made.message }) : res.status(409).json({ ok: false, message: made.message });
      }
      if (wantsPage) {
        return back(made.ready
          ? { packet_notice: "Your filing packet is ready. Find it under Download my forms." }
          : { packet_problem: `Your filing packet is ready, but ${made.blockedCount} ${made.blockedCount === 1 ? "row cannot" : "rows cannot"} be filed yet. They are listed at the top of the entry guide.` });
      }
      res.json({ ok: true, names: made.names, ready: made.ready, blockedCount: made.blockedCount, message: packetSummaryText(made) });
    } catch (err) {
      // A record that does not match its own seal is answered with its own plain sentence.
      const { isAtRestError } = await atRest;
      if (isAtRestError(err)) {
        const message = plainMessage(err);
        return wantsPage ? back({ packet_problem: message }) : res.status(409).json({ ok: false, message });
      }
      console.warn(`[tax] filing packet failed (${err?.name ?? "Error"})`);
      const message = "Something went wrong on our side, so the packet was not made. Please try again.";
      if (wantsPage) {
        return back({ packet_problem: message });
      }
      res.status(500).json({ ok: false, message });
    }
  });

  // GET /api/tax/returns/:id/pdfs/:name — one form, decrypted in memory
  router.get("/api/tax/returns/:id/pdfs/:name", authMiddleware, async (req, res) => {
    try {
      const db = await getDb();
      const stored = await db.execute({ sql: "SELECT id FROM tax_returns WHERE id = ?", args: [req.params.id] });
      if (stored.rows.length === 0) return res.status(404).json({ error: "Not found" });
      const { readOutput, taxOutputDir } = await atRest;
      const { key, previous } = taxKeys();
      let bytes;
      try {
        bytes = await readOutput({
          dir: taxOutputDir(),
          returnId: req.params.id,
          name: req.params.name,
          keys: [key, previous].filter(Boolean),
        });
      } catch (err) {
        if (err?.code === "ENOENT") return res.status(404).json({ error: "Not found" });
        return res.status(400).json({ error: plainMessage(err) });
      }
      // The packet's files are text and CSV; every other stored form is a PDF.
      const textual = /\.(txt|csv)$/i.test(req.params.name);
      const isCsv = /\.csv$/i.test(req.params.name);
      res.setHeader("Content-Type", isCsv ? "text/csv; charset=utf-8" : textual ? "text/plain; charset=utf-8" : "application/pdf");
      res.setHeader("Content-Disposition", `attachment; filename="${req.params.name}${textual || /\.pdf$/i.test(req.params.name) ? "" : ".pdf"}"`);
      res.setHeader("Cache-Control", "no-store");
      res.setHeader("X-Content-Type-Options", "nosniff");
      res.send(bytes);
    } catch (err) {
      res.status(500).json({ error: plainMessage(err) });
    }
  });

  // GET /api/tax/documents — list all uploaded documents
  router.get("/api/tax/documents", authMiddleware, async (req, res) => {
    try {
      const db = await getDb();
      const result = await db.execute({
        sql: "SELECT id, filename, doc_type, owner, status, doc_mac, return_id, extracted_data, confidence, warnings, uploaded_at, ingested_at FROM tax_documents ORDER BY uploaded_at DESC",
        args: [],
      });
      const { openJson, aadFor, verifiedDocument } = await atRest;
      const keyring = await keyringFor(db);
      const documents = [];
      for (const row of result.rows) {
        // The status and the owner decide what this list is about, so each row is checked first.
        verifiedDocument(keyring, row);
        documents.push({
          ...row,
          extracted_data: await openJson(keyring, row.extracted_data, aadFor("tax_documents", "extracted_data", row.id)),
          // The list hands back the readable warnings, never the sealed column.
          warnings: await openJson(keyring, row.warnings, aadFor("tax_documents", "warnings", row.id)),
        });
      }
      res.json({ documents });
    } catch (err) {
      if (await atRestProblem(res, err)) return;
      res.status(500).json({ error: plainMessage(err) });
    }
  });

  // GET /api/tax/documents/:id — get document details with extracted data
  router.get("/api/tax/documents/:id", authMiddleware, async (req, res) => {
    try {
      const db = await getDb();
      const result = await db.execute({
        sql: "SELECT * FROM tax_documents WHERE id = ?",
        args: [req.params.id],
      });
      if (result.rows.length === 0) {
        return res.status(404).json({ error: "Not found" });
      }
      const doc = result.rows[0];
      const { openJson, aadFor, verifiedDocument } = await atRest;
      const keyring = await keyringFor(db);
      verifiedDocument(keyring, doc);
      res.json({
        ...doc,
        extracted_data: await openJson(keyring, doc.extracted_data, aadFor("tax_documents", "extracted_data", doc.id)),
        confidence: doc.confidence ? JSON.parse(doc.confidence) : null,
        warnings: await openJson(keyring, doc.warnings, aadFor("tax_documents", "warnings", doc.id)),
      });
    } catch (err) {
      if (await atRestProblem(res, err)) return;
      res.status(500).json({ error: plainMessage(err) });
    }
  });

  // POST /api/tax/upload — upload and ingest a tax document PDF
  router.post("/api/tax/upload", authMiddleware, upload.single("document"), async (req, res) => {
    try {
      const { normalizeW2Owner } = await panelHelpers;
      const { doc_type, owner } = req.body || {};
      if (!doc_type) {
        return res.status(400).json({ error: "Document type is required" });
      }
      // One source of truth for whose document it is: a W-2 cannot be shared.
      const ownerCheck = normalizeW2Owner(doc_type, owner);
      if (!ownerCheck.ok) {
        return res.status(400).json({ error: ownerCheck.error });
      }
      if (!req.file) {
        return res.status(400).json({ error: "No PDF file uploaded" });
      }

      // Stored encrypted with the tax key; the plaintext is never written to disk.
      const { key } = taxKeys();
      if (!key) {
        return res.status(409).json({ error: "The tax extension has no encryption key yet. Reinstall it in Extensions (your returns and documents are kept), then upload again." });
      }
      const { encryptDocument, writePrivateAtomic } = await docsCrypto;
      let sealed;
      try { sealed = await encryptDocument(req.file.buffer, key); } catch (err) {
        // The example key once published in the repo: a reinstall moves this install to a new key.
        console.warn(`[tax] ${String(err?.message).split("\n")[0]}`);
        return res.status(409).json({ error: "This tax key cannot be used to save documents. Reinstall the tax extension in Extensions (your returns and documents are kept): it moves to a new key." });
      }
      const db = await getDb();
      const filename = req.file.originalname;
      const safeName = filename.replace(/[^a-zA-Z0-9._-]/g, "_");
      const filePath = join(TAX_DOCS_DIR, `${Date.now()}-${randomBytes(3).toString("hex")}-${safeName}.enc`);
      writePrivateAtomic(filePath, sealed);

      // Record upload with owner tag, sealed in the same write as the row itself
      const { sealJson, aadFor, documentMac } = await atRest;
      const keyring = await keyringFor(db);
      const docId = await insertDocument(db, keyring, {
        filename, docType: doc_type, owner: ownerCheck.owner, filePath,
      });

      // The document's own id is known before anything is sealed, so every column it will
      // hold is bound to this row's label.
      const dataAad = aadFor("tax_documents", "extracted_data", docId);
      const warningsAad = aadFor("tax_documents", "warnings", docId);

      // Try ingestion
      let ingestionResult = null;
      try {
        const { ingestPdfBuffer } = await import(pathToFileURL(join(bundleDir, "engine", "ingest", "index.js")).href);
        ingestionResult = await ingestPdfBuffer(req.file.buffer, doc_type, filename);

        await db.execute({
          sql: `UPDATE tax_documents SET status = 'ingested',
                extracted_data = ?, confidence = ?, warnings = ?, ingested_at = datetime('now'), doc_mac = ?
                WHERE id = ?`,
          args: [
            await sealJson(keyring, ingestionResult.data, dataAad),
            JSON.stringify(ingestionResult.confidence),
            await sealJson(keyring, ingestionResult.warnings || [], warningsAad),
            documentMac(keyring, { id: docId, status: "ingested", owner: ownerCheck.owner, doc_type }),
            docId,
          ],
        });
      } catch (ingestErr) {
        // The error path seals its warnings, and its own status, like every other figure.
        await db.execute({
          sql: "UPDATE tax_documents SET status = 'error', warnings = ?, doc_mac = ? WHERE id = ?",
          args: [
            await sealJson(keyring, [ingestErr.message], warningsAad),
            documentMac(keyring, { id: docId, status: "error", owner: ownerCheck.owner, doc_type }),
            docId,
          ],
        });
      }

      // Redirect back to tax panel documents tab
      if (req.headers.accept?.includes("text/html")) {
        return res.redirectAfterPost("/dashboard/tax?tab=documents");
      }

      res.status(201).json({
        id: docId,
        filename,
        doc_type,
        status: ingestionResult ? "ingested" : "error",
        extracted_data: ingestionResult?.data || null,
        confidence: ingestionResult?.confidence || null,
        low_confidence_fields: ingestionResult?.low_confidence_fields || [],
        warnings: ingestionResult?.warnings || [],
      });
    } catch (err) {
      res.status(500).json({ error: plainMessage(err) });
    }
  });

  // POST /api/tax/documents/:id/confirm — confirm/correct extracted data
  // Accepts either JSON { corrected_data } or form fields (field_wages, field_employer, etc.)
  router.post("/api/tax/documents/:id/confirm", authMiddleware, async (req, res) => {
    try {
      const db = await getDb();

      const result = await db.execute({
        sql: "SELECT * FROM tax_documents WHERE id = ?",
        args: [req.params.id],
      });
      if (result.rows.length === 0) {
        return res.status(404).json({ error: "Document not found" });
      }

      const doc = result.rows[0];
      const { openJson, sealJson, aadFor, documentMac, verifiedDocument } = await atRest;
      const { normalizeW2Owner } = await panelHelpers;
      const keyring = await keyringFor(db);
      // The columns this route is about are read through the row's own seal: a document whose
      // status or owner was changed by hand is not confirmed (or re-sealed) here.
      verifiedDocument(keyring, doc);
      const existing = (await openJson(keyring, doc.extracted_data, aadFor("tax_documents", "extracted_data", doc.id))) || {};
      let finalData;
      let ownerInput;

      if (req.body.corrected_data) {
        // JSON API call
        finalData = { ...req.body.corrected_data };
        ownerInput = finalData.owner;
      } else {
        // Form submission — collect field_* params and build corrected data
        finalData = { ...existing };
        for (const [key, value] of Object.entries(req.body)) {
          if (key.startsWith("field_")) {
            const fieldName = key.substring(6);
            const trimmed = String(value).trim();
            // Detect numeric fields
            const numVal = parseFloat(trimmed.replace(/[$,]/g, ""));
            if (!isNaN(numVal) && /^[\d$,.\s-]+$/.test(trimmed)) {
              finalData[fieldName] = numVal;
            } else {
              finalData[fieldName] = trimmed;
            }
          }
        }
        // The owner comes from its own dropdown, not from a field_* input.
        ownerInput = req.body.owner;
      }

      const ownerGiven = ownerInput !== undefined && ownerInput !== null && String(ownerInput).trim() !== "";
      let storedOwner = doc.owner || "taxpayer";
      if (ownerGiven) {
        const ownerCheck = normalizeW2Owner(doc.doc_type, ownerInput);
        if (!ownerCheck.ok) {
          return res.status(400).json({ error: ownerCheck.error });
        }
        storedOwner = ownerCheck.owner;
      }
      // The owner column is the only copy: nothing stores it in extracted_data.
      if (finalData && typeof finalData === "object") delete finalData.owner;

      // Update document status to confirmed with corrected data
      await db.execute({
        sql: "UPDATE tax_documents SET status = 'confirmed', extracted_data = ?, owner = ?, doc_mac = ? WHERE id = ?",
        args: [
          await sealJson(keyring, finalData, aadFor("tax_documents", "extracted_data", doc.id)),
          storedOwner,
          documentMac(keyring, { id: doc.id, status: "confirmed", owner: storedOwner, doc_type: doc.doc_type }),
          doc.id,
        ],
      });

      // Redirect back to documents tab if browser request
      if (req.headers.accept?.includes("text/html")) {
        return res.redirectAfterPost("/dashboard/tax?tab=documents");
      }
      res.json({ confirmed: true, doc_id: doc.id, owner: storedOwner, data: finalData });
    } catch (err) {
      res.status(500).json({ error: plainMessage(err) });
    }
  });

  // POST /api/tax/documents/:id/edit — revert confirmed document back to editable
  router.post("/api/tax/documents/:id/edit", authMiddleware, async (req, res) => {
    try {
      const db = await getDb();
      const rows = (await db.execute({ sql: "SELECT * FROM tax_documents WHERE id = ?", args: [req.params.id] })).rows;
      if (rows.length === 0) return res.status(404).json({ error: "Document not found" });
      const doc = rows[0];
      const { documentMac, verifiedDocument } = await atRest;
      const keyring = await keyringFor(db);
      verifiedDocument(keyring, doc);
      await db.execute({
        sql: "UPDATE tax_documents SET status = 'ingested', doc_mac = ? WHERE id = ?",
        args: [
          documentMac(keyring, { id: doc.id, status: "ingested", owner: doc.owner, doc_type: doc.doc_type }),
          doc.id,
        ],
      });
      if (req.headers.accept?.includes("text/html")) {
        return res.redirectAfterPost("/dashboard/tax?tab=documents");
      }
      res.json({ ok: true });
    } catch (err) {
      res.status(500).json({ error: plainMessage(err) });
    }
  });

  // POST /api/tax/documents/:id/delete — remove a document
  router.post("/api/tax/documents/:id/delete", authMiddleware, async (req, res) => {
    try {
      const db = await getDb();
      // Get file path to delete the uploaded file
      const result = await db.execute({ sql: "SELECT file_path FROM tax_documents WHERE id = ?", args: [req.params.id] });
      // Only a regular file inside a documents folder is ever removed (the path comes from the DB).
      const { storedDocumentPath } = await docsCrypto;
      const fp = storedDocumentPath(result.rows[0]?.file_path, [TAX_DOCS_DIR, LEGACY_TAX_DOCS_DIR]);
      if (fp) {
        try { (await import("node:fs")).unlinkSync(fp); } catch {}
      }
      await db.execute({ sql: "DELETE FROM tax_documents WHERE id = ?", args: [req.params.id] });
      if (req.headers.accept?.includes("text/html")) {
        return res.redirectAfterPost("/dashboard/tax?tab=documents");
      }
      res.json({ ok: true });
    } catch (err) {
      res.status(500).json({ error: plainMessage(err) });
    }
  });

  // POST /api/tax/returns/:id/mark-filed — the person says the return was sent.
  router.post("/api/tax/returns/:id/mark-filed", authMiddleware, async (req, res) => {
    try {
      const { markFiled } = await filing;
      const db = await getDb();
      const answer = await markFiled(db, {
        returnId: req.params.id,
        extensionFiled: isTrue((req.body || {}).extension_filed),
        keyring: await keyringFor(db),
      });
      if (!answer.ok) {
        return res.status(409).json({ ok: false, error: answer.message, message: answer.message });
      }
      if (req.headers.accept?.includes("text/html")) {
        return res.redirectAfterPost("/dashboard/tax");
      }
      res.json({ ok: true, filedAt: answer.filedAt, message: `Return ${req.params.id} is marked filed.` });
    } catch (err) {
      res.status(500).json({ ok: false, error: plainMessage(err), message: plainMessage(err) });
    }
  });

  // POST /api/tax/returns/:id/undo-filed — reopen a filed return, on an explicit confirm.
  router.post("/api/tax/returns/:id/undo-filed", authMiddleware, async (req, res) => {
    try {
      const { undoMarkFiled } = await filing;
      const db = await getDb();
      const answer = await undoMarkFiled(db, {
        returnId: req.params.id,
        confirm: isTrue((req.body || {}).confirm),
        keyring: await keyringFor(db),
      });
      if (!answer.ok) {
        return res.status(answer.needsConfirm ? 409 : 404).json({
          ok: false,
          needsConfirm: answer.needsConfirm === true,
          error: answer.message,
          message: answer.message,
        });
      }
      if (req.headers.accept?.includes("text/html")) {
        return res.redirectAfterPost("/dashboard/tax");
      }
      res.json({ ok: true, status: answer.status, message: `Return ${req.params.id} is open again.` });
    } catch (err) {
      res.status(500).json({ ok: false, error: plainMessage(err), message: plainMessage(err) });
    }
  });

  // POST /api/tax/returns/:id/capital-gains-source — which side the capital gains come from.
  router.post("/api/tax/returns/:id/capital-gains-source", authMiddleware, async (req, res) => {
    try {
      const { setCapitalGainsSource } = await gainsSource;
      const db = await getDb();
      const keyring = await keyringFor(db);
      const answer = await setCapitalGainsSource(db, keyring, {
        returnId: req.params.id,
        source: String((req.body || {}).source ?? "").trim(),
      });
      if (!answer.ok) {
        return res.status(409).json({ ok: false, error: answer.message, message: answer.message });
      }
      if (req.headers.accept?.includes("text/html")) {
        return res.redirectAfterPost("/dashboard/tax");
      }
      res.json({
        ok: true,
        source: answer.source,
        message: `Capital gains for return ${req.params.id} now come from `
          + `${answer.source === "ledger" ? "the imported transactions" : "the entries typed in on the return"}.`,
      });
    } catch (err) {
      res.status(500).json({ ok: false, error: plainMessage(err), message: plainMessage(err) });
    }
  });

  /* ------------------------------------------------------- Investments (T3c) */

  /** The household a request is about: its return's own (read through the return's status
   * seal), or the one named, or the default one. */
  async function householdOfRequest(db, body) {
    const { resolveHousehold } = await importFlow;
    return resolveHousehold(db, {
      returnId: body.return_id,
      householdId: body.household_id,
      allowDefault: true,
      keyring: await keyringFor(db),
    });
  }

  /** Answer a browser with a redirect back to the page, and anything else with JSON. */
  function investmentsReply(req, res, { status = 200, body, page = {} }) {
    if (req.headers.accept?.includes("text/html")) {
      const query = new URLSearchParams({ tab: "investments", ...page });
      return res.redirectAfterPost(`/dashboard/tax?${query.toString()}`);
    }
    return res.status(status).json(body);
  }

  /** A failure on these routes: a plain sentence, never the error's own text (a browser form is sent back to the page). */
  async function investmentsFail(req, res, err) {
    const { isAtRestError } = await atRest;
    const message = isAtRestError(err)
      ? String(err.message)
      : "Something went wrong on our side, so nothing was saved. Please try again.";
    if (!isAtRestError(err)) console.warn(`[tax] investments: ${err?.message ?? err}`);
    return investmentsReply(req, res, { status: isAtRestError(err) ? 409 : 500, body: { ok: false, message }, page: { problem: message } });
  }

  // GET /api/tax/investments — the status view, in words.
  router.get("/api/tax/investments", authMiddleware, async (req, res) => {
    try {
      const db = await getDb();
      const where = await householdOfRequest(db, req.query);
      if (!where.ok) return res.status(409).json({ ok: false, message: where.message });
      const { reviewLedger } = await importFlow;
      res.json(await reviewLedger(db, await keyringFor(db), { householdId: where.householdId }));
    } catch (err) {
      return investmentsFail(req, res, err);
    }
  });

  // POST /api/tax/investments/accounts — add an account (regular, IRA, spouse's).
  router.post("/api/tax/investments/accounts", authMiddleware, async (req, res) => {
    try {
      const db = await getDb();
      const body = req.body || {};
      const where = await householdOfRequest(db, body);
      if (!where.ok) return investmentsReply(req, res, { status: 409, body: { ok: false, message: where.message }, page: { problem: where.message } });
      const { addAccount } = await importFlow;
      const made = await addAccount(db, await keyringFor(db), {
        householdId: where.householdId, name: String(body.name ?? ""), accountType: body.account_type,
        owner: body.owner, custodian: String(body.custodian ?? "").trim() || undefined, closed: isTrue(body.closed),
      });
      if (!made.ok) return investmentsReply(req, res, { status: 400, body: { ok: false, message: made.message }, page: { problem: made.message } });
      return investmentsReply(req, res, { status: 201, body: { ok: true, id: made.id, message: made.message }, page: { message: made.message } });
    } catch (err) {
      return investmentsFail(req, res, err);
    }
  });

  // POST /api/tax/investments/preview — read a file or a typed 1099 and say what saving it would do. Writes nothing.
  router.post("/api/tax/investments/preview", authMiddleware, (req, res, next) => {
    investmentUpload.single("file")(req, res, (err) => {
      if (!err) return next();
      const message = `${err.message}. Nothing was imported.`;
      investmentsReply(req, res, { status: 400, body: { ok: false, message }, page: { problem: message } });
    });
  }, async (req, res) => {
    try {
      const db = await getDb();
      const body = req.body || {};
      const flow = await importFlow;
      const where = await householdOfRequest(db, body);
      if (!where.ok) return investmentsReply(req, res, { status: 409, body: { ok: false, message: where.message }, page: { problem: where.message } });

      const source = String(body.source ?? "");
      const isEntrySource = /^1099[-_](b|da|summary)$/i.test(source);
      let entry = body.entry;
      if (typeof entry === "string") { try { entry = JSON.parse(entry); } catch { entry = undefined; } }
      if (isEntrySource && !entry) entry = flow.entryFromForm(source, body);
      const isPdf = req.file && (req.file.mimetype === "application/pdf" || /\.pdf$/i.test(req.file.originalname || ""));
      const text = req.file && !isPdf ? req.file.buffer.toString("utf8") : (typeof body.text === "string" && body.text.trim() !== "" ? body.text : undefined);
      const hasInput = Boolean(req.file) || text !== undefined || (isEntrySource && entry && ((entry.rows?.length ?? 0) > 0 || (entry.boxes?.length ?? 0) > 0));
      if (!hasInput) {
        const message = "There is nothing to read yet: choose a file, or fill in the form. Nothing was imported.";
        return investmentsReply(req, res, { status: 400, body: { ok: false, message }, page: { problem: message } });
      }

      const preview = await flow.previewImport(db, await keyringFor(db), {
        householdId: where.householdId, accountId: body.account_id, source, text, entry,
        pdf: isPdf ? req.file.buffer : undefined, corrected: isTrue(body.corrected), owner: body.owner || undefined,
      });
      if (!preview.ok) return investmentsReply(req, res, { status: 409, body: { ok: false, message: preview.message }, page: { problem: preview.message } });
      return investmentsReply(req, res, {
        body: { ok: true, importId: preview.importId, review: preview.review }, page: {},
      });
    } catch (err) {
      return investmentsFail(req, res, err);
    }
  });

  // POST /api/tax/investments/confirm — save what the preview showed, with the person's choices.
  router.post("/api/tax/investments/confirm", authMiddleware, async (req, res) => {
    try {
      const db = await getDb();
      const body = req.body || {};
      const flow = await importFlow;
      const choices = body.choices && typeof body.choices === "object" ? body.choices : flow.choicesFromForm(body);
      // The household is always the request's own (named, or the default one), never left unchecked.
      const where = await householdOfRequest(db, body);
      if (!where.ok) return investmentsReply(req, res, { status: 409, body: { ok: false, message: where.message }, page: { problem: where.message } });
      const done = await flow.confirmImport(db, await keyringFor(db), {
        importId: body.import_id, householdId: where.householdId, choices,
      });
      if (!done.ok) return investmentsReply(req, res, { status: 409, body: { ok: false, message: done.message }, page: { problem: done.message } });
      return investmentsReply(req, res, { body: { ok: true, message: done.message }, page: { message: done.message } });
    } catch (err) {
      return investmentsFail(req, res, err);
    }
  });

  // POST /api/tax/investments/cancel — throw a preview away; nothing was saved.
  router.post("/api/tax/investments/cancel", authMiddleware, async (req, res) => {
    try {
      const { cancelImport } = await importFlow;
      const body = req.body || {};
      const where = await householdOfRequest(await getDb(), body);
      if (!where.ok) return investmentsReply(req, res, { status: 409, body: { ok: false, message: where.message }, page: { problem: where.message } });
      const done = await cancelImport(body.import_id, where.householdId);
      if (!done.ok) return investmentsReply(req, res, { status: 409, body: { ok: false, message: done.message }, page: { problem: done.message } });
      return investmentsReply(req, res, { body: { ok: true, message: done.message }, page: { message: done.message } });
    } catch (err) {
      return investmentsFail(req, res, err);
    }
  });

  // POST /api/tax/investments/basis — give one purchase its cost by hand (kept over later imports).
  router.post("/api/tax/investments/basis", authMiddleware, async (req, res) => {
    try {
      const db = await getDb();
      const body = req.body || {};
      const where = await householdOfRequest(db, body);
      if (!where.ok) return investmentsReply(req, res, { status: 409, body: { ok: false, message: where.message }, page: { problem: where.message } });
      const cleaned = String(body.cost ?? "").replace(/[$,\s]/g, "");
      const cost = cleaned === "" ? NaN : Number(cleaned);
      const { fixBasis } = await importFlow;
      const done = await fixBasis(db, await keyringFor(db), { householdId: where.householdId, lotId: String(body.lot_id ?? ""), cost, note: body.note });
      if (!done.ok) return investmentsReply(req, res, { status: 409, body: { ok: false, message: done.message }, page: { problem: done.message } });
      return investmentsReply(req, res, { body: { ok: true, message: done.message }, page: { message: done.message } });
    } catch (err) {
      return investmentsFail(req, res, err);
    }
  });


  // GET /api/tax/backups — the safety backups the ledger migration left behind.
  router.get("/api/tax/backups", authMiddleware, async (req, res) => {
    try {
      const { backupNotice, listBackups, rotationNotice } = await backups;
      const db = await getDb();
      // The key in use says which backups it is the key of; without one nothing is said
      // about a passphrase change.
      let keyring = null;
      try { keyring = await keyringFor(db); } catch { keyring = null; }
      const entries = await listBackups(db, keyring);
      res.json({
        backups: entries,
        notice: backupNotice({
          returns: await filedReturns(db, keyring),
          today: new Date(),
          backupCount: entries.length,
        }),
        rotation: rotationNotice(entries),
      });
    } catch (err) {
      res.status(500).json({ error: plainMessage(err) });
    }
  });

  // POST /api/tax/backups/delete — delete one backup file, after an explicit confirm.
  router.post("/api/tax/backups/delete", authMiddleware, async (req, res) => {
    try {
      const { deleteBackup } = await backups;
      const db = await getDb();
      const body = req.body || {};
      const answer = await deleteBackup(db, {
        name: String(body.name ?? ""),
        confirm: isTrue(body.confirm),
      });
      if (!answer.ok) {
        return res.status(409).json({ ok: false, error: answer.message, message: answer.message });
      }
      if (req.headers.accept?.includes("text/html")) {
        return res.redirectAfterPost("/dashboard/tax");
      }
      res.json({ ok: true, message: answer.message });
    } catch (err) {
      res.status(500).json({ ok: false, error: plainMessage(err), message: plainMessage(err) });
    }
  });

  return router;
}
