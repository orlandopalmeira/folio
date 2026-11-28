/**
 * Three-way merge for CSV files, by row and cell instead of by line.
 *
 * Rows are matched by a key column (e.g. "currency"), so two people editing
 * different rows, or different cells of the same row, never clash. Only when
 * both changed the same cell to different values is there a real conflict.
 * Rows nobody changed keep their exact original text.
 */

export interface CsvRecord {
  /** Exact text of the record, without its line ending. */
  raw: string;
  fields: string[];
}

export interface CsvTable {
  delimiter: string;
  /** "\r\n" or "\n", as used by the file. */
  eol: string;
  /** Whether the file ends with a line ending. */
  trailingEol: boolean;
  header: CsvRecord;
  rows: CsvRecord[];
}

export type CsvConflict =
  | {
      id: string;
      kind: "cell";
      /** Key of the row, e.g. "EUR". */
      row: string;
      column: string;
      base: string | null;
      mine: string;
      theirs: string;
    }
  | {
      id: string;
      kind: "row";
      row: string;
      header: string[];
      /** The row as each side left it; null when that side deleted it. */
      mine: string[] | null;
      theirs: string[] | null;
    };

export type Side = "mine" | "theirs";

export type CsvMergeResult =
  | { kind: "merged"; text: string; conflicts: CsvConflict[]; keyColumn: string }
  | { kind: "conflicts"; conflicts: CsvConflict[]; keyColumn: string }
  /** The files can't be merged by row (no usable key column, columns changed…). */
  | { kind: "unsupported"; reason: string };

const BOM = "﻿";

export function detectDelimiter(firstLine: string): string {
  const counts = [",", ";", "\t"].map((d) => [d, firstLine.split(d).length - 1] as const);
  counts.sort((a, b) => b[1] - a[1]);
  return counts[0]![1] > 0 ? counts[0]![0] : ",";
}

/** Parses CSV text (RFC 4180 quoting, fields may span lines). */
export function parseCsv(text: string, delimiter?: string): CsvTable {
  const eol = text.includes("\r\n") ? "\r\n" : "\n";
  const firstLine = text.slice(0, text.indexOf("\n") === -1 ? text.length : text.indexOf("\n"));
  const delim = delimiter ?? detectDelimiter(firstLine);

  const records: CsvRecord[] = [];
  let fields: string[] = [];
  let field = "";
  let start = 0;
  let inQuotes = false;
  let i = 0;

  const endRecord = (end: number) => {
    fields.push(field);
    records.push({ raw: text.slice(start, end), fields });
    fields = [];
    field = "";
  };

  while (i < text.length) {
    const ch = text[i]!;
    if (inQuotes) {
      if (ch === '"') {
        if (text[i + 1] === '"') {
          field += '"';
          i += 2;
          continue;
        }
        inQuotes = false;
      } else {
        field += ch;
      }
      i++;
    } else if (ch === '"' && field.length === 0) {
      inQuotes = true;
      i++;
    } else if (ch === delim) {
      fields.push(field);
      field = "";
      i++;
    } else if (ch === "\n" || (ch === "\r" && text[i + 1] === "\n")) {
      endRecord(i);
      i += ch === "\r" ? 2 : 1;
      start = i;
    } else {
      field += ch;
      i++;
    }
  }
  if (start < text.length) endRecord(text.length);
  const trailingEol = text.endsWith("\n");

  // Blank lines carry no data; they are dropped rather than treated as rows.
  const [header = { raw: "", fields: [] }, ...rest] = records;
  const rows = rest.filter((row) => row.raw.trim() !== "");
  if (header.fields[0]?.startsWith(BOM)) header.fields[0] = header.fields[0].slice(1);
  return { delimiter: delim, eol, trailingEol, header, rows };
}

