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
  /** Whether each field was written in quotes, so a rebuilt row keeps them. */
  quoted: boolean[];
  /** Blank lines right before this record (with their line endings), kept as they were. */
  prefix: string;
}

export interface CsvTable {
  delimiter: string;
  /** "\r\n" or "\n", as used by the file ("\n" when it has a single line). */
  eol: string;
  /** Whether the file has any line ending to learn `eol` from. */
  eolKnown: boolean;
  /** Whether the file ends with a line ending. */
  trailingEol: boolean;
  header: CsvRecord;
  rows: CsvRecord[];
  /** Blank lines after the last record, each with its line ending. */
  trailer: string;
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
  // Delimiters inside quoted names ("Notes; remarks") don't count: they once
  // made ";" win in a "," file, so every row became one big key.
  const unquoted = firstLine.replace(/"(?:[^"]|"")*"?/g, "");
  const counts = [",", ";", "\t"].map((d) => [d, unquoted.split(d).length - 1] as const);
  counts.sort((a, b) => b[1] - a[1]);
  return counts[0]![1] > 0 ? counts[0]![0] : ",";
}

/** Parses CSV text (RFC 4180 quoting, fields may span lines). */
export function parseCsv(text: string, delimiter?: string): CsvTable {
  // The file's line ending is the one ending its first record; a CRLF inside
  // a quoted cell of an LF file doesn't count.
  let eol: string | null = null;
  const firstLine = text.slice(0, text.indexOf("\n") === -1 ? text.length : text.indexOf("\n"));
  const delim = delimiter ?? detectDelimiter(firstLine);

  const records: { raw: string; fields: string[]; quoted: boolean[] }[] = [];
  let fields: string[] = [];
  let quoted: boolean[] = [];
  let fieldQuoted = false;
  let field = "";
  let start = 0;
  let inQuotes = false;
  let i = 0;

  const endField = () => {
    fields.push(field);
    quoted.push(fieldQuoted);
    field = "";
    fieldQuoted = false;
  };
  const endRecord = (end: number) => {
    endField();
    records.push({ raw: text.slice(start, end), fields, quoted });
    fields = [];
    quoted = [];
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
      fieldQuoted = true;
      i++;
    } else if (ch === delim) {
      endField();
      i++;
    } else if (ch === "\n" || (ch === "\r" && text[i + 1] === "\n")) {
      eol ??= ch === "\r" ? "\r\n" : "\n";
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

  const lineEnd = eol ?? "\n";

  // Blank lines carry no data: they aren't rows, but they stay in the file,
  // attached to the record that follows them.
  const [first = { raw: "", fields: [], quoted: [] }, ...rest] = records;
  const header: CsvRecord = { ...first, prefix: "" };
  const rows: CsvRecord[] = [];
  let pending = "";
  for (const record of rest) {
    if (record.raw.trim() === "") pending += record.raw + lineEnd;
    else {
      rows.push({ ...record, prefix: pending });
      pending = "";
    }
  }
  // Blank lines at the very end (each with its line ending, as written).
  const trailer = pending;
  if (header.fields[0]?.startsWith(BOM)) header.fields[0] = header.fields[0].slice(1);
  return { delimiter: delim, eol: lineEnd, eolKnown: eol !== null, header, rows, trailer, trailingEol };
}

function formatField(value: string, delimiter: string, wasQuoted: boolean): string {
  // Only what CSV requires: an unquoted " x " stays unquoted, byte for byte.
  return wasQuoted || /["\r\n]/.test(value) || value.includes(delimiter)
    ? `"${value.replace(/"/g, '""')}"`
    : value;
}

function formatRecord(fields: readonly string[], quoted: readonly boolean[], delimiter: string): string {
  return fields.map((f, i) => formatField(f, delimiter, quoted[i] ?? false)).join(delimiter);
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
  if (new Set(header).size !== header.length) {
    return { kind: "unsupported", reason: "Two columns have the same name." };
  }
  // Cells beyond the last named column have no column to be merged by: a
  // rebuilt row would silently drop them.
  if ([b, m, t].some((table) => table.rows.some((row) => row.fields.length > header.length))) {
    return { kind: "unsupported", reason: "Some rows have more cells than there are columns." };
  }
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
      const quoted: boolean[] = [];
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
        // Keep the quoting of whichever side the value came from.
        quoted.push((value === tv ? tr.quoted[c] : mr.quoted[c]) ?? false);
        fromMine &&= value === mv;
        fromTheirs &&= value === tv;
      }
      if (fromTheirs && tr.fields.length === fields.length) return tr;
      if (fromMine && mr.fields.length === fields.length) return mr;
      return { raw: formatRecord(fields, quoted, delimiter), fields, quoted, prefix: tr.prefix };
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

  // Row order: if only one side reordered the rows it shares with the others,
  // that order wins; otherwise the published order does. Rows the leading
  // side doesn't have go right after the row that precedes them on their side.
  const keysOf = (table: CsvTable) => table.rows.map((row) => row.fields[key]!);
  const shared = (table: CsvTable) => keysOf(table).filter((k) => bRows.has(k) && mRows.has(k) && tRows.has(k));
  const sameOrder = (x: string[], y: string[]) => x.length === y.length && x.every((k, i) => k === y[i]);
  const [bShared, mShared, tShared] = [shared(b), shared(m), shared(t)];
  const mineReordered = !sameOrder(mShared, bShared);
  const theirsReordered = !sameOrder(tShared, bShared);
  if (mineReordered && theirsReordered && !sameOrder(mShared, tShared)) {
    return { kind: "unsupported", reason: "Both sides changed the order of the rows." };
  }
  const [lead, follow] = mineReordered && !theirsReordered ? [m, t] : [t, m];
  const order = mergeOrder(keysOf(lead), keysOf(follow));

  const records = order.map(decide).filter((r): r is CsvRecord => r !== null);
  if (unresolved) return { kind: "conflicts", conflicts, keyColumn };

  // A published file with a single line has no line ending to copy: use the other sides'.
  const eol = t.eolKnown ? t.eol : m.eolKnown ? m.eol : b.eol;
  // A byte order mark only mine added or removed (Excel needs one to read
  // accents) is mine's change to keep.
  const bom = (table: CsvTable) => table.header.raw.startsWith(BOM);
  let headerRaw = t.header.raw;
  if (bom(m) !== bom(b) && bom(t) === bom(b)) headerRaw = bom(m) ? BOM + headerRaw : headerRaw.slice(BOM.length);
  const lines = [headerRaw, ...records.map((r) => r.prefix + r.raw)];
  let text = lines.join(eol);
  if (t.trailer) {
    // The last blank line's ending is the file's final newline, if it has one.
    const trailer = t.trailingEol ? t.trailer : t.trailer.slice(0, -t.eol.length);
    text += eol + trailer;
  } else if (t.trailingEol) {
    text += eol;
  }
  return { kind: "merged", text, conflicts, keyColumn };
}

/**
 * `lead`'s keys in order, with keys only `follow` has inserted right after the
 * key that precedes them in `follow` (or first). Linear in the number of rows.
 */
function mergeOrder(lead: readonly string[], follow: readonly string[]): string[] {
  const inLead = new Set(lead);
  const after = new Map<string | null, string[]>();
  let previous: string | null = null;
  for (const k of follow) {
    if (!inLead.has(k)) {
      const list = after.get(previous) ?? [];
      list.push(k);
      after.set(previous, list);
    }
    previous = k;
  }
  const out: string[] = [];
  const emit = (anchor: string | null) => {
    // Iterative to stay safe on very long chains of new rows.
    const stack = [...(after.get(anchor) ?? [])].reverse();
    while (stack.length > 0) {
      const k = stack.pop()!;
      out.push(k);
      stack.push(...[...(after.get(k) ?? [])].reverse());
    }
  };
  emit(null);
  for (const k of lead) {
    out.push(k);
    emit(k);
  }
  return out;
}
