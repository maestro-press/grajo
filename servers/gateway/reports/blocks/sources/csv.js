/**
 * CSV reading shared by `workspace_file` and `http_csv`: one document as rows of cells, and as items
 * with the first row naming the fields. At most `MAX_ITEMS` items are kept; a row with more cells than
 * the header names is `bad_csv`.
 *
 * Size budget (applies to `workspace_file` too, which shares this parser): a header row or a data row of
 * more than `MAX_COLUMNS` cells is `bad_csv`. Parsing stops once the header plus `MAX_ITEMS` data rows are
 * kept (the rest is truncated), which bounds the cells at `MAX_ITEMS` x `MAX_COLUMNS`.
 */

export const MAX_ITEMS = 5000;
export const MAX_COLUMNS = 256;

function fail(code) {
  const err = new Error(code);
  err.code = code;
  return err;
}

/**
 * One CSV document as rows of cells. Quoted fields keep their commas and newlines (a doubled quote
 * inside a quoted field is one quote), CRLF and LF both end a record, a last record with no line end is
 * still a record, and an empty line is no record at all.
 */
export function parseCsv(input) {
  const rows = [];
  let row = [];
  let cell = "";
  let quoted = false;
  let cellStarted = false;
  let i = 0;
  const keep = () => {
    if (row.length > MAX_COLUMNS) throw fail("bad_csv");
    if (row.length === 1 && row[0] === "") return;
    rows.push(row);
  };
  while (i < input.length && rows.length <= MAX_ITEMS) {
    const ch = input[i];
    if (quoted) {
      if (ch === "\"") {
        if (input[i + 1] === "\"") {
          cell += "\"";
          i += 2;
          continue;
        }
        quoted = false;
        i += 1;
        continue;
      }
      cell += ch;
      i += 1;
      continue;
    }
    if (ch === "\"" && !cellStarted) {
      quoted = true;
      cellStarted = true;
      i += 1;
      continue;
    }
    if (ch === ",") {
      row.push(cell);
      // Refused while the row grows, so one long line of commas never fills a huge array first.
      if (row.length >= MAX_COLUMNS) throw fail("bad_csv");
      cell = "";
      cellStarted = false;
      i += 1;
      continue;
    }
    if (ch === "\r" || ch === "\n") {
      row.push(cell);
      keep();
      row = [];
      cell = "";
      cellStarted = false;
      i += ch === "\r" && input[i + 1] === "\n" ? 2 : 1;
      continue;
    }
    cell += ch;
    cellStarted = true;
    i += 1;
  }
  if (rows.length <= MAX_ITEMS && (cellStarted || cell !== "" || row.length > 0)) {
    row.push(cell);
    keep();
  }
  return rows;
}

/** A CSV document as items, the first row naming the fields. */
export function itemsOfCsv(textValue) {
  const rows = parseCsv(textValue);
  if (rows.length === 0) throw fail("empty_file");
  if (rows[0].length > MAX_COLUMNS) throw fail("bad_csv");
  const headers = rows[0].map((name) => name.trim());
  if (!headers.length || headers.every((name) => !name)) throw fail("bad_csv");
  const items = [];
  for (const row of rows.slice(1)) {
    if (row.length > headers.length) throw fail("bad_csv");
    const item = {};
    headers.forEach((name, index) => {
      if (!name) return;
      item[name] = index < row.length ? row[index] : "";
    });
    items.push(item);
    if (items.length >= MAX_ITEMS) break;
  }
  return items;
}
