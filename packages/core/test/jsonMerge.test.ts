import { describe, expect, it } from "vitest";
import { mergeJson } from "../src/index.js";
import type { JsonConflict, JsonMergeResult } from "../src/index.js";

function merged(base: string, mine: string, theirs: string, resolutions = {}): string {
  const result = mergeJson(base, mine, theirs, { resolutions });
  if (result.kind !== "merged") throw new Error(`expected merged, got ${JSON.stringify(result)}`);
  return result.text;
}

function conflictsOf(result: JsonMergeResult): JsonConflict[] {
  if (result.kind !== "conflicts") throw new Error(`expected conflicts, got ${JSON.stringify(result)}`);
  return result.conflicts;
}

const j = (v: unknown, indent: string | number = 2) => JSON.stringify(v, null, indent) + "\n";

const LIMITS_BASE = `{
  "limits": {
    "daily": {
      "EUR": 1000,
      "USD": 2000
    },
    "monthly": 50000
  }
}
`;

describe("objects", () => {
  it("merges neighbouring keys changed on each side, touching only one value", () => {
    const mine = LIMITS_BASE.replace("1000", "1500");
    const theirs = LIMITS_BASE.replace("2000", "2500");
    const text = merged(LIMITS_BASE, mine, theirs);
    expect(text).toBe(LIMITS_BASE.replace("1000", "1500").replace("2000", "2500"));
    expect(text).toBe(theirs.replace("1000", "1500"));
  });

  it("reports one conflict when the same key is changed differently, and honours both answers", () => {
    const mine = LIMITS_BASE.replace("1000", "1500");
    const theirs = LIMITS_BASE.replace("1000", "1200");
    const result = mergeJson(LIMITS_BASE, mine, theirs);
    const [conflict, ...rest] = conflictsOf(result);
    expect(rest).toEqual([]);
    expect(conflict).toEqual({
      id: '["limits","daily","EUR"]',
      kind: "value",
      path: ["limits", "daily", "EUR"],
      base: "1000",
      mine: "1500",
      theirs: "1200",
    });
    expect(merged(LIMITS_BASE, mine, theirs, { [conflict!.id]: "mine" })).toBe(mine);
    expect(merged(LIMITS_BASE, mine, theirs, { [conflict!.id]: "theirs" })).toBe(theirs);
  });

  it("lists answered conflicts in a merged result", () => {
    const mine = LIMITS_BASE.replace("1000", "1500");
    const theirs = LIMITS_BASE.replace("1000", "1200");
    const r = mergeJson(LIMITS_BASE, mine, theirs, { resolutions: { '["limits","daily","EUR"]': "mine" } });
    expect(r.kind).toBe("merged");
    expect(r.kind === "merged" && r.conflicts).toHaveLength(1);
  });

  it("takes the other side when only one changed, and returns theirs unchanged when both agree", () => {
    const base = j({ a: 1, b: 2 });
    expect(merged(base, base, j({ a: 1, b: 3 }))).toBe(j({ a: 1, b: 3 }));
    expect(merged(base, j({ a: 1, b: 3 }), base)).toBe(j({ a: 1, b: 3 }));
    const same = j({ a: 1, b: 3 });
    expect(merged(base, same, same)).toBe(same);
  });

  it("treats same-valued different spellings as unchanged", () => {
    const base = '{\n  "fee": 1.5,\n  "x": 1\n}\n';
    const mine = '{\n  "fee": 1.50,\n  "x": 1\n}\n';
    const theirs = '{\n  "fee": 1.5,\n  "x": 2\n}\n';
    expect(merged(base, mine, theirs)).toBe(theirs);
  });

  it("is not confused by key order", () => {
    const base = '{"a":1,"b":2}';
    const mine = '{"b":2,"a":1}';
    const theirs = '{"a":1,"b":3}';
    expect(merged(base, mine, theirs)).toBe(theirs);
  });

  it("deletes a key mine deleted when theirs left it alone", () => {
    const base = j({ a: 1, b: 2, c: 3 });
    expect(merged(base, j({ a: 1, c: 3 }), j({ a: 1, b: 2, c: 4 }))).toBe(j({ a: 1, c: 4 }));
  });

  it("keeps a key theirs deleted when mine left it alone", () => {
    const base = j({ a: 1, b: 2, c: 3 });
    expect(merged(base, j({ a: 5, b: 2, c: 3 }), j({ a: 1, c: 3 }))).toBe(j({ a: 5, c: 3 }));
  });

  it("conflicts when mine deleted and theirs changed", () => {
    const base = j({ a: 1, b: 2 });
    const mine = j({ a: 1 });
    const theirs = j({ a: 1, b: 9 });
    const [c] = conflictsOf(mergeJson(base, mine, theirs));
    expect(c).toMatchObject({ path: ["b"], base: "2", mine: null, theirs: "9" });
    expect(merged(base, mine, theirs, { [c!.id]: "mine" })).toBe(mine);
    expect(merged(base, mine, theirs, { [c!.id]: "theirs" })).toBe(theirs);
  });

  it("conflicts when theirs deleted and mine changed", () => {
    const base = j({ a: 1, b: 2, c: 3 });
    const mine = j({ a: 1, b: 7, c: 3 });
    const theirs = j({ a: 1, c: 3 });
    const [c] = conflictsOf(mergeJson(base, mine, theirs));
    expect(c).toMatchObject({ path: ["b"], base: "2", mine: "7", theirs: null });
    expect(merged(base, mine, theirs, { [c!.id]: "mine" })).toBe(mine);
    expect(merged(base, mine, theirs, { [c!.id]: "theirs" })).toBe(theirs);
  });

  it("accepts both sides deleting the same key", () => {
    const base = j({ a: 1, b: 2 });
    expect(merged(base, j({ a: 1 }), j({ a: 1 }))).toBe(j({ a: 1 }));
  });

  it("adds keys from both sides, equal or different", () => {
    const base = j({ a: 1 });
    expect(merged(base, j({ a: 1, n: 5 }), j({ a: 1, n: 5 }))).toBe(j({ a: 1, n: 5 }));
    expect(merged(base, j({ a: 1, x: 1 }), j({ a: 1, y: 2 }))).toBe(j({ a: 1, x: 1, y: 2 }));
    const [c] = conflictsOf(mergeJson(base, j({ a: 1, n: 5 }), j({ a: 1, n: 6 })));
    expect(c).toMatchObject({ path: ["n"], base: null, mine: "5", theirs: "6" });
  });

  it("merges recursively when both sides add an object under the same key", () => {
    const base = j({ a: 1 });
    const mine = j({ a: 1, extra: { x: 1 } });
    const theirs = j({ a: 1, extra: { y: 2 } });
    expect(merged(base, mine, theirs)).toBe(j({ a: 1, extra: { x: 1, y: 2 } }));
    const [c] = conflictsOf(mergeJson(base, j({ a: 1, extra: { x: 1 } }), j({ a: 1, extra: { x: 2 } })));
    expect(c).toMatchObject({ path: ["extra", "x"], base: null });
  });

  it("handles several levels of nesting", () => {
    const base = j({ a: { b: { c: { d: 1, e: 2 }, f: 3 } } });
    const mine = j({ a: { b: { c: { d: 10, e: 2 }, f: 3 } } });
    const theirs = j({ a: { b: { c: { d: 1, e: 20 }, f: 30 } } });
    expect(merged(base, mine, theirs)).toBe(j({ a: { b: { c: { d: 10, e: 20 }, f: 30 } } }));
  });

  it("conflicts on a type change", () => {
    const base = j({ a: { x: 1 } });
    const mine = j({ a: "text" });
    const theirs = j({ a: { x: 2 } });
    const [c] = conflictsOf(mergeJson(base, mine, theirs));
    expect(c).toMatchObject({ path: ["a"], mine: '"text"', theirs: '{"x":2}', base: '{"x":1}' });
    expect(merged(base, mine, theirs, { [c!.id]: "mine" })).toBe(mine);
  });

  it("handles empty objects and filling or emptying them", () => {
    expect(merged("{}", '{"a":1}', "{}")).toBe('{"a":1}');
    expect(merged("{}", "{}", '{"a":1}')).toBe('{"a":1}');
    expect(merged(j({ a: {} }), j({ a: { k: 1 } }), j({ a: {}, b: 1 }))).toBe(j({ a: { k: 1 }, b: 1 }));
    expect(merged(j({ a: 1 }), "{}", j({ a: 1 }))).toBe("{}");
    expect(merged(j({ a: 1, b: 2 }), j({ b: 2 }), j({ a: 1, b: 2, c: 3 }))).toBe(j({ b: 2, c: 3 }));
  });

  it("removes members at the start, middle and end without leaving stray commas", () => {
    const base = j({ a: 1, b: 2, c: 3, d: 4 });
    expect(merged(base, j({ b: 2, c: 3, d: 4 }), base.replace("4", "5"))).toBe(j({ b: 2, c: 3, d: 5 }));
    expect(merged(base, j({ a: 1, d: 4 }), base.replace("1", "9"))).toBe(j({ a: 9, d: 4 }));
    expect(merged(base, j({ a: 1, b: 2 }), base.replace("1", "9"))).toBe(j({ a: 9, b: 2 }));
    expect(merged(base, j({ a: 1, b: 2 }), j({ a: 1, b: 2, c: 3, d: 4, e: 5 }))).toBe(j({ a: 1, b: 2, e: 5 }));
  });

  it("deletes and inserts around the same position", () => {
    const base = j({ a: 1, b: 2, c: 3 });
    // mine: drops c, adds x after b; theirs only changes a
    expect(merged(base, j({ a: 1, b: 2, x: 9 }), j({ a: 5, b: 2, c: 3 }))).toBe(j({ a: 5, b: 2, x: 9 }));
    // mine: drops a, adds x first
    expect(merged(base, j({ x: 9, b: 2, c: 3 }), j({ a: 1, b: 2, c: 4 }))).toBe(j({ x: 9, b: 2, c: 4 }));
  });

  it("handles keys with dots, quotes and brackets in paths and ids", () => {
    const base = j({ "a.b": 1, 'q"t': 1, "[id=x]": 1, "c]": 1 });
    const mine = j({ "a.b": 2, 'q"t': 2, "[id=x]": 2, "c]": 2 });
    const theirs = j({ "a.b": 3, 'q"t': 3, "[id=x]": 3, "c]": 3 });
    const cs = conflictsOf(mergeJson(base, mine, theirs));
    expect(cs.map((c) => c.path)).toEqual([["a.b"], ['q"t'], ["[id=x]"], ["c]"]]);
    for (const c of cs) expect(c.id).toBe(JSON.stringify(c.path));
    expect(new Set(cs.map((c) => c.id)).size).toBe(4);
    const all = Object.fromEntries(cs.map((c) => [c.id, "mine" as const]));
    expect(merged(base, mine, theirs, all)).toBe(mine);
  });

  it("is safe with prototype-like keys", () => {
    const base = '{"__proto__": 1, "constructor": 1, "ok": 1}';
    const mine = '{"__proto__": 2, "constructor": 1, "ok": 1}';
    const theirs = '{"__proto__": 1, "constructor": 3, "ok": 1}';
    expect(merged(base, mine, theirs)).toBe('{"__proto__": 2, "constructor": 3, "ok": 1}');
    expect(merged("{}", '{"toString": 1}', "{}")).toBe('{"toString": 1}');
  });

  it("reports conflicts in document order", () => {
    const base = j({ a: 1, b: 1, c: 1 });
    const mine = j({ a: 2, b: 2, c: 2, z: 1 });
    const theirs = j({ a: 3, b: 3, c: 3, z: 2 });
    expect(conflictsOf(mergeJson(base, mine, theirs)).map((c) => c.path[0])).toEqual(["a", "b", "c", "z"]);
  });
});

