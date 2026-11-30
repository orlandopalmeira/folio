/**
 * Three-way merge for JSON files, by key instead of by line.
 *
 * CONTRACT (agreed before implementation; do not change these exported
 * types or the signature of `mergeJson` without updating every caller):
 *
 * - Objects are merged key by key: two people changing different keys (even
 *   on neighbouring lines) never clash.
 * - A real conflict is one location changed by both sides to different
 *   values (including: one side deleted it, the other changed it).
 * - The output starts from the published version's text ("theirs") and
 *   only touches the locations whose value must change. Everything else is
 *   byte-for-byte identical: indentation, key order, number spelling
 *   ("1.50" stays "1.50"), line endings, final newline.
 */
import { parseTree, type Node } from "jsonc-parser";
import type { Side } from "./csv.js";

export interface JsonConflict {
  /** Stable and unique within the file: `JSON.stringify(path)`. */
  id: string;
  kind: "value";
  /**
   * Where the clash is, as display segments from the root, e.g.
   * ["limits", "daily", "EUR"]. Array elements matched by identity use
   * "[id=EUR]"-style segments; elements matched by position use "[2]".
   */
  path: string[];
  /**
   * Each side's value at that location, as JSON text (compact,
   * JSON.stringify of the parsed value), or null when it doesn't exist
   * there (never existed / was deleted).
   */
  base: string | null;
  mine: string | null;
  theirs: string | null;
}

export type JsonMergeResult =
  | { kind: "merged"; text: string; conflicts: JsonConflict[] }
  | { kind: "conflicts"; conflicts: JsonConflict[] }
  /** Can't be merged by structure (invalid JSON, …): the caller falls back to a whole-file choice. */
  | { kind: "unsupported"; reason: string };

// ---------------------------------------------------------------------------
// How the merge works
//
// 1. Parse the three texts (strictly: no comments, no trailing commas, no
//    duplicate keys) into values AND syntax trees. The trees give us the exact
//    character range of every value, which is what makes byte-preserving
//    edits possible.
// 2. Walk the three values together (`mergeAt`). Instead of building a new
//    document, every decision that differs from "theirs" is recorded as a
//    small text edit against the *theirs* text: replace a value, delete a
//    member, insert a member. The walk also builds the merged value in
//    memory.
// 3. Apply the edits to the theirs text and check, as a safety net, that the
//    result parses to exactly the merged value we meant. If not, we refuse
//    (`unsupported`) rather than hand back a wrong file.
// ---------------------------------------------------------------------------

const BOM = "\uFEFF";

/** Marks "this location does not exist on this side". Distinct from JSON `null`. */
const ABSENT = Symbol("absent");
type Absent = typeof ABSENT;

/** Property names tried, in order, to recognise array elements across versions. */
const IDENTITY_KEYS = ["id", "key", "code", "uuid", "sku", "name"] as const;

interface Edit {
  start: number;
  end: number;
  text: string;
}

interface Doc {
  bom: string;
  /** Text without the byte order mark; node offsets refer to it. */
  text: string;
  value: unknown;
  root: Node;
}

interface Ctx {
  mine: string;
  theirs: string;
  mineLines: Lines;
  theirsLines: Lines;
  eol: string;
  /** One level of indentation as used by theirs, or null for single-line files. */
  unit: string | null;
  mineUnit: string | null;
  resolutions: Readonly<Record<string, Side>>;
  edits: Edit[];
  conflicts: JsonConflict[];
  unanswered: number;
}

type PlainObject = Record<string, unknown>;

