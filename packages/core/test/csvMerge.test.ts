import { describe, expect, it } from "vitest";
import { detectKeyColumn, mergeCsv, parseCsv } from "../src/index.js";

const BASE = "currency,fee,limit\nEUR,1.5,100\nUSD,1.2,200\nGBP,1.3,300\n";

function merged(base: string, mine: string, theirs: string, resolutions = {}): string {
  const result = mergeCsv(base, mine, theirs, { resolutions });
  if (result.kind !== "merged") throw new Error(`expected merged, got ${JSON.stringify(result)}`);
  return result.text;
}

describe("parseCsv", () => {
  it("handles quotes, escaped quotes, delimiters and line breaks inside fields", () => {
    const table = parseCsv('name,note\n"Smith, J","said ""hi""\nthen left"\n');
    expect(table.rows.map((r) => r.fields)).toEqual([["Smith, J", 'said "hi"\nthen left']]);
    expect(table.rows[0]!.raw).toBe('"Smith, J","said ""hi""\nthen left"');
  });

  it("detects semicolons, CRLF and a missing final line ending", () => {
    const table = parseCsv("a;b\r\n1;2");
    expect(table).toMatchObject({ delimiter: ";", eol: "\r\n", trailingEol: false });
    expect(table.rows.map((r) => r.fields)).toEqual([["1", "2"]]);
  });

  it("doesn't count delimiters inside a quoted column name", () => {
    expect(parseCsv('id,"Notes; remarks; other"\n1,a\n').delimiter).toBe(",");
  });

  it("ignores a byte order mark in the header", () => {
    expect(parseCsv("﻿id,x\n1,a\n").header.fields).toEqual(["id", "x"]);
  });
});

describe("detectKeyColumn", () => {
  it("prefers an id-like column, else the first unique one", () => {
    const t = parseCsv("country,id,fee\nPT,1,2\nPT,2,3\n");
    expect(detectKeyColumn(t.header.fields, [t])).toBe(1);
    const u = parseCsv("country,fee\nPT,2\nES,2\n");
    expect(detectKeyColumn(u.header.fields, [u])).toBe(0);
  });
});

