/**
 * The words the block forms show: one table of labels and help lines, kept apart from the field schema
 * (`block-schema.js`) so the copy can be reviewed and replaced on its own.
 *
 * Three key shapes, and nothing else:
 *   - `<type>.<field>`         the field's LABEL;
 *   - `<type>.<field>.help`    the field's HELP line;
 *   - `<type>.<field>.<value>` a CHOICE's label, for every choice, even a self-explanatory one
 *                              (`filter.op.eq`, `sort.direction.asc`). A choice value spelled `help`
 *                              would collide with the help key; no choice in the schema carries that
 *                              spelling, and the key-set test in `tests/reports-block-schema.test.js`
 *                              fails on a key claimed by two purposes.
 *
 * `sort.direction` has no help line: its entry is the empty string in both languages, which the form reads
 * as "show no help" (`html.js` and `client.js` render a help span only when it is non-empty).
 *
 * The table must hold exactly the keys the schema uses and no others: `tests/reports-block-schema.test.js`
 * compares it with the schema's own label/help/choice keys in both directions, so a new field without copy
 * (or a copy line for a field that is gone) fails before it can reach a form.
 *
 * `BLOCK_SCHEMA_COPY_FINAL` says whether these are the approved words (`true` while no value is still its
 * own key). It is re-exported from `block-schema.js`, next to the fields that read the table.
 */

/** One line of copy: the English words and the Spanish (tú) words. */
function line(en, es) {
  return Object.freeze({ en, es });
}