function isObject(v: unknown): v is PlainObject {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function hasOwn(o: object, k: string): boolean {
  return Object.prototype.hasOwnProperty.call(o, k);
}

/** Own-property read: keys like "__proto__" or "constructor" must not hit the prototype. */
function get(o: PlainObject | undefined, k: string): unknown | Absent {
  return o !== undefined && hasOwn(o, k) ? o[k] : ABSENT;
}

/** Semantic equality of parsed JSON: key order and number spelling do not matter. */
export function jsonEqual(a: unknown, b: unknown): boolean {
  // Object.is: 0 and -0 are different spellings of different values, and a
  // change from one to the other must not be mistaken for "no change".
  if (typeof a === "number") return typeof b === "number" && Object.is(a, b);
  if (a === b) return true;
  if (Array.isArray(a)) {
    return Array.isArray(b) && a.length === b.length && a.every((x, i) => jsonEqual(x, b[i]));
  }
  if (isObject(a) && isObject(b)) {
    const ka = Object.keys(a);
    return (
      ka.length === Object.keys(b).length &&
      ka.every((k) => hasOwn(b, k) && jsonEqual(a[k], b[k]))
    );
  }
  return false;
}

/** Equality where an absent location is only equal to another absent one. */
function same(a: unknown | Absent, b: unknown | Absent): boolean {
  if (a === ABSENT || b === ABSENT) return a === b;
  return jsonEqual(a, b);
}

function compact(v: unknown | Absent): string | null {
  return v === ABSENT ? null : (JSON.stringify(v) ?? null);
}

// --- parsing ----------------------------------------------------------------

function parseDoc(raw: string, label: string): Doc | string {
  const bom = raw.startsWith(BOM) ? BOM : "";
  const text = raw.slice(bom.length);
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch (e) {
    return `${label} is not valid JSON (${e instanceof Error ? e.message : String(e)})`;
  }
  const errors: unknown[] = [];
  const root = parseTree(text, errors as never[], {
    disallowComments: true,
    allowTrailingComma: false,
    allowEmptyContent: false,
  });
  if (errors.length > 0 || root === undefined) {
    return `${label} uses JSON syntax that can't be merged safely (comments or trailing commas)`;
  }
  const unsafe = unsafeReason(root, text);
  if (unsafe !== null) return `${label} has ${unsafe}`;
  return { bom, text, value, root };
}

/** A number as sign-free digits and a power of ten, so that "1.50", "15e-1" and "1.5" agree. */
function canonicalNumber(literal: string): string {
  const m = /^-?(\d+)(?:\.(\d+))?(?:[eE]([+-]?\d+))?$/.exec(literal);
  if (!m) return literal;
  const frac = m[2] ?? "";
  let digits = (m[1] + frac).replace(/^0+/, "");
  let exp = Number(m[3] ?? 0) - frac.length;
  const trimmed = digits.replace(/0+$/, "");
  exp += digits.length - trimmed.length;
  digits = trimmed;
  return digits === "" ? "0" : `${digits}e${exp}`;
}

/**
 * Why a syntax tree can't be merged safely, or null if it can: an object with
 * a repeated key, or a number that doesn't survive being a JavaScript number.
 * Values are compared as JavaScript numbers, which silently merge distinct
 * literals such as 12345678901234567890 and 12345678901234567891: files with
 * such numbers (big ids, money with many decimals) are not merged by structure
 * rather than risk dropping one side's change.
 */
function unsafeReason(node: Node, text: string): string | null {
  if (node.type === "number") {
    const literal = text.slice(node.offset, node.offset + node.length);
    // Short plain integers are always exact; the full comparison is for the rest.
    if (literal.length <= 15 && /^-?\d+$/.test(literal)) return null;
    return canonicalNumber(literal) !== canonicalNumber(String(node.value)) ? "a number too precise to compare safely" : null;
  }
  const children = node.children;
  if (children === undefined) return null;
  const seen = node.type === "object" ? new Set<string>() : null;
  for (const child of children) {
    if (seen !== null) {
      const key = child.children?.[0]?.value as string;
      if (seen.has(key)) return "an object with a repeated key";
      seen.add(key);
    }
    const reason = unsafeReason(child, text);
    if (reason !== null) return reason;
  }
  return null;
}

// --- formatting helpers -----------------------------------------------------

/**
 * Finds the indentation of the line containing an offset. Line starts are
 * indexed once: scanning back for each edit is quadratic on big one-line files.
 */
class Lines {
  private readonly starts: number[] = [0];
  constructor(private readonly text: string) {
    for (let i = text.indexOf("\n"); i !== -1; i = text.indexOf("\n", i + 1)) this.starts.push(i + 1);
  }

  indent(offset: number): string {
    let lo = 0;
    let hi = this.starts.length - 1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (this.starts[mid]! <= offset) lo = mid;
      else hi = mid - 1;
    }
    const start = this.starts[lo]!;
    let end = start;
    while (end < offset && (this.text[end] === " " || this.text[end] === "\t")) end++;
    return this.text.slice(start, end);
  }
}