describe("arrays with identity", () => {
  const base = j({
    rates: [
      { id: "EUR", fee: 1.5, limit: 100 },
      { id: "USD", fee: 1.2, limit: 200 },
      { id: "GBP", fee: 1.3, limit: 300 },
    ],
  });
  const edit = (f: (r: Record<string, unknown>[]) => Record<string, unknown>[]) => {
    const parsed = JSON.parse(base) as { rates: Record<string, unknown>[] };
    return j({ rates: f(parsed.rates) });
  };

  it("merges changes to different elements", () => {
    const mine = edit((r) => (((r[0] as { fee: number }).fee = 2), r));
    const theirs = edit((r) => (((r[2] as { limit: number }).limit = 999), r));
    const text = merged(base, mine, theirs);
    expect(JSON.parse(text).rates.map((r: { fee: number; limit: number }) => [r.fee, r.limit])).toEqual([
      [2, 100],
      [1.2, 200],
      [1.3, 999],
    ]);
    expect(text).toBe(theirs.replace('"fee": 1.5', '"fee": 2'));
  });

  it("merges different fields of the same element", () => {
    const mine = edit((r) => (((r[1] as { fee: number }).fee = 5), r));
    const theirs = edit((r) => (((r[1] as { limit: number }).limit = 500), r));
    const out = JSON.parse(merged(base, mine, theirs));
    expect(out.rates[1]).toEqual({ id: "USD", fee: 5, limit: 500 });
  });

  it("conflicts inside an element with an identity path", () => {
    const mine = edit((r) => (((r[0] as { fee: number }).fee = 2), r));
    const theirs = edit((r) => (((r[0] as { fee: number }).fee = 3), r));
    const [c] = conflictsOf(mergeJson(base, mine, theirs));
    expect(c).toEqual({
      id: '["rates","[id=EUR]","fee"]',
      kind: "value",
      path: ["rates", "[id=EUR]", "fee"],
      base: "1.5",
      mine: "2",
      theirs: "3",
    });
    expect(merged(base, mine, theirs, { [c!.id]: "mine" })).toBe(mine);
    expect(merged(base, mine, theirs, { [c!.id]: "theirs" })).toBe(theirs);
  });

  it("adds elements on both sides in a sensible order", () => {
    const mine = edit((r) => [r[0]!, { id: "CHF", fee: 1, limit: 1 }, r[1]!, r[2]!]);
    const theirs = edit((r) => [...r, { id: "JPY", fee: 2, limit: 2 }]);
    const out = JSON.parse(merged(base, mine, theirs));
    expect(out.rates.map((r: { id: string }) => r.id)).toEqual(["EUR", "CHF", "USD", "GBP", "JPY"]);
  });

  it("inserts a mine-only element first when it was first in mine", () => {
    const mine = edit((r) => [{ id: "AAA", fee: 1, limit: 1 }, ...r]);
    const out = merged(base, mine, base);
    expect(out).toBe(mine);
    const out2 = JSON.parse(merged(base, mine, edit((r) => r.slice(1))));
    expect(out2.rates.map((r: { id: string }) => r.id)).toEqual(["AAA", "USD", "GBP"]);
  });

  it("deletes an element mine removed and theirs didn't touch", () => {
    const mine = edit((r) => [r[0]!, r[2]!]);
    const theirs = edit((r) => (((r[0] as { fee: number }).fee = 9), r));
    const out = JSON.parse(merged(base, mine, theirs));
    expect(out.rates).toEqual([
      { id: "EUR", fee: 9, limit: 100 },
      { id: "GBP", fee: 1.3, limit: 300 },
    ]);
  });

  it("conflicts when an element is deleted on one side and changed on the other", () => {
    const mine = edit((r) => [r[0]!, r[2]!]);
    const theirs = edit((r) => (((r[1] as { fee: number }).fee = 9), r));
    const [c] = conflictsOf(mergeJson(base, mine, theirs));
    expect(c!.path).toEqual(["rates", "[id=USD]"]);
    expect(c).toMatchObject({ mine: null, theirs: '{"id":"USD","fee":9,"limit":200}' });
    expect(merged(base, mine, theirs, { [c!.id]: "mine" })).toBe(mine);
    expect(merged(base, mine, theirs, { [c!.id]: "theirs" })).toBe(theirs);
    // and the mirror image
    const [d] = conflictsOf(mergeJson(base, theirs, mine));
    expect(d).toMatchObject({ mine: '{"id":"USD","fee":9,"limit":200}', theirs: null });
    expect(merged(base, theirs, mine, { [d!.id]: "mine" })).toBe(theirs);
  });

  it("uses other identity keys, such as code, and numeric ids", () => {
    const b = j([{ code: "PT", v: 1 }, { code: "ES", v: 1 }]);
    const mine = j([{ code: "PT", v: 2 }, { code: "ES", v: 1 }]);
    const theirs = j([{ code: "PT", v: 1 }, { code: "ES", v: 3 }]);
    expect(merged(b, mine, theirs)).toBe(j([{ code: "PT", v: 2 }, { code: "ES", v: 3 }]));
    const [c] = conflictsOf(mergeJson(b, mine, j([{ code: "PT", v: 5 }, { code: "ES", v: 1 }])));
    expect(c!.path).toEqual(["[code=PT]", "v"]);
    const n = j([{ id: 1, v: 1 }, { id: 2, v: 1 }]);
    const [d] = conflictsOf(
      mergeJson(n, j([{ id: 1, v: 2 }, { id: 2, v: 1 }]), j([{ id: 1, v: 3 }, { id: 2, v: 1 }])),
    );
    expect(d!.path).toEqual(["[id=1]", "v"]);
  });

  it("falls back to whole-array when identities are duplicated or missing", () => {
    const b = j({ l: [{ id: "a", v: 1 }, { id: "a", v: 2 }] });
    const mine = j({ l: [{ id: "a", v: 9 }, { id: "a", v: 2 }] });
    const theirs = j({ l: [{ id: "a", v: 1 }, { id: "a", v: 8 }] });
    expect(conflictsOf(mergeJson(b, mine, theirs))[0]!.path).toEqual(["l"]);
    const b2 = j({ l: [{ id: "a", v: 1 }, { v: 2 }] });
    expect(conflictsOf(mergeJson(b2, mine, theirs))[0]!.path).toEqual(["l"]);
  });

  it("inserts a new element with the formatting of its neighbours, with exact text", () => {
    const b = '{\n  "rates": [\n    {\n      "id": "EUR",\n      "fee": 1\n    }\n  ],\n  "v": 1\n}\n';
    const mine = '{\n  "rates": [\n    {\n      "id": "EUR",\n      "fee": 1\n    },\n    {\n      "id": "USD",\n      "fee": 2\n    }\n  ],\n  "v": 1\n}\n';
    const theirs = b.replace('"v": 1', '"v": 2');
    expect(merged(b, mine, theirs)).toBe(mine.replace('"v": 1', '"v": 2'));
  });
});

