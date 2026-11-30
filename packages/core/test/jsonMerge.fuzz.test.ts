/**
 * Differential, seeded fuzzing of `mergeJson`.
 *
 * Random documents are edited twice (mine, theirs), each version is printed
 * with its own random formatting, and the result of the merge is compared
 * with a deliberately simple reference merge on parsed values. Every seed is
 * deterministic: a failure message names the seed so it can be replayed with
 * `FUZZ_START=<seed> FUZZ_CASES=1`.
 */
import { parseTree, type Node } from "jsonc-parser";
import { describe, expect, it } from "vitest";
import { mergeJson } from "../src/index.js";
import type { JsonConflict } from "../src/index.js";

type Side = "mine" | "theirs";
type J = null | boolean | number | string | J[] | { [k: string]: J };

// --- random numbers ----------------------------------------------------------

function rng(seed: number) {
  let s = seed >>> 0;
  const next = () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = s;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const int = (n: number) => Math.floor(next() * n);
  const pick = <T>(xs: readonly T[]): T => xs[int(xs.length)]!;
  const chance = (p: number) => next() < p;
  return { next, int, pick, chance };
}
type Rng = ReturnType<typeof rng>;

// --- generation --------------------------------------------------------------

const KEYS = ["a", "b", "c", "d", "e", "__proto__", "constructor", "hasOwnProperty", "", "A", 'q"t', "x{", "y,", "é", "id", "name", "items", "list"];
const STRINGS = ["", "x", "EUR", "USD", "a,b", "{", "}", "[", 'say "hi"', "line\nbreak", "tab\t", "é€", " ", "\\", "0", "1"];
const ID_KEYS = ["id", "key", "code", "name"];

function genScalar(r: Rng): J {
  switch (r.int(6)) {
    case 0:
      return null;
    case 1:
      return r.chance(0.5);
    case 2:
      return r.pick([0, 1, -1, 1.5, 1000, 0.1, 100, 12345, 1e21, 2.5e-7]);
    case 3:
      return r.int(5);
    default:
      return r.pick(STRINGS);
  }
}

function genValue(r: Rng, depth: number): J {
  const roll = r.int(10);
  if (depth <= 0 || roll < 4) return genScalar(r);
  if (roll < 7) return genObject(r, depth);
  if (roll < 8) return Array.from({ length: r.int(4) }, () => genScalar(r));
  if (roll < 9) return Array.from({ length: r.int(3) }, () => genValue(r, depth - 1));
  return genIdArray(r, depth);
}

function genObject(r: Rng, depth: number): { [k: string]: J } {
  const o: { [k: string]: J } = {};
  const n = r.int(5);
  for (let i = 0; i < n; i++) defineKey(o, r.pick(KEYS), genValue(r, depth - 1));
  return o;
}

/** Plain assignment of "__proto__" would set the prototype, so define it. */
function defineKey(o: { [k: string]: J }, k: string, v: J): void {
  Object.defineProperty(o, k, { value: v, enumerable: true, writable: true, configurable: true });
}

function genIdArray(r: Rng, depth: number): J[] {
  const idKey = r.pick(ID_KEYS);
  const numeric = r.chance(0.3);
  const n = r.int(5);
  const ids = new Set<string | number>();
  const out: J[] = [];
  for (let i = 0; i < n; i++) {
    const id: string | number = numeric ? r.int(8) : r.pick(["EUR", "USD", "GBP", "1", "2", "x"]);
    if (ids.has(id)) continue;
    ids.add(id);
    const el: { [k: string]: J } = {};
    defineKey(el, idKey, id);
    const extra = r.int(3);
    for (let j = 0; j < extra; j++) {
      const k = r.pick(["fee", "rate", "tags", "note", "nested"]);
      defineKey(el, k, genValue(r, depth - 1));
    }
    out.push(el);
  }
  return out;
}

// --- edits ---------------------------------------------------------------------

function clone<T extends J>(v: T): T {
  return JSON.parse(JSON.stringify(v)) as T;
}

type Container = { [k: string]: J } | J[];

function containers(root: J, acc: Container[] = []): Container[] {
  if (typeof root === "object" && root !== null) {
    acc.push(root);
    for (const v of Array.isArray(root) ? root : Object.values(root)) containers(v, acc);
  }
  return acc;
}