/** Every key the field schema reads, with its words, grouped by block type and field. */
const COPY = Object.freeze({
  // get data
  "rss.url": line("Feed address", "Dirección de la fuente"),
  "rss.url.help": line(
    "The web address of the feed, starting with https://.",
    "La dirección web de la fuente; empieza por https://.",
  ),
  "http_csv.url": line("Spreadsheet address", "Dirección de la hoja de cálculo"),
  "http_csv.url.help": line(
    "A link to a CSV file, starting with https://.",
    "Un enlace a un archivo CSV; empieza por https://.",
  ),
  "http_json.url": line("Data address", "Dirección de los datos"),
  "http_json.url.help": line(
    "A link that returns JSON, starting with https://.",
    "Un enlace que devuelve JSON; empieza por https://.",
  ),
  "http_json.itemsPath": line("Where the list is", "Dónde está la lista"),
  "http_json.itemsPath.help": line(
    "Leave empty if the link returns a list. Otherwise the path to it, like data.items.",
    "Déjalo vacío si el enlace devuelve una lista. Si no, la ruta hasta ella, como data.items.",
  ),
  "mail_alerts.accountId": line("Mail account", "Cuenta de correo"),
  "mail_alerts.accountId.help": line(
    "Which connected mail account to read.",
    "Qué cuenta de correo conectada se lee.",
  ),
  "mail_alerts.label": line("Label", "Etiqueta"),
  "mail_alerts.label.help": line(
    "Read emails with this label. Fill in a label or a folder, not both.",
    "Lee los correos con esta etiqueta. Rellena una etiqueta o una carpeta, no las dos.",
  ),
  "mail_alerts.folder": line("Folder", "Carpeta"),
  "mail_alerts.folder.help": line(
    "Read emails in this folder. Fill in a label or a folder, not both.",
    "Lee los correos de esta carpeta. Rellena una etiqueta o una carpeta, no las dos.",
  ),
  "mail_alerts.sinceDays": line("Days to look back", "Días hacia atrás"),
  "mail_alerts.sinceDays.help": line(
    "How many days of email to read, from 1 to 60.",
    "Cuántos días de correo se leen, de 1 a 60.",
  ),
  "workspace_file.path": line("File", "Archivo"),
  "workspace_file.path.help": line(
    "A CSV or JSON file in this project's folder, like data/listings.csv.",
    "Un archivo CSV o JSON de la carpeta de este proyecto, como data/listings.csv.",
  ),
  // shape
  "filter.field": line("Column", "Columna"),
  "filter.field.help": line("The column to check.", "La columna que se revisa."),
  "filter.op": line("Rule", "Regla"),
  "filter.op.help": line(
    "How the column is compared with the value.",
    "Cómo se compara la columna con el valor.",
  ),
  "filter.op.eq": line("is", "es"),
  "filter.op.ne": line("is not", "no es"),
  "filter.op.in": line("is one of", "es uno de"),
  "filter.op.not_in": line("is none of", "no es ninguno de"),
  "filter.op.contains": line("contains", "contiene"),
  "filter.op.gt": line("is more than", "es mayor que"),
  "filter.op.gte": line("is at least", "es al menos"),
  "filter.op.lt": line("is less than", "es menor que"),
  "filter.op.lte": line("is at most", "es como mucho"),
  "filter.op.exists": line("has a value", "tiene un valor"),
  "filter.value": line("Value", "Valor"),
  "filter.value.help": line(
    "What to compare with. For \"is one of\", list each value.",
    "Con qué se compara. Para «es uno de», pon cada valor.",
  ),
  "sort.field": line("Column", "Columna"),
  "sort.field.help": line("The column to sort by.", "La columna por la que se ordena."),
  "sort.direction": line("Order", "Orden"),
  // No help line for this field: the empty string is "no help shown", never a word.
  "sort.direction.help": line("", ""),
  "sort.direction.asc": line(
    "Lowest first (A to Z, oldest first)",
    "De menor a mayor (A a la Z, lo más antiguo primero)",
  ),
  "sort.direction.desc": line(
    "Highest first (Z to A, newest first)",
    "De mayor a menor (Z a la A, lo más reciente primero)",
  ),
  "dedupe_seen.keyField": line("What makes an item the same", "Qué hace que un elemento sea el mismo"),
  "dedupe_seen.keyField.help": line(
    "A column that is the same each time for the same item, like its link or ID.",
    "Una columna que no cambia para el mismo elemento, como su enlace o su ID.",
  ),
  "dedupe_seen.refreshFields": line("Send again when these change", "Volver a enviar si cambian"),
  "dedupe_seen.refreshFields.help": line(
    "Optional. If one of these columns changes, the item is sent again.",
    "Opcional. Si cambia alguna de estas columnas, el elemento se vuelve a enviar.",
  ),
  "diff_last.keyField": line("What makes an item the same", "Qué hace que un elemento sea el mismo"),
  "diff_last.keyField.help": line(
    "A column that is the same each time for the same item. Each item is marked new, changed or the same; items that left are marked gone.",
    "Una columna que no cambia para el mismo elemento. Cada elemento se marca como nuevo, cambiado o igual; los que ya no están se marcan como desaparecidos.",
  ),
  // show
  "text.content": line("Text", "Texto"),
  "text.content.help": line(
    "The words to show at this point in the report.",
    "El texto que aparece en este punto del informe.",
  ),
  "text.heading": line("Heading", "Título"),
  "text.heading.help": line("Optional.", "Opcional."),
  "table.columns": line("Columns", "Columnas"),
  "table.columns.help": line(
    "The columns to show, in order.",
    "Las columnas que se muestran, en orden.",
  ),
  "table.maxRows": line("Most rows", "Máximo de filas"),
  "table.maxRows.help": line(
    "Optional. Show at most this many rows.",
    "Opcional. Muestra como mucho este número de filas.",
  ),
  "table.heading": line("Heading", "Título"),
  "table.heading.help": line("Optional.", "Opcional."),
  "cards.fields": line("What each card shows", "Qué muestra cada tarjeta"),
  "cards.fields.help": line(
    "The columns to show on each card, in order.",
    "Las columnas que aparecen en cada tarjeta, en orden.",
  ),
  "cards.maxRows": line("Most cards", "Máximo de tarjetas"),
  "cards.maxRows.help": line(
    "Optional. Show at most this many cards.",
    "Opcional. Muestra como mucho este número de tarjetas.",
  ),
  "cards.heading": line("Heading", "Título"),
  "cards.heading.help": line("Optional.", "Opcional."),
  "chart.kind": line("Chart type", "Tipo de gráfico"),
  "chart.kind.help": line("How the values are drawn.", "Cómo se dibujan los valores."),
  "chart.kind.bar": line("Bars", "Barras"),
  "chart.kind.line": line("Line", "Línea"),
  "chart.kind.point": line("Dots", "Puntos"),
  "chart.kind.area": line("Area", "Área"),
  "chart.x": line("Across (x)", "Horizontal (x)"),
  "chart.x.help": line(
    "The column along the bottom.",
    "La columna de la parte de abajo.",
  ),
  "chart.y": line("Up (y)", "Vertical (y)"),
  "chart.y.help": line(
    "The column of numbers to draw. Not used when counting items.",
    "La columna de números que se dibuja. No se usa al contar elementos.",
  ),
  "chart.aggregate": line("Combine values", "Combinar valores"),
  "chart.aggregate.help": line(
    "What to do when several rows share the same x.",
    "Qué hacer cuando varias filas tienen el mismo x.",
  ),
  "chart.aggregate.none": line("Don't combine", "No combinar"),
  "chart.aggregate.count": line("Count items", "Contar elementos"),
  "chart.aggregate.sum": line("Add up", "Sumar"),
  "chart.aggregate.mean": line("Average", "Promedio"),
  "chart.color": line("Split by", "Separar por"),
  "chart.color.help": line(
    "Optional. A column that splits the chart into series; each series also gets its own shape or line style and is named in the legend.",
    "Opcional. Una columna que separa el gráfico en series; cada serie tiene también su propia forma o estilo de línea y aparece en la leyenda.",
  ),
  "chart.xType": line("Kind of x values", "Tipo de valores en x"),
  "chart.xType.help": line(
    "Whether the x column holds names, dates or numbers.",
    "Si la columna x tiene nombres, fechas o números.",
  ),
  "chart.xType.nominal": line("Names", "Nombres"),
  "chart.xType.temporal": line("Dates", "Fechas"),
  "chart.xType.quantitative": line("Numbers", "Números"),
  "chart.title": line("Chart title", "Título del gráfico"),
  "chart.title.help": line("Optional.", "Opcional."),
  "map.latField": line("Latitude column", "Columna de latitud"),
  "map.latField.help": line(
    "The column with each item's latitude.",
    "La columna con la latitud de cada elemento.",
  ),
  "map.lonField": line("Longitude column", "Columna de longitud"),
  "map.lonField.help": line(
    "The column with each item's longitude.",
    "La columna con la longitud de cada elemento.",
  ),
  "map.labelField": line("Label column", "Columna de etiqueta"),
  "map.labelField.help": line(
    "Optional. The column shown next to each pin.",
    "Opcional. La columna que aparece junto a cada marcador.",
  ),
});

/** Every key the field schema reads, in table order. */
const KEYS = Object.freeze(Object.keys(COPY));

/** The copy table: key -> `{en, es}`, frozen. */
export const BLOCK_SCHEMA_COPY = Object.freeze(Object.fromEntries(
  KEYS.map((key) => [key, COPY[key]]),
));

/**
 * Are these the approved owner-facing words? TRUE while no value is still its own key (a test pins the two
 * together, so the flag cannot drift from the table).
 */
export const BLOCK_SCHEMA_COPY_FINAL = true;