function formatField(value: string, delimiter: string): string {
  return /["\r\n]/.test(value) || value.includes(delimiter) || value !== value.trim()
    ? `"${value.replace(/"/g, '""')}"`
    : value;
}

function formatRecord(fields: readonly string[], delimiter: string): string {
  return fields.map((f) => formatField(f, delimiter)).join(delimiter);
}

const sameFields = (a: readonly string[], b: readonly string[]) =>
  a.length === b.length && a.every((v, i) => v === b[i]);

/**
 * Picks the column that identifies rows: the first one whose values are
 * present and unique in every version. Columns named like an id win.
 */
export function detectKeyColumn(header: readonly string[], tables: readonly CsvTable[]): number | null {
  const isKey = (column: number) =>
    tables.every((table) => {
      const seen = new Set<string>();
      return table.rows.every((row) => {
        const value = row.fields[column];
        if (value === undefined || value.trim() === "" || seen.has(value)) return false;
        seen.add(value);
        return true;
      });
    });
  const columns = header.map((_, i) => i);
  const preferred = columns.filter((i) => /^(id|key|code|uuid|sku)$|_id$|Id$/i.test(header[i]!.trim()));
  for (const column of [...preferred, ...columns]) if (isKey(column)) return column;
  return null;
}

/**
 * Merges `mine` (the draft) and `theirs` (the published version), both
 * derived from `base`. `resolutions` answers conflicts by id; once every
 * conflict has an answer the result is "merged".
 */
export function mergeCsv(
  base: string,
  mine: string,
  theirs: string,
  options: { resolutions?: Readonly<Record<string, Side>>; keyColumn?: string } = {},
): CsvMergeResult {
  const b = parseCsv(base);
  const m = parseCsv(mine, b.delimiter);
  const t = parseCsv(theirs, b.delimiter);

  if (!sameFields(b.header.fields, m.header.fields) || !sameFields(b.header.fields, t.header.fields)) {
    return { kind: "unsupported", reason: "The columns changed." };
  }
  const header = b.header.fields;
  const key =
    options.keyColumn !== undefined ? header.indexOf(options.keyColumn) : detectKeyColumn(header, [b, m, t]);
  if (key === null || key < 0) {
    return { kind: "unsupported", reason: "No column identifies each row." };
  }
  const keyColumn = header[key]!;
  const resolutions = options.resolutions ?? {};
  const delimiter = b.delimiter;

  const index = (table: CsvTable) => new Map(table.rows.map((row) => [row.fields[key]!, row]));
  const [bRows, mRows, tRows] = [index(b), index(m), index(t)];
  const conflicts: CsvConflict[] = [];
  let unresolved = false;

  /** Decides one row. Returns the record to keep, or null to drop it. */
  const decide = (rowKey: string): CsvRecord | null => {
    const br = bRows.get(rowKey);
    const mr = mRows.get(rowKey);
    const tr = tRows.get(rowKey);
    const changed = (row: CsvRecord | undefined) =>
      br === undefined ? row !== undefined : row === undefined || !sameFields(row.fields, br.fields);
    const mineChanged = changed(mr);
    const theirsChanged = changed(tr);

    if (!mineChanged) return tr ?? null;
    if (!theirsChanged) return mr ?? null;
    if (mr && tr && sameFields(mr.fields, tr.fields)) return tr;

    if (mr && tr) {
      // Both kept the row and changed it: merge cell by cell.
      const fields: string[] = [];
      let fromMine = true;
      let fromTheirs = true;
      for (let c = 0; c < header.length; c++) {
        const bv = br?.fields[c] ?? null;
        const mv = mr.fields[c] ?? "";
        const tv = tr.fields[c] ?? "";
        let value: string;
        if (mv === tv || mv === bv) value = tv;
        else if (tv === bv) value = mv;
        else {
          const id = `${rowKey}\u0000${header[c]}`;
          conflicts.push({ id, kind: "cell", row: rowKey, column: header[c]!, base: bv, mine: mv, theirs: tv });
          const side = resolutions[id];
          if (!side) unresolved = true;
          value = side === "mine" ? mv : tv;
        }
        fields.push(value);
        fromMine &&= value === mv;
        fromTheirs &&= value === tv;
      }
      if (fromTheirs && tr.fields.length === fields.length) return tr;
      if (fromMine && mr.fields.length === fields.length) return mr;
      return { raw: formatRecord(fields, delimiter), fields };
    }

    // One side deleted the row, the other changed it.
    const id = `${rowKey}\u0000`;
    conflicts.push({
      id,
      kind: "row",
      row: rowKey,
      header: [...header],
      mine: mr ? [...mr.fields] : null,
      theirs: tr ? [...tr.fields] : null,
    });
    const side = resolutions[id];
    if (!side) unresolved = true;
    return (side === "mine" ? mr : tr) ?? null;
  };

  // Published order first; rows the published version doesn't have (added by
  // the draft, or deleted by the published version) go after the row that
  // precedes them in the draft.
  const order = t.rows.map((row) => row.fields[key]!);
  let previous: string | null = null;
  for (const row of m.rows) {
    const k = row.fields[key]!;
    if (!order.includes(k)) {
      const at = previous === null ? 0 : order.indexOf(previous) + 1;
      order.splice(at, 0, k);
    }
    previous = k;
  }

  const records = order.map(decide).filter((r): r is CsvRecord => r !== null);
  if (unresolved) return { kind: "conflicts", conflicts, keyColumn };

  const lines = [t.header.raw, ...records.map((r) => r.raw)];
  const text = lines.join(t.eol) + (t.trailingEol ? t.eol : "");
  return { kind: "merged", text, conflicts, keyColumn };
}