function mutate(r: Rng, root: J): J {
  const cs = containers(root);
  const target = r.pick(cs);
  const fresh = () => genValue(r, 2);
  if (Array.isArray(target)) {
    const idKey = ID_KEYS.find((k) => target.length > 0 && target.every((e) => typeof e === "object" && e !== null && !Array.isArray(e) && k in e));
    switch (r.int(5)) {
      case 0: {
        if (target.length > 0) target.splice(r.int(target.length), 1);
        return root;
      }
      case 1: {
        if (idKey !== undefined) {
          const el: { [k: string]: J } = {};
          defineKey(el, idKey, r.pick(["EUR", "USD", "GBP", "1", "2", "x", "NEW", r.int(9)]));
          if (r.chance(0.6)) defineKey(el, "fee", fresh());
          target.splice(r.int(target.length + 1), 0, el);
        } else target.splice(r.int(target.length + 1), 0, fresh());
        return root;
      }
      case 2: {
        if (target.length > 0) {
          const i = r.int(target.length);
          const el = target[i]!;
          if (typeof el === "object" && el !== null && !Array.isArray(el) && r.chance(0.7)) {
            const k = r.pick(Object.keys(el).filter((x) => x !== idKey).concat(["fee"]));
            if (r.chance(0.2)) delete el[k];
            else defineKey(el, k, fresh());
          } else target[i] = fresh();
        }
        return root;
      }
      case 3: {
        if (target.length > 1) {
          const a = r.int(target.length);
          const b = r.int(target.length);
          [target[a], target[b]] = [target[b]!, target[a]!];
        }
        return root;
      }
      default:
        return root;
    }
  }
  const keys = Object.keys(target);
  switch (r.int(4)) {
    case 0:
      defineKey(target, r.pick(KEYS), fresh());
      return root;
    case 1:
      if (keys.length > 0) delete target[r.pick(keys)!];
      return root;
    case 2:
      if (keys.length > 0) {
        const k = r.pick(keys);
        const cur = target[k]!;
        // Prefer a small change in place, sometimes a type change.
        if (typeof cur === "number" && r.chance(0.7)) defineKey(target, k, cur + 1);
        else defineKey(target, k, fresh());
      }
      return root;
    default:
      if (keys.length > 0 && r.chance(0.5)) {
        const k = r.pick(keys);
        const cur = target[k];
        if (cur !== undefined && typeof cur !== "object") defineKey(target, k, genScalar(r));
      }
      return root;
  }
}

// --- printing ------------------------------------------------------------------

interface Style {
  unit: string | null; // null: minified
  eol: string;
  bom: boolean;
  finalEol: boolean;
  colonSpace: boolean;
  inlineScalarArrays: boolean;
  escapeUnicode: boolean;
  exponentNumbers: boolean;
}

function genStyle(r: Rng): Style {
  return {
    unit: r.pick(["  ", "    ", "\t", null, "  ", "  ", " "]),
    eol: r.chance(0.2) ? "\r\n" : "\n",
    bom: r.chance(0.1),
    finalEol: r.chance(0.7),
    colonSpace: r.chance(0.85),
    inlineScalarArrays: r.chance(0.3),
    escapeUnicode: r.chance(0.15),
    exponentNumbers: r.chance(0.1),
  };
}