/** One indentation level, taken from the first indented line; null if the file has none. */
function detectUnit(text: string): string | null {
  const m = /\n([ \t]+)\S/.exec(text);
  return m ? m[1]! : null;
}

/**
 * Mine's exact text for a node, moved to where it will live in theirs:
 * continuation lines are shifted from the indentation they had in mine to
 * `targetIndent` and use theirs' line endings. Single-line values are
 * returned untouched.
 */
function rawFromMine(c: Ctx, node: Node, targetIndent: string): string {
  const raw = c.mine.slice(node.offset, node.offset + node.length);
  if (!/[\r\n]/.test(raw)) return raw;
  const sourceIndent = c.mineLines.indent(node.offset);
  const lines = raw.split(/\r\n|\n/);
  const out = lines.map((line, i) => {
    if (i === 0) return line;
    if (!line.startsWith(sourceIndent)) return line;
    let rest = line.slice(sourceIndent.length);
    if (c.unit !== null && c.mineUnit !== null && c.unit !== c.mineUnit) {
      const lead = /^[ \t]*/.exec(rest)![0];
      let converted = "";
      let remaining = lead;
      while (remaining.startsWith(c.mineUnit)) {
        converted += c.unit;
        remaining = remaining.slice(c.mineUnit.length);
      }
      rest = converted + remaining + rest.slice(lead.length);
    }
    return targetIndent + rest;
  });
  return out.join(c.eol);
}

function valueNode(member: Node): Node {
  return member.type === "property" ? member.children![1]! : member;
}

// --- merging ----------------------------------------------------------------

/** Records a conflict and returns the answer, if there is one. */
function recordConflict(
  c: Ctx,
  path: string[],
  b: unknown | Absent,
  m: unknown | Absent,
  t: unknown | Absent,
): Side | undefined {
  const id = JSON.stringify(path);
  c.conflicts.push({ id, kind: "value", path, base: compact(b), mine: compact(m), theirs: compact(t) });
  const answer = hasOwn(c.resolutions, id) ? c.resolutions[id] : undefined;
  if (answer === "mine" || answer === "theirs") return answer;
  c.unanswered++;
  return undefined;
}

function replaceValue(c: Ctx, tn: Node, mn: Node): void {
  const text = rawFromMine(c, mn, c.theirsLines.indent(tn.offset));
  c.edits.push({ start: tn.offset, end: tn.offset + tn.length, text });
}

/**
 * Merges one location that exists in both mine and theirs. `b` is the base
 * value there, or ABSENT if the location didn't exist in the base. Returns
 * the merged value.
 */
function mergeAt(
  c: Ctx,
  path: string[],
  b: unknown | Absent,
  m: unknown,
  t: unknown,
  mn: Node,
  tn: Node,
): unknown {
  if (jsonEqual(m, t)) return t;
  if (b !== ABSENT && jsonEqual(b, m)) return t;

  // Only mine changed it (or both did). Containers are still merged member
  // by member, so that only what mine changed is touched in theirs' text
  // instead of replacing the whole container with mine's formatting.
  if (isObject(m) && isObject(t)) {
    return mergeObjects(c, path, isObject(b) ? b : undefined, m, t, mn, tn);
  }
  if (Array.isArray(m) && Array.isArray(t) && Array.isArray(b)) {
    const idKey = findIdentityKey(b, m, t);
    // Reordering is a change we can't merge member by member: it is a unit.
    if (idKey !== undefined && !reordered(idKey, b, m) && !reordered(idKey, b, t)) {
      return mergeIdentityArrays(c, path, idKey, b, m, t, mn, tn);
    }
  }
  if (b !== ABSENT && jsonEqual(b, t)) {
    replaceValue(c, tn, mn);
    return m;
  }

  // Both sides changed it, differently.
  // Type change, scalars, or an array we can't match element by element:
  // the whole location is one unit.
  const side = recordConflict(c, path, b, m, t);
  if (side === "mine") replaceValue(c, tn, mn);
  return side === "mine" ? m : t;
}

/** A member of an object (property) or array (element) on one side. */
interface Item {
  /** Unique within its container. */
  key: string;
  /** Display path segment. */
  label: string;
  value: unknown;
  /** Node to merge/replace: the property's value, or the element itself. */
  node: Node;
  /** Node to copy/delete as a whole: the property (key and value), or the element. */
  member: Node;
}