describe("plain arrays and roots", () => {
  it("takes the changed side of a plain array", () => {
    const base = j({ tags: ["a", "b"], n: 1 });
    expect(merged(base, j({ tags: ["a", "b", "c"], n: 1 }), j({ tags: ["a", "b"], n: 2 }))).toBe(
      j({ tags: ["a", "b", "c"], n: 2 }),
    );
  });

  it("treats a plain array changed on both sides as one conflict", () => {
    const base = j({ tags: ["a", "b"] });
    const mine = j({ tags: ["a", "x"] });
    const theirs = j({ tags: ["a", "y"] });
    const [c] = conflictsOf(mergeJson(base, mine, theirs));
    expect(c).toMatchObject({ path: ["tags"], base: '["a","b"]', mine: '["a","x"]', theirs: '["a","y"]' });
    expect(merged(base, mine, theirs, { [c!.id]: "mine" })).toBe(mine);
  });

  it("merges a root array of identity objects", () => {
    const base = j([{ id: "a", v: 1 }, { id: "b", v: 1 }]);
    expect(merged(base, j([{ id: "a", v: 2 }, { id: "b", v: 1 }]), j([{ id: "a", v: 1 }, { id: "b", v: 3 }]))).toBe(
      j([{ id: "a", v: 2 }, { id: "b", v: 3 }]),
    );
  });

  it("handles empty arrays", () => {
    expect(merged("[]", '["a"]', "[]")).toBe('["a"]');
    expect(merged(j({ l: [] }), j({ l: [1] }), j({ l: [], k: 1 }))).toBe(j({ l: [1], k: 1 }));
  });

  it("treats a scalar root as one location", () => {
    expect(merged("1", "2", "1")).toBe("2");
    expect(merged("1", "1", "3")).toBe("3");
    const [c] = conflictsOf(mergeJson("1", "2", "3"));
    expect(c).toMatchObject({ id: "[]", path: [], base: "1", mine: "2", theirs: "3" });
    expect(merged("1", "2", "3", { "[]": "mine" })).toBe("2");
    expect(merged("1", "2", "3", { "[]": "theirs" })).toBe("3");
  });

  it("conflicts when the root changes type", () => {
    const [c] = conflictsOf(mergeJson('{"a":1}', "[1]", '{"a":2}'));
    expect(c!.path).toEqual([]);
  });
});