function printString(s: string, st: Style): string {
  let out = JSON.stringify(s);
  if (st.escapeUnicode) {
    out = out.replace(/[^\x20-\x7e]/g, (ch) => `\\u${ch.charCodeAt(0).toString(16).padStart(4, "0")}`);
    // Sometimes spell a plain letter with an escape.
    out = out.replace(/"A/, '"\\u0041');
  }
  return out;
}

function printNumber(n: number, st: Style): string {
  if (st.exponentNumbers && Number.isInteger(n) && n !== 0 && n % 1000 === 0 && Math.abs(n) < 1e15) return `${n / 1000}e3`;
  return JSON.stringify(n);
}

function print(v: J, st: Style, level = 0): string {
  if (v === null || typeof v === "boolean") return String(v);
  if (typeof v === "number") return printNumber(v, st);
  if (typeof v === "string") return printString(v, st);
  const isArr = Array.isArray(v);
  const entries: string[] = isArr
    ? v.map((x) => print(x, st, level + 1))
    : Object.entries(v).map(([k, x]) => `${printString(k, st)}:${st.colonSpace && st.unit !== null ? " " : ""}${print(x, st, level + 1)}`);
  const [open, close] = isArr ? ["[", "]"] : ["{", "}"];
  if (entries.length === 0) return open + close;
  const inline = st.unit === null || (isArr && st.inlineScalarArrays && v.every((x) => typeof x !== "object" || x === null));
  if (inline) return open + entries.join(st.unit === null ? "," : ", ") + close;
  const pad = st.unit!.repeat(level + 1);
  return open + st.eol + entries.map((e) => pad + e).join("," + st.eol) + st.eol + st.unit!.repeat(level) + close;
}

function render(v: J, st: Style): string {
  return (st.bom ? "﻿" : "") + print(v, st) + (st.finalEol ? st.eol : "");
}

// --- reference merge -----------------------------------------------------------

const ABSENT = Symbol("absent");
type V = J | typeof ABSENT;

function eq(a: V, b: V): boolean {
  if (a === ABSENT || b === ABSENT) return a === b;
  if (Object.is(a, b) || (typeof a === "number" && a === b)) return true;
  if (Array.isArray(a)) return Array.isArray(b) && a.length === b.length && a.every((x, i) => eq(x, b[i]!));
  if (typeof a === "object" && a !== null && typeof b === "object" && b !== null && !Array.isArray(b)) {
    const ka = Object.keys(a);
    const kb = Object.keys(b);
    return ka.length === kb.length && ka.every((k) => Object.prototype.hasOwnProperty.call(b, k) && eq(a[k]!, b[k]!));
  }
  return false;
}

const isObj = (v: V): v is { [k: string]: J } => typeof v === "object" && v !== null && !Array.isArray(v);
const own = (o: V, k: string): V => (isObj(o) && Object.prototype.hasOwnProperty.call(o, k) ? o[k]! : ABSENT);

function idKeyOf(b: J[], m: J[], t: J[]): string | undefined {
  if (b.length + m.length + t.length === 0) return undefined;
  return ["id", "key", "code", "uuid", "sku", "name"].find((k) => {
    const kinds = new Set<string>();
    return [b, m, t].every((list) => {
      const ids = list.map((e) => (isObj(e) && Object.prototype.hasOwnProperty.call(e, k) ? e[k] : undefined));
      if (!ids.every((id) => (typeof id === "string" && id !== "") || typeof id === "number")) return false;
      for (const id of ids) kinds.add(typeof id);
      return new Set(ids.map((id) => `${typeof id}:${String(id)}`)).size === ids.length && kinds.size === 1;
    });
  });
}

interface Ref {
  conflicts: Set<string>;
}

function refMerge(ref: Ref, answer: (id: string) => Side, path: string[], b: V, m: V, t: V): V {
  if (m === ABSENT || t === ABSENT) throw new Error("unreachable");
  if (eq(m, t)) return t;
  if (b !== ABSENT && eq(b, t)) return m;
  if (b !== ABSENT && eq(b, m)) return t;
  const conflict = (): V => {
    const id = JSON.stringify(path);
    ref.conflicts.add(id);
    return answer(id) === "mine" ? m : t;
  };
  if (isObj(m) && isObj(t)) {
    const out: { [k: string]: J } = {};
    const keys = [...Object.keys(t), ...Object.keys(m).filter((k) => !Object.prototype.hasOwnProperty.call(t, k))];
    const bo = isObj(b) ? b : ABSENT;
    for (const k of keys) {
      const r = refMember(ref, answer, [...path, k], own(bo, k), own(m, k), own(t, k));
      if (r !== ABSENT) defineKey(out, k, r);
    }
    return out;
  }
  if (Array.isArray(m) && Array.isArray(t) && Array.isArray(b)) {
    const idKey = idKeyOf(b, m, t);
    if (idKey !== undefined && !reordered(idKey, b, m) && !reordered(idKey, b, t)) {
      const idOf = (e: J) => `${typeof (e as { [k: string]: J })[idKey]}:${String((e as { [k: string]: J })[idKey])}`;
      const label = (e: J) => `[${idKey}=${String((e as { [k: string]: J })[idKey])}]`;
      const bm = new Map(b.map((e) => [idOf(e), e]));
      const mm = new Map(m.map((e) => [idOf(e), e]));
      const tm = new Map(t.map((e) => [idOf(e), e]));
      const out: J[] = [];
      const ids = [...t.map(idOf), ...m.map(idOf).filter((i) => !tm.has(i))];
      const results = new Map<string, J>();
      for (const id of ids) {
        const el = tm.get(id) ?? mm.get(id)!;
        const r = refMember(ref, answer, [...path, label(el)], bm.has(id) ? bm.get(id)! : ABSENT, mm.has(id) ? mm.get(id)! : ABSENT, tm.has(id) ? tm.get(id)! : ABSENT);
        if (r !== ABSENT) results.set(id, r);
      }
      for (const e of t) if (results.has(idOf(e))) out.push(results.get(idOf(e))!);
      // Mine-only insertions: position is not asserted, so they go last.
      for (const e of m) if (!tm.has(idOf(e)) && results.has(idOf(e))) out.push(results.get(idOf(e))!);
      return out;
    }
  }
  return conflict();
}

/** Did the elements both versions share change relative order? */
function reordered(idKey: string, base: J[], other: J[]): boolean {
  const idOf = (e: J) => `${typeof (e as { [k: string]: J })[idKey]}:${String((e as { [k: string]: J })[idKey])}`;
  const inOther = new Set(other.map(idOf));
  const inBase = new Set(base.map(idOf));
  const a = base.map(idOf).filter((i) => inOther.has(i));
  const z = other.map(idOf).filter((i) => inBase.has(i));
  return a.some((x, i) => x !== z[i]);
}

function refMember(ref: Ref, answer: (id: string) => Side, path: string[], b: V, m: V, t: V): V {
  if (m !== ABSENT && t !== ABSENT) return refMerge(ref, answer, path, b, m, t);
  const conflictKeep = (): boolean => {
    const id = JSON.stringify(path);
    ref.conflicts.add(id);
    return answer(id) === "mine";
  };
  if (t !== ABSENT) {
    if (b === ABSENT) return t;
    if (eq(b, t)) return ABSENT;
    return conflictKeep() ? ABSENT : t;
  }
  if (m !== ABSENT) {
    if (b === ABSENT) return m;
    if (eq(b, m)) return ABSENT;
    return conflictKeep() ? m : ABSENT;
  }
  return ABSENT;
}

/** Order-insensitive comparison for arrays whose mine-only elements have no asserted position. */
function looseEq(a: J, b: J): boolean {
  if (Array.isArray(a) && Array.isArray(b)) {
    if (a.length !== b.length) return false;
    const rest = [...b];
    for (const x of a) {
      const i = rest.findIndex((y) => looseEq(x, y));
      if (i < 0) return false;
      rest.splice(i, 1);
    }
    return true;
  }
  if (isObj(a) && isObj(b)) {
    const ka = Object.keys(a);
    return ka.length === Object.keys(b).length && ka.every((k) => Object.prototype.hasOwnProperty.call(b, k) && looseEq(a[k]!, b[k]!));
  }
  return eq(a, b);
}

// --- raw text of a location ------------------------------------------------------

function rawAt(text: string, path: string[]): string | undefined {
  const root = parseTree(text.replace(/^﻿/, ""), [], { disallowComments: true });
  if (!root) return undefined;
  let node: Node | undefined = root;
  for (const key of path) {
    if (node?.type !== "object") return undefined;
    node = node.children?.find((p) => p.children?.[0]?.value === key)?.children?.[1];
  }
  const src = text.replace(/^﻿/, "");
  return node ? src.slice(node.offset, node.offset + node.length) : undefined;
}

function objectPaths(v: J, prefix: string[] = [], acc: string[][] = []): string[][] {
  if (isObj(v)) {
    for (const k of Object.keys(v)) {
      acc.push([...prefix, k]);
      objectPaths(v[k]!, [...prefix, k], acc);
    }
  }
  return acc;
}

function valueAt(v: J, path: string[]): V {
  let cur: V = v;
  for (const k of path) cur = own(cur, k);
  return cur;
}

// --- the test ----------------------------------------------------------------------

function answerFor(seed: number, mode: "mixed" | Side): (id: string) => Side {
  if (mode !== "mixed") return () => mode;
  return (id) => {
    let h = seed;
    for (let i = 0; i < id.length; i++) h = Math.imul(h ^ id.charCodeAt(i), 16777619) >>> 0;
    return h % 2 === 0 ? "mine" : "theirs";
  };
}

const stats = { merged: 0, conflicts: 0, unsupported: 0 };

function runCase(seed: number): void {
  const r = rng(seed);
  const baseDoc: J = r.chance(0.1) ? genIdArray(r, 2) : genObject(r, 3);
  const heavy = r.chance(0.3);
  const edit = (): J => {
    let d: J = clone(baseDoc);
    const n = r.chance(0.15) ? 0 : 1 + r.int(heavy ? 10 : 4);
    for (let i = 0; i < n; i++) d = mutate(r, d);
    return d;
  };
  const mineDoc = edit();
  const theirsDoc = r.chance(0.1) ? clone(mineDoc) : edit();
  const base = render(baseDoc, genStyle(r));
  const mine = render(mineDoc, genStyle(r));
  const theirs = render(theirsDoc, genStyle(r));
  const where = `seed ${seed}\nBASE ${JSON.stringify(base)}\nMINE ${JSON.stringify(mine)}\nTHEIRS ${JSON.stringify(theirs)}`;

  const fail = (msg: string, extra?: unknown): never => {
    throw new Error(`${msg}\n${where}\n${extra === undefined ? "" : JSON.stringify(extra)}`);
  };

  const pBase = JSON.parse(base.replace(/^﻿/, "")) as J;
  const pMine = JSON.parse(mine.replace(/^﻿/, "")) as J;
  const pTheirs = JSON.parse(theirs.replace(/^﻿/, "")) as J;

  const first = mergeJson(base, mine, theirs);
  stats[first.kind]++;
  if (first.kind === "unsupported") return; // always acceptable

  const ref: Ref = { conflicts: new Set() };
  refMerge(ref, () => "mine", [], pBase, pMine, pTheirs);

  const conflicts: JsonConflict[] = first.conflicts;
  const ids = conflicts.map((c) => c.id);
  if (new Set(ids).size !== ids.length) fail("duplicate conflict ids", ids);
  for (const c of conflicts) if (c.id !== JSON.stringify(c.path)) fail("id is not the path", c);
  if (JSON.stringify([...ids].sort()) !== JSON.stringify([...ref.conflicts].sort())) fail("conflict set differs from reference", { got: ids, want: [...ref.conflicts] });
  if ((first.kind === "conflicts") !== (ids.length > 0)) fail("kind/conflicts mismatch", first.kind);

  for (const mode of ["mine", "theirs", "mixed"] as const) {
    const answer = answerFor(seed, mode);
    const resolutions = Object.fromEntries(ids.map((id) => [id, answer(id)]));
    const result = mergeJson(base, mine, theirs, { resolutions });
    if (result.kind === "unsupported") continue;
    if (result.kind !== "merged") fail(`answering every conflict (${mode}) did not merge`, result);
    if (result.kind !== "merged") return;
    let parsed: J;
    try {
      parsed = JSON.parse(result.text.replace(/^﻿/, "")) as J;
    } catch {
      return fail("merged text is not valid JSON", result.text);
    }
    const expected = refMerge({ conflicts: new Set() }, answer, [], pBase, pMine, pTheirs) as J;
    if (!looseEq(parsed, expected)) fail(`merged value differs from the reference (${mode})`, { got: result.text, want: expected });

    if (!eq(pTheirs, pBase) || !eq(pMine, pBase)) {
      // (c) only theirs changed: byte-exact theirs.
      if (eq(pMine, pBase) && result.text !== theirs) fail("only theirs changed but the text is not theirs", result.text);
      // (c) only mine changed: semantically mine.
      if (eq(pTheirs, pBase) && !eq(parsed, pMine)) fail("only mine changed but result is not mine", result.text);
    } else if (result.text !== theirs) fail("nothing changed but text differs from theirs", result.text);

    // (d) untouched-by-mine locations keep theirs' exact text.
    if (!eq(pTheirs, pBase)) {
      for (const path of objectPaths(parsed)) {
        const b = valueAt(pBase, path);
        const m = valueAt(pMine, path);
        const t = valueAt(pTheirs, path);
        const f = valueAt(parsed, path);
        if (m === ABSENT || t === ABSENT || b === ABSENT || !eq(m, b) || !eq(f, t)) continue;
        // Paths through ancestors that mine replaced wholesale are not "untouched".
        let viaAncestors = true;
        for (let i = 1; i < path.length; i++) {
          const anc = path.slice(0, i);
          if (valueAt(pMine, anc) === ABSENT || valueAt(pTheirs, anc) === ABSENT) viaAncestors = false;
        }
        if (!viaAncestors) continue;
        const want = rawAt(theirs, path);
        const got = rawAt(result.text, path);
        if (want !== got) fail(`untouched location ${JSON.stringify(path)} was rewritten`, { want, got });
      }
    }
  }

  // (f) idempotence.
  const same = mergeJson(base, mine, mine);
  if (same.kind === "merged" && !eq(JSON.parse(same.text.replace(/^﻿/, "")) as J, pMine)) fail("(base, mine, mine) is not mine", same);
  if (same.kind === "conflicts") fail("(base, mine, mine) conflicts", same);
  const tt = mergeJson(base, theirs, theirs);
  if (tt.kind === "merged" && tt.text !== theirs) fail("(base, theirs, theirs) is not theirs", tt);
  const bt = mergeJson(base, base, theirs);
  if (bt.kind === "merged" && bt.text !== theirs) fail("(base, base, theirs) is not theirs", bt);
  if (bt.kind === "conflicts") fail("(base, base, theirs) conflicts", bt);
  const mb = mergeJson(base, mine, base);
  if (mb.kind === "merged" && !eq(JSON.parse(mb.text.replace(/^﻿/, "")) as J, pMine)) fail("(base, mine, base) is not mine", mb);
  if (mb.kind === "conflicts") fail("(base, mine, base) conflicts", mb);
}

const START = Number(process.env.FUZZ_START ?? 1);
const CASES = Number(process.env.FUZZ_CASES ?? 3000);

describe("mergeJson fuzzing", () => {
  it(`agrees with a reference merge on ${CASES} random documents`, () => {
    for (let seed = START; seed < START + CASES; seed++) runCase(seed);
    if (process.env.FUZZ_STATS) process.stderr.write(JSON.stringify(stats) + "\n");
  }, 60_000); // Slow CI machines (Windows) need headroom.

  it("never throws on damaged input", () => {
    for (let seed = START; seed < START + 400; seed++) {
      const r = rng(seed);
      const doc = genObject(r, 3);
      const good = render(doc, genStyle(r));
      const damaged = [
        good.slice(0, r.int(good.length + 1)),
        good.replace(/[{}\[\]",:]/, ""),
        good.replace(/\{/, "{/*c*/"),
        good.replace(/(\S)(\s*[}\]])$/, "$1,$2"),
        good.replace(/"/, "'"),
      ];
      for (const bad of damaged) {
        for (const args of [[bad, good, good], [good, bad, good], [good, good, bad]] as const) {
          const res = mergeJson(...args);
          if (res.kind === "merged") JSON.parse(res.text.replace(/^\uFEFF/, ""));
        }
      }
    }
  });

  it("is not always giving up", () => {
    let merged = 0;
    let conflicts = 0;
    let unsupported = 0;
    for (let seed = START; seed < START + 300; seed++) {
      const r = rng(seed);
      const doc = genObject(r, 3);
      const mine = clone(doc);
      const theirs = clone(doc);
      mutate(r, mine);
      mutate(r, theirs);
      const st = genStyle(r);
      const res = mergeJson(render(doc, st), render(mine, genStyle(r)), render(theirs, genStyle(r)));
      if (res.kind === "merged") merged++;
      else if (res.kind === "conflicts") conflicts++;
      else unsupported++;
    }
    expect(merged).toBeGreaterThan(unsupported * 3);
    expect(merged + conflicts + unsupported).toBe(300);
  });
});