/**
 * Merges the members of a container, matched by key, following the rules for
 * object keys. Records edits for deletions and insertions on theirs' container
 * node and returns the surviving members' merged values in output order.
 */
function mergeMembers(
  c: Ctx,
  path: string[],
  tn: Node,
  tItems: Item[],
  mItems: Item[],
  baseOf: (key: string) => unknown | Absent,
): { keys: string[]; values: Map<string, unknown> } {
  const tByKey = new Map(tItems.map((i) => [i.key, i]));
  const mByKey = new Map(mItems.map((i) => [i.key, i]));
  const order = [...tItems.map((i) => i.key), ...mItems.filter((i) => !tByKey.has(i.key)).map((i) => i.key)];

  const values = new Map<string, unknown>();
  const dropped = new Set<string>();
  const inserted = new Set<string>();

  for (const key of order) {
    const ti = tByKey.get(key);
    const mi = mByKey.get(key);
    const b = baseOf(key);
    const childPath = [...path, (ti ?? mi)!.label];
    if (ti && mi) {
      values.set(key, mergeAt(c, childPath, b, mi.value, ti.value, mi.node, ti.node));
    } else if (ti) {
      // Mine doesn't have it.
      if (b === ABSENT) values.set(key, ti.value); // added by theirs only
      else if (jsonEqual(b, ti.value)) dropped.add(key); // deleted by mine, untouched by theirs
      else if (recordConflict(c, childPath, b, ABSENT, ti.value) === "mine") dropped.add(key);
      else values.set(key, ti.value);
    } else if (mi) {
      // Theirs doesn't have it.
      if (b === ABSENT) {
        inserted.add(key); // added by mine only
        values.set(key, mi.value);
      } else if (jsonEqual(b, mi.value)) {
        // deleted by theirs, untouched by mine: stays deleted
      } else if (recordConflict(c, childPath, b, mi.value, ABSENT) === "mine") {
        inserted.add(key);
        values.set(key, mi.value);
      }
    }
  }

  // Theirs' surviving members keep their order. Mine-only members go right
  // after the member that precedes them in mine (or first), whichever of the
  // two kinds of member that is.
  const after = new Map<string | null, string[]>();
  let anchor: string | null = null;
  const survives = new Set(tItems.map((i) => i.key).filter((k) => !dropped.has(k)));
  for (const { key } of mItems) {
    if (inserted.has(key)) {
      const list = after.get(anchor) ?? [];
      list.push(key);
      after.set(anchor, list);
      anchor = key;
    } else if (survives.has(key)) anchor = key;
  }
  const finalOrder: string[] = [];
  const emit = (anchorKey: string | null) => {
    for (const key of after.get(anchorKey) ?? []) {
      finalOrder.push(key);
      emit(key);
    }
  };
  emit(null);
  for (const { key } of tItems) {
    if (dropped.has(key)) continue;
    finalOrder.push(key);
    emit(key);
  }

  const tIndex = new Map(tItems.map((item, i) => [item.key, i]));
  const entries = finalOrder.map((key) =>
    inserted.has(key) ? { mine: mByKey.get(key)!.member } : { theirs: tIndex.get(key)! },
  );
  containerEdits(c, tn, entries);
  return { keys: finalOrder, values };
}

type Entry = { theirs: number } | { mine: Node };

/**
 * Turns the desired member list of a container into edits on theirs' text.
 * `entries` is the final order: theirs' members that stay (by index) and
 * members copied from mine. Theirs' members not listed are deleted.
 * Separators between members are copied from theirs so the new layout
 * matches its neighbours.
 */