describe("unsupported input", () => {
  it.each([
    ["invalid json", "{"],
    ["empty text", ""],
    ["comments", '{\n // hi\n "a": 1}'],
    ["trailing comma", '{"a": 1,}'],
    ["duplicate keys", '{"a": 1, "a": 2}'],
  ])("rejects %s on any side", (_name, bad) => {
    const ok = '{"a": 1}';
    expect(mergeJson(bad, ok, ok).kind).toBe("unsupported");
    expect(mergeJson(ok, bad, ok).kind).toBe("unsupported");
    expect(mergeJson(ok, ok, bad).kind).toBe("unsupported");
  });
});

describe("formatting preservation", () => {
  const doc = (indent: string | number, eol = "\n", final = "\n") =>
    (JSON.stringify({ a: { x: 1, y: 2 }, b: [1, 2], c: "é" }, null, indent) + final).replace(/\n/g, eol);

  it.each([
    ["2 spaces", 2],
    ["4 spaces", 4],
    ["tabs", "\t"],
  ])("keeps %s and inserts a new key with matching indentation", (_n, indent) => {
    const ind = typeof indent === "number" ? " ".repeat(indent) : indent;
    const base = doc(indent);
    const mine = base.replace('"x": 1,', `"x": 1,\n${ind}${ind}"w": 0,`);
    const theirs = base.replace('"y": 2', '"y": 20');
    const out = merged(base, mine, theirs);
    expect(out).toBe(theirs.replace('"x": 1,', `"x": 1,\n${ind}${ind}"w": 0,`));
    expect(JSON.parse(out).a).toEqual({ x: 1, w: 0, y: 20 });
  });

  it("produces exact text for an inserted key and an inserted nested object", () => {
    const base = '{\n  "a": 1,\n  "b": 2\n}\n';
    const mine = '{\n  "a": 1,\n  "n": {\n    "p": 1.50,\n    "q": [\n      1\n    ]\n  },\n  "b": 2\n}\n';
    const theirs = '{\n  "a": 1,\n  "b": 3\n}\n';
    expect(merged(base, mine, theirs)).toBe(
      '{\n  "a": 1,\n  "n": {\n    "p": 1.50,\n    "q": [\n      1\n    ]\n  },\n  "b": 3\n}\n',
    );
  });

  it("re-indents a nested value moved to a deeper level", () => {
    const base = '{\n  "outer": {\n    "k": 1\n  },\n  "w": 0\n}\n';
    const mine = '{\n  "outer": {\n    "k": 1,\n    "n": {\n      "p": [\n        1\n      ]\n    }\n  },\n  "w": 0\n}\n';
    const theirs = '{\n  "outer": {\n    "k": 1\n  },\n  "w": 5\n}\n';
    expect(merged(base, mine, theirs)).toBe(mine.replace('"w": 0', '"w": 5'));
  });

  it("re-indents a value from a shallow position of mine into a deeper place in theirs", () => {
    const base = '{\n  "a": 1,\n  "outer": {\n    "k": 1\n  }\n}\n';
    const mine = '{\n  "a": {\n    "p": [\n      1\n    ]\n  },\n  "outer": {\n    "k": 1\n  }\n}\n';
    // theirs wrapped nothing, but changed outer: "a" is replaced from mine at the same depth
    const theirs = base.replace('"k": 1', '"k": 2');
    expect(merged(base, mine, theirs)).toBe(mine.replace('"k": 1', '"k": 2'));
  });

  it("inserts a multi-line value from a root-indented mine into a deeper theirs", () => {
    const base = '{\n  "a": {\n    "k": 1\n  }\n}\n';
    const mine = '{\n  "a": {\n    "k": 1,\n    "list": [\n      1,\n      2\n    ]\n  }\n}\n';
    const theirs = '{\n  "a": {\n    "k": 2\n  }\n}\n';
    expect(merged(base, mine, theirs)).toBe(
      '{\n  "a": {\n    "k": 2,\n    "list": [\n      1,\n      2\n    ]\n  }\n}\n',
    );
  });

  it("preserves CRLF, including in inserted values", () => {
    const base = '{\r\n  "a": 1,\r\n  "b": 2\r\n}\r\n';
    const mine = '{\r\n  "a": 1,\r\n  "n": {\r\n    "p": 1\r\n  },\r\n  "b": 2\r\n}\r\n';
    const theirs = '{\r\n  "a": 5,\r\n  "b": 2\r\n}\r\n';
    const out = merged(base, mine, theirs);
    expect(out).toBe('{\r\n  "a": 5,\r\n  "n": {\r\n    "p": 1\r\n  },\r\n  "b": 2\r\n}\r\n');
    expect(out.replace(/\r\n/g, "")).not.toContain("\n");
  });

  it("converts LF in mine's inserted value to theirs' CRLF", () => {
    const base = '{\r\n  "a": 1\r\n}\r\n';
    const mine = '{\n  "a": 1,\n  "n": {\n    "p": 1\n  }\n}\n';
    const theirs = '{\r\n  "a": 2\r\n}\r\n';
    expect(merged(base, mine, theirs)).toBe('{\r\n  "a": 2,\r\n  "n": {\r\n    "p": 1\r\n  }\r\n}\r\n');
  });

  it("keeps a missing final newline", () => {
    const base = '{\n  "a": 1,\n  "b": 2\n}';
    expect(merged(base, base.replace('"a": 1', '"a": 9'), base.replace('"b": 2', '"b": 3'))).toBe(
      '{\n  "a": 9,\n  "b": 3\n}',
    );
  });

  it("keeps a byte order mark on theirs", () => {
    const bom = "﻿";
    const base = bom + '{\n  "a": 1,\n  "b": 2\n}\n';
    const out = merged(base, base.replace('"a": 1', '"a": 9'), base.replace('"b": 2', '"b": 3'));
    expect(out).toBe(bom + '{\n  "a": 9,\n  "b": 3\n}\n');
    // BOM only on mine: theirs decides
    const noBom = base.slice(1);
    expect(merged(base, base.replace('"a": 1', '"a": 9'), noBom.replace('"b": 2', '"b": 3'))).toBe(
      '{\n  "a": 9,\n  "b": 3\n}\n',
    );
  });

  it("keeps number spelling and escapes in regions nobody changed", () => {
    const base = '{\n  "fee": 1.50,\n  "name": "caf\\u00e9 \\/ \\"q\\"",\n  "big": 1E3,\n  "z": 0\n}\n';
    const out = merged(base, base.replace('"z": 0', '"z": 1'), base.replace('"big": 1E3', '"big": 2e3'));
    expect(out).toBe('{\n  "fee": 1.50,\n  "name": "caf\\u00e9 \\/ \\"q\\"",\n  "big": 2e3,\n  "z": 1\n}\n');
  });

  it("copies a value taken from mine with mine's spelling", () => {
    const base = '{\n  "fee": 1.5,\n  "other": "x"\n}\n';
    const mine = '{\n  "fee": 2.50,\n  "other": "\\u00e9"\n}\n';
    const theirs = '{\n  "fee": 1.5,\n  "other": "y"\n}\n';
    const out = merged(base, mine, theirs, { '["other"]': "mine" });
    expect(out).toBe('{\n  "fee": 2.50,\n  "other": "\\u00e9"\n}\n');
    expect(merged(base, mine, base)).toBe(mine);
    expect(merged(base, mine.replace('"\\u00e9"', '"x"'), theirs)).toBe(
      '{\n  "fee": 2.50,\n  "other": "y"\n}\n',
    );
  });

  it("returns mine's text unchanged when theirs didn't change anything", () => {
    const base = '{"a":1}';
    const mine = '{\n    "a" : 2\n}';
    expect(merged(base, mine, base)).toBe(mine);
  });

  it("returns theirs' text unchanged when mine didn't change anything", () => {
    const base = '{"a":1}';
    const theirs = '{\n    "a" : 2\n}';
    expect(merged(base, base, theirs)).toBe(theirs);
  });

  it("works on minified JSON", () => {
    const base = '{"a":1,"b":{"c":2},"d":[1,2]}';
    expect(merged(base, '{"a":5,"b":{"c":2},"d":[1,2]}', '{"a":1,"b":{"c":3},"d":[1,2]}')).toBe(
      '{"a":5,"b":{"c":3},"d":[1,2]}',
    );
    expect(merged(base, '{"a":1,"b":{"c":2,"n":9},"d":[1,2]}', '{"a":1,"b":{"c":3},"d":[1,2]}')).toBe(
      '{"a":1,"b":{"c":3,"n":9},"d":[1,2]}',
    );
    expect(merged("{}", '{"a":1}', "{}")).toBe('{"a":1}');
  });

  it("fills an empty object in an indented file using theirs' indentation", () => {
    const base = '{\n    "a": {},\n    "b": 1\n}\n';
    const mine = '{\n    "a": {\n        "k": 1\n    },\n    "b": 1\n}\n';
    const theirs = '{\n    "a": {},\n    "b": 2\n}\n';
    expect(merged(base, mine, theirs)).toBe('{\n    "a": {\n        "k": 1\n    },\n    "b": 2\n}\n');
  });
});