describe("mergeCsv", () => {
  it("combines changes to neighbouring rows (git says conflict)", () => {
    const mine = BASE.replace("EUR,1.5", "EUR,1.6");
    const theirs = BASE.replace("USD,1.2", "USD,1.9");
    expect(merged(BASE, mine, theirs)).toBe("currency,fee,limit\nEUR,1.6,100\nUSD,1.9,200\nGBP,1.3,300\n");
  });

  it("combines changes to different cells of the same row", () => {
    const mine = BASE.replace("EUR,1.5,100", "EUR,1.6,100");
    const theirs = BASE.replace("EUR,1.5,100", "EUR,1.5,150");
    expect(merged(BASE, mine, theirs)).toContain("\nEUR,1.6,150\n");
  });

  it("reports the same cell changed to different values, and applies the choice", () => {
    const mine = BASE.replace("EUR,1.5", "EUR,1.6");
    const theirs = BASE.replace("EUR,1.5", "EUR,2.0");

    const result = mergeCsv(BASE, mine, theirs);
    expect(result).toMatchObject({
      kind: "conflicts",
      keyColumn: "currency",
      conflicts: [{ kind: "cell", row: "EUR", column: "fee", base: "1.5", mine: "1.6", theirs: "2.0" }],
    });
    if (result.kind !== "conflicts") return;
    const id = result.conflicts[0]!.id;
    expect(merged(BASE, mine, theirs, { [id]: "mine" })).toContain("\nEUR,1.6,100\n");
    expect(merged(BASE, mine, theirs, { [id]: "theirs" })).toContain("\nEUR,2.0,100\n");
  });

  it("is not a conflict when both made the same change", () => {
    const both = BASE.replace("EUR,1.5", "EUR,1.6");
    expect(merged(BASE, both, both)).toBe(both);
  });

  it("keeps rows added on both sides, each where it was added", () => {
    const mine = BASE.replace("USD,1.2,200\n", "USD,1.2,200\nBRL,2.5,50\n");
    const theirs = `${BASE}CHF,1.1,80\n`;
    expect(merged(BASE, mine, theirs)).toBe(
      "currency,fee,limit\nEUR,1.5,100\nUSD,1.2,200\nBRL,2.5,50\nGBP,1.3,300\nCHF,1.1,80\n",
    );
  });

  it("deletes a row deleted on one side and untouched on the other", () => {
    const mine = BASE.replace("USD,1.2,200\n", "");
    const theirs = BASE.replace("GBP,1.3", "GBP,1.4");
    expect(merged(BASE, mine, theirs)).toBe("currency,fee,limit\nEUR,1.5,100\nGBP,1.4,300\n");
  });

  it("asks when one side deleted a row the other changed", () => {
    const mine = BASE.replace("USD,1.2,200\n", "");
    const theirs = BASE.replace("USD,1.2", "USD,1.9");

    const result = mergeCsv(BASE, mine, theirs);
    expect(result).toMatchObject({
      kind: "conflicts",
      conflicts: [{ kind: "row", row: "USD", mine: null, theirs: ["USD", "1.9", "200"] }],
    });
    if (result.kind !== "conflicts") return;
    const id = result.conflicts[0]!.id;
    expect(merged(BASE, mine, theirs, { [id]: "mine" })).not.toContain("USD");
    expect(merged(BASE, mine, theirs, { [id]: "theirs" })).toContain("\nUSD,1.9,200\n");
  });

  it("keeps the exact text of untouched rows and the file's line endings", () => {
    const base = 'id;name;fee\r\n1;"Euro";1,5\r\n2;"Dollar";1,2\r\n';
    const mine = base.replace('1;"Euro";1,5', '1;"Euro";1,6');
    const theirs = base.replace('2;"Dollar";1,2', '2;"Dollar";1,9');
    expect(merged(base, mine, theirs)).toBe('id;name;fee\r\n1;"Euro";1,6\r\n2;"Dollar";1,9\r\n');
  });

  it("quotes a combined cell only when it has to", () => {
    const base = "id,name,fee\n1,Euro,1.5\n";
    const mine = 'id,name,fee\n1,"Euro, EU",1.5\n';
    const theirs = "id,name,fee\n1,Euro,1.6\n";
    expect(merged(base, mine, theirs)).toBe('id,name,fee\n1,"Euro, EU",1.6\n');
  });

  it("gives up (for a file-level choice) when the columns changed", () => {
    const theirs = BASE.replace("currency,fee,limit", "currency,fee,limit,notes");
    expect(mergeCsv(BASE, BASE, theirs).kind).toBe("unsupported");
  });

  it("gives up when no column identifies each row", () => {
    const base = "country,fee\nPT,1\nPT,1\n";
    const mine = "country,fee\nPT,3\nPT,1\n";
    const theirs = "country,fee\nPT,1\nPT,4\n";
    expect(mergeCsv(base, mine, theirs).kind).toBe("unsupported");
  });

  describe("review regressions", () => {
    it("keeps LF line endings when a quoted cell contains a CRLF", () => {
      const base = 'id,note,v\n1,"a\r\nb",10\n2,x,20\n';
      expect(merged(base, base.replace("10", "11"), base.replace("20", "21"))).toBe(
        'id,note,v\n1,"a\r\nb",11\n2,x,21\n',
      );
    });

    it("keeps the quoting of cells nobody changed in a row both sides edited", () => {
      const base = 'id,name,fee,limit\n1,"Euro",1.5,100\n';
      expect(merged(base, base.replace("1.5", "1.6"), base.replace("100", "150"))).toBe(
        'id,name,fee,limit\n1,"Euro",1.6,150\n',
      );
    });

    it("keeps blank lines between rows and at the end", () => {
      const base = "id,v\n1,a\n\n2,b\n\n";
      expect(merged(base, base.replace("1,a", "1,A"), base.replace("2,b", "2,B"))).toBe("id,v\n1,A\n\n2,B\n\n");
    });

    it("gives up when two columns have the same name", () => {
      const base = "id,amount,amount\n1,10,20\n";
      expect(mergeCsv(base, base.replace("10", "11"), base.replace("10", "12")).kind).toBe("unsupported");
    });

    it("keeps a reordering made only by the draft", () => {
      const mine = "currency,fee,limit\nGBP,1.3,300\nEUR,1.5,100\nUSD,1.2,200\n";
      const theirs = BASE.replace("USD,1.2", "USD,1.9");
      expect(merged(BASE, mine, theirs)).toBe("currency,fee,limit\nGBP,1.3,300\nEUR,1.5,100\nUSD,1.9,200\n");
    });

    it("gives up when both sides reordered the rows differently", () => {
      const mine = "currency,fee,limit\nGBP,1.3,300\nEUR,1.5,100\nUSD,1.2,200\n";
      const theirs = "currency,fee,limit\nUSD,1.2,200\nGBP,1.3,300\nEUR,1.5,100\n";
      expect(mergeCsv(BASE, mine, theirs).kind).toBe("unsupported");
    });

    it("merges an 80,000-row file quickly", () => {
      const rows = Array.from({ length: 80_000 }, (_, i) => `k${i},${i}`);
      const base = `id,v\n${rows.join("\n")}\n`;
      const mine = base.replace("k10,10", "k10,X") + "new1,1\n";
      const theirs = base.replace("k79990,79990", "k79990,Y") + "new2,2\n";
      const start = Date.now();
      const result = mergeCsv(base, mine, theirs);
      expect(result.kind).toBe("merged");
      // Generous for slow CI machines; the old quadratic version took ~30 s.
      expect(Date.now() - start).toBeLessThan(5000);
    }, 20_000);
  });
});

