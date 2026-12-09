/**
 * The words the report builder shows: the three group names, one label per block type, the card controls,
 * the two save sentences, the pending-change review and every answer the client writes. Kept apart from
 * `html.js`/`client.js` so the copy can be reviewed and replaced on its own, exactly as the block forms'
 * own table (`reports/block-schema-copy.js`) is.
 *
 * Keys are read by `html.js` (server-rendered) and by `client.js` (as the strings the page's inert JSON
 * block carries), so one table feeds both and the two can never disagree.
 *
 * WHY NOT THE DASHBOARD i18n TABLE: that table's parity gate refuses a key whose Spanish equals its
 * English (an identical `es` is an invisible missing translation) and it is one table for the whole
 * dashboard. The builder's words are reviewed as one block-kit list of their own, so the page reads them
 * through `builderCopy()` below instead of `t()`.
 *
 * `BUILDER_COPY_FINAL` says whether these are the approved words (`true` while no value is still its own
 * key).
 */

/** One line of copy: the English words and the Spanish (tú) words. */
function line(en, es) {
  return Object.freeze({ en, es });
}

/** Every key the builder reads, grouped the way the page uses them. */
const COPY = Object.freeze({
  // The three groups, in run order.
  "reports.builder.group.data": line("Get data", "Obtener datos"),
  "reports.builder.group.shape": line("Shape", "Ajustar"),
  "reports.builder.group.show": line("Show", "Mostrar"),
  // One label per block type (a registry type with no label of its own reads `unknown`).
  "reports.builder.type.rss": line("News feed (RSS)", "Fuente de noticias (RSS)"),
  "reports.builder.type.http_csv": line("Spreadsheet link (CSV)", "Enlace a una hoja de cálculo (CSV)"),
  "reports.builder.type.http_json": line("Data link (JSON)", "Enlace a datos (JSON)"),
  "reports.builder.type.mail_alerts": line("Emails in a label or folder", "Correos de una etiqueta o carpeta"),
  "reports.builder.type.workspace_file": line("File from this project", "Archivo de este proyecto"),
  "reports.builder.type.filter": line("Keep only matching items", "Quedarse solo con lo que coincide"),
  "reports.builder.type.sort": line("Sort", "Ordenar"),
  "reports.builder.type.dedupe_seen": line("Skip what was already sent", "Omitir lo que ya se envió"),
  "reports.builder.type.diff_last": line("Compare with last time", "Comparar con la vez anterior"),
  "reports.builder.type.text": line("Text", "Texto"),
  "reports.builder.type.table": line("Table", "Tabla"),
  "reports.builder.type.cards": line("Cards", "Tarjetas"),
  "reports.builder.type.map": line("Map", "Mapa"),
  "reports.builder.type.ai_commentary": line("AI summary", "Resumen con IA"),
  "reports.builder.type.custom": line("Custom step", "Paso personalizado"),
  "reports.builder.type.layered_map": line("Layered map", "Mapa por capas"),
  "reports.builder.type.choropleth": line("Shaded map", "Mapa sombreado"),
  "reports.builder.type.dataset": line("Dataset", "Conjunto de datos"),
  "reports.builder.type.enrich_lookup": line("Add details from a lookup", "Añadir datos de una búsqueda"),
  "reports.builder.type.link_template": line("Build links", "Crear enlaces"),
  "reports.builder.type.chart": line("Chart", "Gráfico"),
  "reports.builder.type.annotate": line("AI notes on each item", "Notas con IA en cada elemento"),
  "reports.builder.type.unknown": line("Unknown block", "Bloque desconocido"),
  // The card controls, the entry rows of a list field, and what a card says about its own state.
  "reports.builder.add": line("Add a block", "Añadir un bloque"),
  "reports.builder.edit": line("Edit", "Editar"),
  "reports.builder.done": line("Done", "Listo"),
  "reports.builder.up": line("Move up", "Subir"),
  "reports.builder.down": line("Move down", "Bajar"),
  "reports.builder.remove": line("Remove", "Quitar"),
  "reports.builder.readOnly": line("Edit in Advanced", "Editar en Avanzado"),
  "reports.builder.entryAdd": line("Add another", "Añadir otro"),
  "reports.builder.entryRemove": line("Remove this one", "Quitar este"),
  "reports.builder.oneOf": line("Fill in one of these, not both.", "Rellena uno de estos, no los dos."),
  "reports.builder.noFormFields": line("This block has nothing to set.", "Este bloque no tiene nada que configurar."),
  "reports.builder.empty": line("No blocks yet. Add one to start.", "Todavía no hay bloques. Añade uno para empezar."),
  "reports.builder.noSettings": line("No settings.", "Sin ajustes."),
  // A block whose form has no inputs still says what it DOES, where the empty form would say it has
  // nothing to set. One key per block type that carries such a line, read by type (`cardText.<type>`).
  "reports.builder.cardText.ai_commentary": line(
    "The model this report uses writes a short summary of its items.",
    "El modelo que usa este informe escribe un resumen breve de sus elementos.",
  ),
  // Saving.
  "reports.builder.save": line("Save", "Guardar"),
  "reports.builder.checking": line("Checking…", "Comprobando…"),
  "reports.builder.invalid": line("Some fields need fixing. They're marked below.", "Hay campos que corregir. Están marcados abajo."),
  "reports.builder.notJson": line("That isn't valid JSON, so nothing was saved.", "Eso no es JSON válido, así que no se guardó nada."),
  "reports.builder.needGoLive": line(
    "This changes where the report gets its data, so it will need a new preview and your go-live.",
    "Esto cambia de dónde saca los datos el informe, así que necesitará una vista previa nueva y tu aprobación para publicarlo.",
  ),
  "reports.builder.saved": line("Saved. The next run uses it.", "Guardado. La próxima ejecución lo usará."),
  "reports.builder.reload": line(
    "This report changed since you opened it, so nothing was saved. Reload the page and make your change again.",
    "Este informe cambió desde que lo abriste, así que no se guardó nada. Vuelve a cargar la página y haz tu cambio otra vez.",
  ),
  // Advanced: the recipe JSON.
  "reports.builder.advanced": line("Advanced", "Avanzado"),
  "reports.builder.advancedHint": line(
    "The report's recipe as JSON. Saving here goes through the same checks as the builder.",
    "La receta del informe en JSON. Guardar aquí pasa por las mismas comprobaciones que el editor.",
  ),
  // The pending-change review, which is the Apply card's own diff.
  "reports.builder.pendingChangeFirst": line(
    "A bot changed this report since you last approved it. Review the changes first.",
    "Un bot cambió este informe desde la última vez que lo aprobaste. Revisa los cambios primero.",
  ),
  "reports.builder.pending.title": line(
    "Changes since you last approved this report",
    "Cambios desde la última vez que aprobaste este informe",
  ),
  "reports.builder.pending.unreadable": line(
    "Crow couldn't read these changes, so they can't be accepted here. Start from the version you approved.",
    "Crow no pudo leer estos cambios, así que no se pueden aceptar aquí. Empieza desde la versión que aprobaste.",
  ),
  "reports.builder.pending.truncated": line(
    "Only some of the changes fit here. Start from the version you approved, or review them under Advanced.",
    "Aquí solo caben algunos cambios. Empieza desde la versión que aprobaste o revísalos en Avanzado.",
  ),
  "reports.builder.pending.accept": line("Accept these changes", "Aceptar estos cambios"),
  "reports.builder.pending.startSealed": line("Start from the version I approved", "Empezar desde la versión que aprobé"),
  "reports.builder.pending.started": line(
    "You're editing the version you approved. Nothing changes until you press Save.",
    "Estás editando la versión que aprobaste. No cambia nada hasta que pulses Guardar.",
  ),
  "reports.builder.before": line("Before", "Antes"),
  "reports.builder.after": line("After", "Después"),
  "reports.builder.change.added": line("Added", "Añadido"),
  "reports.builder.change.changed": line("Changed", "Cambiado"),
  "reports.builder.change.removed": line("Removed", "Quitado"),
  "reports.builder.change.recipe": line("Whole recipe", "Receta completa"),
  "reports.builder.change.order": line("Block order", "Orden de los bloques"),
  // Creating a report by building it.
  "reports.builder.build": line("Build it step by step", "Crearlo paso a paso"),
});

/** Every builder key, in table order. */
const KEYS = Object.freeze(Object.keys(COPY));

/** The copy table: key -> `{en, es}`, frozen. */
export const BUILDER_COPY = Object.freeze(Object.fromEntries(
  KEYS.map((key) => [key, COPY[key]]),
));

/**
 * Are these the approved owner-facing words? TRUE while no value is still its own key (a test pins the two
 * together, so the flag cannot drift from the table).
 */
export const BUILDER_COPY_FINAL = true;

/**
 * One builder word in the page's language. A key the table does not hold answers itself, so a typo shows
 * up as a key on the page instead of an empty label or an exception.
 *
 * @param {string} key
 * @param {string} [lang="en"]
 * @returns {string}
 */
export function builderCopy(key, lang = "en") {
  const entry = BUILDER_COPY[key];
  if (!entry) return key;
  return entry[lang] || entry.en || key;
}

/** The keys, for the page's JSON block and for the copy test. */
export function builderCopyKeys() {
  return KEYS;
}

/** Every builder string for one language, as the client's inert JSON block carries them. */
export function builderStrings(lang = "en") {
  const out = {};
  for (const key of KEYS) out[key] = builderCopy(key, lang);
  return out;
}

export default BUILDER_COPY;