describe("guard and randomized checks", () => {
  function rng(seed: number) {
    let s = seed >>> 0;
    return () => {
      s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
      return s / 2 ** 32;
    };
  }
  type Tree = { [k: string]: Tree | number | string };

  function gen(r: () => number, depth: number): Tree {
    const out: Tree = {};
    const n = 1 + Math.floor(r() * 4);
    for (let i = 0; i < n; i++) {
      out["k" + Math.floor(r() * 6)] =
        depth > 0 && r() < 0.4 ? gen(r, depth - 1) : r() < 0.5 ? Math.floor(r() * 5) : "s" + Math.floor(r() * 5);
    }
    return out;
  }

  function mutate(r: () => number, t: Tree, depth: number): Tree {
    const out: Tree = {};
    for (const [k, v] of Object.entries(t)) {
      const roll = r();
      if (roll < 0.15) continue; // delete
      if (typeof v === "object" && roll < 0.6) out[k] = mutate(r, v, depth - 1);
      else if (roll < 0.3) out[k] = Math.floor(r() * 5);
      else out[k] = v;
    }
    if (r() < 0.3) out["k" + Math.floor(r() * 8)] = r() < 0.3 && depth > 0 ? gen(r, 1) : Math.floor(r() * 9);
    return out;
  }

  function at(v: unknown, path: string[]): unknown {
    let cur: unknown = v;
    for (const p of path) {
      if (typeof cur !== "object" || cur === null || !Object.prototype.hasOwnProperty.call(cur, p)) return undefined;
      cur = (cur as Record<string, unknown>)[p];
    }
    return cur;
  }

  function allPaths(v: unknown, prefix: string[] = [], out: string[][] = []): string[][] {
    out.push(prefix);
    if (typeof v === "object" && v !== null) for (const [k, x] of Object.entries(v)) allPaths(x, [...prefix, k], out);
    return out;
  }

  const eq = (a: unknown, b: unknown) => JSON.stringify(canon(a)) === JSON.stringify(canon(b));
  function canon(v: unknown): unknown {
    if (typeof v !== "object" || v === null) return v === undefined ? "<absent>" : v;
    return Object.fromEntries(Object.entries(v).sort(([a], [b]) => a.localeCompare(b)).map(([k, x]) => [k, canon(x)]));
  }

  it("always produces a parsable file that respects what each side left alone", () => {
    const r = rng(12345);
    let merges = 0;
    for (let i = 0; i < 400; i++) {
      const base = gen(r, 2);
      const mine = mutate(r, base, 2);
      const theirs = mutate(r, base, 2);
      const indent = [2, 4, "\t", 0][Math.floor(r() * 4)]!;
      const [bt, mt, tt] = [base, mine, theirs].map((x) => JSON.stringify(x, null, indent) + (r() < 0.5 ? "\n" : "")) as [string, string, string];

      const first = mergeJson(bt, mt, tt);
      let result = first;
      if (first.kind === "conflicts") {
        const side = r() < 0.5 ? "mine" : "theirs";
        result = mergeJson(bt, mt, tt, { resolutions: Object.fromEntries(first.conflicts.map((c) => [c.id, side])) });
        expect(new Set(first.conflicts.map((c) => c.id)).size).toBe(first.conflicts.length);
      }
      expect(result.kind, JSON.stringify({ bt, mt, tt })).toBe("merged");
      if (result.kind !== "merged") continue;
      merges++;
      const out = JSON.parse(result.text) as unknown;
      const conflictPaths = result.conflicts.map((c) => c.path);
      for (const p of [...allPaths(base), ...allPaths(mine), ...allPaths(theirs)]) {
        const underConflict = conflictPaths.some((cp) => cp.length <= p.length && cp.every((s, i2) => s === p[i2]));
        const aboveConflict = conflictPaths.some((cp) => p.length < cp.length && p.every((s, i2) => s === cp[i2]));
        if (underConflict || aboveConflict) continue;
        if (eq(at(mine, p), at(base, p))) expect(eq(at(out, p), at(theirs, p)), `mine untouched at ${p}`).toBe(true);
        if (eq(at(theirs, p), at(base, p))) expect(eq(at(out, p), at(mine, p)), `theirs untouched at ${p}`).toBe(true);
      }
    }
    expect(merges).toBe(400);
  });
});