describe("adversarial review 2026-11-30", () => {
  it("asks about a cell both changed when a quoted column name holds semicolons", () => {
    const base = 'id,"Notes; remarks; other"\n1,base\n2,x\n';
    const result = mergeCsv(base, base.replace("1,base", "1,mine"), base.replace("1,base", "1,theirs"));
    expect(result).toMatchObject({ kind: "conflicts", conflicts: [{ kind: "cell", row: "1", mine: "mine", theirs: "theirs" }] });
  });

  it("won't merge rows with more cells than columns, rather than drop them", () => {
    const base = "id,fee,limit\n1,1.5,100\n2,2.0,200\n";
    const mine = "id,fee,limit\n1,1.6,100,Ana's note\n2,2.0,200\n";
    const theirs = "id,fee,limit\n1,1.5,150\n2,2.0,200\n";
    expect(mergeCsv(base, mine, theirs)).toMatchObject({ kind: "unsupported" });
  });

  it("keeps untouched cells of a rebuilt row byte for byte", () => {
    const base = "id,a,b\n1, x ,1\n";
    expect(merged(base, "id,a,b\n1, x ,2\n", "id,a,b\n1, y ,1\n")).toBe("id,a,b\n1, y ,2\n");
  });

  it("keeps a byte order mark that only mine added or removed", () => {
    const base = "id,fee\n1,1\n2,2\n";
    expect(merged(base, "\uFEFFid,fee\n1,9\n2,2\n", "id,fee\n1,1\n2,8\n")).toBe("\uFEFFid,fee\n1,9\n2,8\n");
    const withBom = "\uFEFF" + base;
    expect(merged(withBom, "id,fee\n1,9\n2,2\n", "\uFEFFid,fee\n1,1\n2,8\n")).toBe("id,fee\n1,9\n2,8\n");
  });
});