function containerEdits(c: Ctx, tn: Node, entries: Entry[]): void {
  const members = tn.children ?? [];
  const n = members.length;
  const kept = new Set<number>();
  for (const e of entries) if ("theirs" in e) kept.add(e.theirs);
  const untouched =
    entries.length === n && entries.every((e, i) => "theirs" in e && e.theirs === i);
  if (untouched) return;

  const end = (i: number) => members[i]!.offset + members[i]!.length;
  const closeIndent = c.theirsLines.indent(tn.offset);

  if (kept.size === 0) {
    // Everything goes: rewrite the inside of the brackets.
    const child = c.unit === null ? "" : closeIndent + c.unit;
    const items = entries.map((e) => rawFromMine(c, (e as { mine: Node }).mine, child));
    let inner = "";
    if (items.length > 0) {
      inner =
        c.unit === null
          ? items.join(",")
          : c.eol + child + items.join("," + c.eol + child) + c.eol + closeIndent;
    }
    c.edits.push({ start: tn.offset + 1, end: tn.offset + tn.length - 1, text: inner });
    return;
  }

  // Deletions: each run of removed members takes one separator with it.
  for (let i = 0; i < n; ) {
    if (kept.has(i)) {
      i++;
      continue;
    }
    let j = i;
    while (j < n && !kept.has(j)) j++;
    if (j < n) c.edits.push({ start: members[i]!.offset, end: members[j]!.offset, text: "" });
    else c.edits.push({ start: end(i - 1), end: end(n - 1), text: "" });
    i = j;
  }

  /** Separator (comma and whitespace) used next to member `k`. */
  const sepFor = (k: number): string => {
    if (k < n - 1) return c.theirs.slice(end(k), members[k + 1]!.offset);
    if (n >= 2) return c.theirs.slice(end(n - 2), members[n - 1]!.offset);
    return "," + c.theirs.slice(tn.offset + 1, members[0]!.offset);
  };

  // Insertions: runs of members copied from mine.
  let previous = -1;
  for (let i = 0; i < entries.length; ) {
    const e = entries[i]!;
    if ("theirs" in e) {
      previous = e.theirs;
      i++;
      continue;
    }
    let j = i;
    while (j < entries.length && "mine" in entries[j]!) j++;
    const run = entries.slice(i, j).map((x) => (x as { mine: Node }).mine);
    const next = j < entries.length ? (entries[j] as { theirs: number }).theirs : -1;
    if (previous >= 0) {
      const sep = sepFor(previous);
      const indent = c.theirsLines.indent(members[previous]!.offset);
      const text = run.map((m) => sep + rawFromMine(c, m, indent)).join("");
      c.edits.push({ start: end(previous), end: end(previous), text });
    } else {
      const sep = sepFor(next);
      const indent = c.theirsLines.indent(members[next]!.offset);
      const text = run.map((m) => rawFromMine(c, m, indent) + sep).join("");
      c.edits.push({ start: members[next]!.offset, end: members[next]!.offset, text });
    }
    i = j;
  }
}

function mergeObjects(
  c: Ctx,
  path: string[],
  b: PlainObject | undefined,
  m: PlainObject,
  t: PlainObject,
  mn: Node,
  tn: Node,
): unknown {
  const items = (obj: PlainObject, node: Node): Item[] =>
    (node.children ?? []).map((prop) => {
      const key = prop.children![0]!.value as string;
      return { key, label: key, value: obj[key], node: valueNode(prop), member: prop };
    });
  const { keys, values } = mergeMembers(c, path, tn, items(t, tn), items(m, mn), (k) => get(b, k));
  const out: PlainObject = Object.create(null) as PlainObject;
  for (const k of keys) out[k] = values.get(k);
  return out;
}

// --- arrays of objects with an identity -------------------------------------

function identityOf(el: unknown, key: string): string | undefined {
  if (!isObject(el) || !hasOwn(el, key)) return undefined;
  const v = el[key];
  if (typeof v === "string" && v !== "") return `s:${v}`;
  if (typeof v === "number") return `n:${v}`;
  return undefined;
}

/**
 * The property that identifies elements across the three versions: the first
 * candidate present in every element, with distinct non-empty string/number
 * values within each version. Without one, an array is a single unit.
 */
export function findIdentityKey(
  base: unknown[],
  mine: unknown[],
  theirs: unknown[],
): string | undefined {
  if (base.length + mine.length + theirs.length === 0) return undefined;
  return IDENTITY_KEYS.find((key) => {
    // Numbers and strings never mix: `[id=1]` must name one element only.
    const kinds = new Set<string>();
    return [base, mine, theirs].every((list) => {
      const ids = list.map((el) => identityOf(el, key));
      for (const id of ids) if (id !== undefined) kinds.add(id.slice(0, 1));
      return ids.every((id) => id !== undefined) && new Set(ids).size === ids.length && kinds.size === 1;
    });
  });
}