describe("review regressions", () => {
  it("does not lose a change to a number too big for a JavaScript number", () => {
    const base = '{"id":12345678901234567890}';
    const mine = '{"id":12345678901234567891}';
    // Both parse to the same double: comparing values would call mine "unchanged".
    expect(mergeJson(base, mine, '{"id":12345678901234567890,"x":1}').kind).toBe("unsupported");
    expect(mergeJson('{"a":1}', '{"a":1}', '{"a":3.141592653589793238462643}').kind).toBe("unsupported");
    // Plain spellings of the same number are still equal.
    expect(merged('{"a":1.50}', '{"a":15e-1}', '{"a":1.5,"b":1}')).toBe('{"a":1.5,"b":1}');
  });

  it("treats 0 and -0 as different values", () => {
    expect(merged('{"a":0}', '{"a":-0}', '{"a":0,"b":1}')).toBe('{"a":-0,"b":1}');
  });

  it("does not silently drop mine's reordering of an identity array", () => {
    const base = j({ r: [{ id: "A" }, { id: "B" }, { id: "C" }] });
    const mine = j({ r: [{ id: "C" }, { id: "A" }, { id: "B" }] });
    const theirs = j({ r: [{ id: "A" }, { id: "B", fee: 1 }, { id: "C" }] });
    const [conflict] = conflictsOf(mergeJson(base, mine, theirs));
    expect(conflict!.path).toEqual(["r"]);
    expect(merged(base, mine, theirs, { [conflict!.id]: "mine" })).toBe(mine);
    expect(merged(base, mine, theirs, { [conflict!.id]: "theirs" })).toBe(theirs);
    // Nothing else changed on their side: the reordering simply applies.
    expect(JSON.parse(merged(base, mine, j({ r: [{ id: "A" }, { id: "B" }, { id: "C" }], z: 1 })))).toEqual({
      r: [{ id: "C" }, { id: "A" }, { id: "B" }],
      z: 1,
    });
  });

  it("keeps ids unique when numeric and string ids could share a label", () => {
    const base = j([{ id: 1, v: 1 }, { id: "1", v: 1 }]);
    const mine = j([{ id: 1, v: 2 }, { id: "1", v: 2 }]);
    const theirs = j([{ id: 1, v: 3 }, { id: "1", v: 3 }]);
    const ids = conflictsOf(mergeJson(base, mine, theirs)).map((c) => c.id);
    expect(new Set(ids).size).toBe(ids.length);
  });

  it("changes only what mine changed when theirs left a container alone", () => {
    const base = j({ list: { e: [1, 2], other: 1 }, c: 1 });
    const mine = '{"list":{"e":[1,2],"other":1,"added":true},"c":1}';
    const theirs = base.replace('"c": 1', '"c": 2');
    // "e" and "other" keep theirs' formatting: only the new key is copied (as written) from mine.
    expect(merged(base, mine, theirs)).toBe(
      '{\n  "list": {\n    "e": [\n      1,\n      2\n    ],\n    "other": 1,\n    "added":true\n  },\n  "c": 2\n}\n',
    );
  });

  it("gives up instead of overflowing the stack on absurdly deep nesting", () => {
    const deep = "[".repeat(200_000) + "]".repeat(200_000);
    expect(mergeJson(deep, deep, deep).kind).toBe("unsupported");
  });

  it("merges a large file quickly", () => {
    const items = (n: number) => Array.from({ length: n }, (_, i) => ({ id: `i${i}`, name: `item ${i}`, value: i * 1.5, tags: ["a", "b"] }));
    const base = items(20_000);
    const mine = structuredClone(base);
    const theirs = structuredClone(base);
    for (let i = 0; i < base.length; i += 400) mine[i]!.value = -1;
    for (let i = 200; i < base.length; i += 400) theirs[i]!.name = "changed";
    mine.splice(100, 1);
    const [b, m, t] = [base, mine, theirs].map((x) => JSON.stringify({ items: x }, null, 2)) as [string, string, string];
    const start = Date.now();
    const result = mergeJson(b, m, t);
    expect(result.kind).toBe("merged");
    // Generous for slow CI machines; a quadratic regression would take minutes.
    expect(Date.now() - start).toBeLessThan(8000);
  }, 20_000);
});
