/**
 * The Data Dashboard panel's words: the owner-approved table (EN and ES), and the one filler.
 *
 * EVERY visible sentence the panel shows is here, and nothing else is: the approved draft of
 * 2026-11-30 (Kevin's decisions on that card included: ES for "dashboard" is "tablero", and the SQL box
 * sits behind a "Show the SQL" / "Mostrar el SQL" toggle on BOTH the Data tab and the builder). Adding a
 * sentence to a panel file instead of here is how a translation goes missing, which is why
 * tests/data-dashboard-builder.test.js fails on a key the panel asks for that this table lacks.
 *
 * A placeholder is `{n}` or `{date}` and is filled at render time by `t()`; a placeholder with no value
 * supplied is left exactly as written, so a missing number shows as `{n}` rather than as `undefined`.
 *
 * `data.show_sql` is the one key Kevin's decision added to the approved table: the Data tab's SQL box
 * (and the builder's SQL view) sit behind that toggle.
 */

/** The approved table. Every key has an EN and an ES entry, and every ES entry is translated. */
export const STRINGS = Object.freeze({
  /* ------------------------------------------------------------------------ tabs */
  "tab.data": { en: "Data", es: "Datos" },
  "tab.new": { en: "New dashboard", es: "Nuevo tablero" },
  "tab.mine": { en: "My dashboards", es: "Mis tableros" },

  /* ------------------------------------------------------------------ the Data tab */
  "data.none": {
    en: "No datasets yet. Ask your AI to make one, or put a SQLite file in your data folder's datasets/ folder.",
    es: "Aún no hay conjuntos de datos. Pídele a tu IA que cree uno, o pon un archivo SQLite en la carpeta datasets/ de tu carpeta de datos.",
  },
  "data.pick": { en: "Dataset", es: "Conjunto de datos" },
  "data.tables": { en: "Tables", es: "Tablas" },
  "data.rows": { en: "{n} rows", es: "{n} filas" },
  "data.query": { en: "Query (SQL, read-only)", es: "Consulta (SQL, solo lectura)" },
  "data.run": { en: "Run", es: "Ejecutar" },
  "data.result_cap": { en: "Showing the first {n} rows.", es: "Se muestran las primeras {n} filas." },
  "data.refused": {
    en: "This query can't run here: only one read-only statement is allowed.",
    es: "Esta consulta no se puede ejecutar aquí: solo se permite una instrucción de solo lectura.",
  },
  "data.timeout": {
    en: "The query took longer than 10 seconds and was stopped.",
    es: "La consulta tardó más de 10 segundos y se detuvo.",
  },
  "data.failed": {
    en: "The query couldn't run. Check the table and column names.",
    es: "La consulta no se pudo ejecutar. Revisa los nombres de las tablas y columnas.",
  },
  "data.show_sql": { en: "Show the SQL", es: "Mostrar el SQL" },

  /* --------------------------------------------------------------- New dashboard */
  "new.title": { en: "Dashboard name", es: "Nombre del tablero" },
  "new.source": { en: "Where the data comes from", es: "De dónde vienen los datos" },
  "new.source.dataset": { en: "A dataset", es: "Un conjunto de datos" },
  "new.source.workspace": {
    en: "A file in this project's workspace (CSV or JSON)",
    es: "Un archivo del espacio de trabajo del proyecto (CSV o JSON)",
  },
  "new.source.http_csv": { en: "A CSV file on the web", es: "Un archivo CSV en la web" },
  "new.source.http_json": { en: "JSON from a web address", es: "JSON de una dirección web" },
  "new.source.rss": { en: "A news feed (RSS)", es: "Un canal de noticias (RSS)" },
  "new.source.mail": { en: "Alerts from your mail", es: "Alertas de tu correo" },
  "new.table": { en: "Table", es: "Tabla" },
  "new.columns": { en: "Columns", es: "Columnas" },
  "new.filter_add": { en: "Add a filter", es: "Añadir un filtro" },
  "new.sort": { en: "Sort by", es: "Ordenar por" },
  "new.limit": { en: "At most {n} rows", es: "Como máximo {n} filas" },
  "new.show_sql": { en: "Show the SQL", es: "Mostrar el SQL" },
  "new.add_chart": { en: "Add a chart", es: "Añadir un gráfico" },
  "new.add_table": { en: "Add a table", es: "Añadir una tabla" },
  "new.add_map": { en: "Add a shaded map", es: "Añadir un mapa coloreado" },
  "new.add_text": { en: "Add text", es: "Añadir texto" },
  "new.chart_type": { en: "Chart type", es: "Tipo de gráfico" },
  "chart.bar": { en: "Bar", es: "Barras" },
  "chart.grouped_bar": { en: "Grouped bar", es: "Barras agrupadas" },
  "chart.line": { en: "Line", es: "Líneas" },
  "chart.scatter": { en: "Scatter", es: "Dispersión" },
  "chart.pie": { en: "Pie", es: "Circular" },
  "new.x": { en: "Across the bottom", es: "Eje horizontal" },
  "new.y": { en: "Up the side", es: "Eje vertical" },
  "new.series": { en: "Split by", es: "Separar por" },
  "new.move_up": { en: "Move up", es: "Subir" },
  "new.move_down": { en: "Move down", es: "Bajar" },
  "new.remove": { en: "Remove", es: "Quitar" },
  "new.preview": { en: "Preview", es: "Vista previa" },
  "new.save": { en: "Save dashboard", es: "Guardar tablero" },
  "new.limit_charts": {
    en: "A dashboard can hold at most {n} charts and maps.",
    es: "Un tablero puede tener como máximo {n} gráficos y mapas.",
  },

  /* ------------------------------------ the builder's own field labels (approved 2026-12-04)
   * The menus used to print their field's code word (a block setting's name); these are the words the
   * owner reads instead, EN and ES, exactly as they were approved. */
  "new.project": { en: "Project", es: "Proyecto" },
  "src.path": { en: "File in this project's workspace", es: "Archivo del espacio de trabajo del proyecto" },
  "src.url": { en: "Web address", es: "Dirección web" },
  "src.account": { en: "Mail account", es: "Cuenta de correo" },
  "src.folder": { en: "Mail folder", es: "Carpeta de correo" },
  "src.since_days": { en: "How many days back (1 to 60)", es: "Cuántos días atrás (de 1 a 60)" },
  "map.boundary_set": { en: "Boundary set", es: "Conjunto de límites" },
  "map.join_key": { en: "Column that names the region", es: "Columna que nombra la región" },
  "map.value_field": { en: "Column that sets the shade", es: "Columna que define el tono" },
  "text.heading": { en: "Heading", es: "Título" },
  "text.content": { en: "Text", es: "Texto" },

  /* ------------------------------------------------- a filter's column, its value and its operator */
  "filter.field": { en: "Column", es: "Columna" },
  "filter.value": { en: "Value", es: "Valor" },
  "op.eq": { en: "is", es: "es" },
  "op.ne": { en: "is not", es: "no es" },
  "op.contains": { en: "contains", es: "contiene" },
  "op.gt": { en: "is more than", es: "es mayor que" },
  "op.gte": { en: "is at least", es: "es al menos" },
  "op.lt": { en: "is less than", es: "es menor que" },
  "op.lte": { en: "is at most", es: "es como máximo" },
  "op.exists": { en: "has a value", es: "tiene un valor" },

  /* ------------------------------------------------------------------- the sort direction */
  "sort.asc": { en: "Lowest first", es: "De menor a mayor" },
  "sort.desc": { en: "Highest first", es: "De mayor a menor" },

  /* ----------------------------------------------------------------------------- the status words
   * COPIED VERBATIM from the Reports page's own approved pair, `projectReports.status.draft|live|paused`
   * in `servers/gateway/dashboard/shared/i18n.js`. The panel loads its words from the installed bundle's
   * own copy of this file, so it cannot import the app's table: the word is carried here instead, and
   * tests/data-dashboard-builder.test.js pins that the two tables say exactly the same thing. */
  "projectReports.status.draft": { en: "Draft", es: "Borrador" },
  "projectReports.status.live": { en: "Live", es: "En vivo" },
  "projectReports.status.paused": { en: "Paused", es: "En pausa" },

  /* ------------------------------------------------------------- My dashboards */
  "mine.none": { en: "No dashboards yet.", es: "Aún no hay tableros." },
  "mine.open": { en: "Open", es: "Abrir" },
  "mine.edit": { en: "Edit", es: "Editar" },
  "mine.refresh": { en: "Refresh now", es: "Actualizar ahora" },
  "mine.updated": { en: "Updated {date}", es: "Actualizado {date}" },
  "mine.waiting": { en: "Waiting for your OK", es: "Esperando tu aprobación" },
  "mine.go_live": { en: "Approve and go live", es: "Aprobar y publicar" },
  "mine.delete": { en: "Delete", es: "Eliminar" },
  "mine.delete_confirm": {
    en: "Delete this dashboard? Its saved versions are deleted too.",
    es: "¿Eliminar este tablero? También se eliminan sus versiones guardadas.",
  },
});

