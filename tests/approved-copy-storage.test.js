/**
 * Operator-approved copy (D3, D4) for Shared Storage, pinned verbatim in EN and ES:
 *   D3 the bell body of the "Shared Storage stopped" alert (spool file + drained notification);
 *   D4 the message the Shared Storage page shows for `storage_endpoint_unsupported`.
 * (D7, the satellite-moved sentence, is pinned in tests/satellite-pin-cli.test.js.)
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const D3_EN = "Shared Storage stopped working because its address or security setting changed after the keys were saved. If you didn't change it, a bot may have. Check the address, then enter both keys again in Settings.";
const D3_ES = "El almacenamiento compartido dejó de funcionar porque su dirección o su ajuste de seguridad cambió después de guardar las claves. Si no lo cambiaste tú, puede haberlo hecho un bot. Revisa la dirección y vuelve a escribir ambas claves en Ajustes.";
const D4_EN = "This address can't be used for shared storage. Use a host name or an IPv4 address with a port, without a path.";
const D4_ES = "Esta dirección no se puede usar para el almacenamiento compartido. Usa un nombre de host o una dirección IPv4 con puerto, sin ruta.";

const { t } = await import("../servers/gateway/dashboard/shared/i18n.js");
const alertSpool = await import("../servers/shared/alert-spool.js");
const { noteStorageCredentialRefusal, _resetStorageAlertForTest } = await import("../servers/shared/storage-shared-alert.js");

test("D3 and D4 exist verbatim in English and Spanish", () => {
  assert.equal(t("storage.alert.stopped", "en"), D3_EN);
  assert.equal(t("storage.alert.stopped", "es"), D3_ES);
  assert.equal(t("storage.error.endpointUnsupported", "en"), D4_EN);
  assert.equal(t("storage.error.endpointUnsupported", "es"), D4_ES);
});

test("D3: the storage alert spools the sentence and the drain shows it in the owner's language", async () => {
  const root = mkdtempSync(join(tmpdir(), "copy-d3-"));
  const savedHost = process.env.CROW_STORAGE_FROM_HOST;
  delete process.env.CROW_STORAGE_FROM_HOST;
  try {
    alertSpool._setAlertsRootForTest(root);
    _resetStorageAlertForTest();
    assert.equal(noteStorageCredentialRefusal("storage_credentials_unbound"), "rang");
    const dir = join(root, "pending");
    const [name] = readdirSync(dir).filter((f) => f.endsWith(".json"));
    const rec = JSON.parse(readFileSync(join(dir, name), "utf8"));
    assert.equal(rec.title, "Crow alert");
    assert.equal(rec.body, D3_EN);
    assert.equal(rec.bodyKey, "storage.alert.stopped");

    for (const [lang, want] of [["es", D3_ES], ["en", D3_EN]]) {
      // put the file back in pending for each drain
      const seen = [];
      const db = { execute: async ({ sql }) => (/dashboard_settings/.test(sql) ? { rows: [{ value: lang }] } : { rows: [] }) };
      const out = await alertSpool.drainAlertSpool(db, {
        createNotification: async (_db, n) => { seen.push(n); return { id: 1 }; },
        log: () => {},
      });
      assert.equal(out.delivered, 1);
      assert.equal(seen[0].body, want);
      if (lang === "es") {
        // re-spool a fresh day's file for the English pass
        alertSpool.writeAlertFile({ code: "storage_credentials_unbound", body: D3_EN, bodyKey: "storage.alert.stopped", at: "2030-01-01T00:00:00.000Z" });
      }
    }
  } finally {
    alertSpool._setAlertsRootForTest(null);
    if (savedHost !== undefined) process.env.CROW_STORAGE_FROM_HOST = savedHost;
    rmSync(root, { recursive: true, force: true });
  }
});

test("D4: the Shared Storage page maps storage_endpoint_unsupported to the approved sentence, keeping the JSON code", () => {
  const src = readFileSync(new URL("../servers/gateway/dashboard/settings/sections/shared-storage.js", import.meta.url), "utf8");
  assert.ok(src.includes('res.status(400).json({ error: "storage_endpoint_unsupported" })'), "the handler keeps the code");
  assert.ok(src.includes('storage_endpoint_unsupported: \'${tJs("storage.error.endpointUnsupported", lang)}\''));
  assert.ok(src.includes("errText(r.json?.error)"));
});