/** Whether the elements `other` shares with `base` appear in a different order than in `base`. */
function reordered(idKey: string, base: unknown[], other: unknown[]): boolean {
  const inOther = new Set(other.map((el) => identityOf(el, idKey)));
  const inBase = new Set(base.map((el) => identityOf(el, idKey)));
  const a = base.map((el) => identityOf(el, idKey)).filter((id) => inOther.has(id));
  const z = other.map((el) => identityOf(el, idKey)).filter((id) => inBase.has(id));
  return a.some((id, i) => id !== z[i]);
}

function mergeIdentityArrays(
  c: Ctx,
  path: string[],
  idKey: string,
  b: unknown[],
  m: unknown[],
  t: unknown[],
  mn: Node,
  tn: Node,
): unknown {
  const items = (list: unknown[], node: Node): Item[] =>
    (node.children ?? []).map((el, i) => {
      const id = identityOf(list[i], idKey)!;
      return {
        key: id,
        label: `[${idKey}=${String((list[i] as PlainObject)[idKey])}]`,
        value: list[i],
        node: el,
        member: el,
      };
    });
  const baseById = new Map(b.map((el) => [identityOf(el, idKey)!, el]));
  const { keys, values } = mergeMembers(c, path, tn, items(t, tn), items(m, mn), (k) =>
    baseById.has(k) ? baseById.get(k) : ABSENT,
  );
  return keys.map((k) => values.get(k));
}

// --- entry point ------------------------------------------------------------

function applyEdits(text: string, edits: Edit[]): string {
  // Shorter edits first on a tie so that "delete [x, y)" and "insert at x" compose.
  const sorted = [...edits].sort((a, z) => a.start - z.start || a.end - a.start - (z.end - z.start));
  for (let i = 1; i < sorted.length; i++) {
    if (sorted[i]!.start < sorted[i - 1]!.end) throw new Error("overlapping edits");
  }
  const parts: string[] = [];
  let at = 0;
  for (const e of sorted) {
    parts.push(text.slice(at, e.start), e.text);
    at = e.end;
  }
  parts.push(text.slice(at));
  return parts.join("");
}

/**
 * Merges `mine` (the draft) and `theirs` (the published version), both
 * derived from `base`. `resolutions` answers conflicts by id; once every
 * conflict has an answer the result is "merged".
 *
 * The merged text is `theirs` with only the necessary locations edited, and
 * it is verified to parse to exactly the intended value before it is returned.
 */
export function mergeJson(
  base: string,
  mine: string,
  theirs: string,
  options: { resolutions?: Readonly<Record<string, Side>> } = {},
): JsonMergeResult {
  let docs: (Doc | string)[];
  try {
    docs = [parseDoc(base, "The original"), parseDoc(mine, "Your version"), parseDoc(theirs, "The published version")];
  } catch (e) {
    // e.g. nesting so deep that parsing overflows the stack
    return { kind: "unsupported", reason: `The files could not be read (${e instanceof Error ? e.message : String(e)})` };
  }
  for (const d of docs) if (typeof d === "string") return { kind: "unsupported", reason: d };
  const [b, m, t] = docs as [Doc, Doc, Doc];

  const c: Ctx = {
    mine: m.text,
    theirs: t.text,
    mineLines: new Lines(m.text),
    theirsLines: new Lines(t.text),
    eol: t.text.includes("\r\n") ? "\r\n" : "\n",
    unit: detectUnit(t.text),
    mineUnit: detectUnit(m.text),
    resolutions: options.resolutions ?? {},
    edits: [],
    conflicts: [],
    unanswered: 0,
  };

  try {
    const merged = mergeAt(c, [], b.value, m.value, t.value, m.root, t.root);
    if (c.unanswered > 0) return { kind: "conflicts", conflicts: c.conflicts };

    let text: string;
    if (jsonEqual(merged, t.value)) text = theirs;
    // Nothing was published since: the draft's file is the result, as it is.
    else if (theirs === base && jsonEqual(merged, m.value)) text = mine;
    else text = t.bom + applyEdits(t.text, c.edits);

    const check = text.startsWith(BOM) ? text.slice(BOM.length) : text;
    if (!jsonEqual(JSON.parse(check), merged)) {
      return { kind: "unsupported", reason: "The merged file did not match the intended result, so it was not used" };
    }
    return { kind: "merged", text, conflicts: c.conflicts };
  } catch (e) {
    return {
      kind: "unsupported",
      reason: `The files could not be merged safely (${e instanceof Error ? e.message : String(e)})`,
    };
  }
}