/** Every key the panel may ask for. */
export const STRING_KEYS = Object.freeze(Object.keys(STRINGS));

/** The languages this table carries. */
export const STRING_LANGS = Object.freeze(["en", "es"]);

/**
 * One entry, for one language. A language this table does not carry reads EN (the panel's `lang` comes
 * from the dashboard's own setting, which is one of the two). A key it does not carry answers the key
 * itself, so a missing word is visible as a key rather than as "undefined".
 *
 * @param {"en"|"es"} lang
 * @param {string} key
 * @returns {string}
 */
export function textOf(lang, key) {
  const entry = STRINGS[key];
  if (!entry) return String(key);
  const value = entry[lang];
  return typeof value === "string" ? value : entry.en;
}

/**
 * One sentence, in one language, with `{n}` / `{date}` (and any other `{name}`) filled from `vars`.
 * A placeholder with no value is left as written.
 *
 * @param {"en"|"es"} lang
 * @param {string} key
 * @param {Record<string, string|number>} [vars]
 * @returns {string}
 */
export function t(lang, key, vars = {}) {
  const template = textOf(lang, key);
  if (vars == null || typeof vars !== "object") return template;
  return template.replace(/\{(\w+)\}/g, (whole, name) => (
    Object.hasOwn(vars, name) ? String(vars[name]) : whole
  ));
}