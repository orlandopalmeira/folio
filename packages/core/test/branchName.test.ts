import { describe, expect, it } from "vitest";
import { buildBranchName, slugify, validateBranchName } from "../src/index.js";

describe("slugify", () => {
  it.each([
    ["Taxas de Dezembro", "taxas-de-dezembro"],
    ["  Atualização   das Comissões! ", "atualizacao-das-comissoes"],
    ["Q4 2026 / EUR & USD", "q4-2026-eur-usd"],
    ["Ação ção ÇÃO", "acao-cao-cao"],
  ])("%s -> %s", (title, expected) => {
    expect(slugify(title)).toBe(expected);
  });
});

describe("buildBranchName", () => {
  it("adds the chosen prefix", () => {
    expect(buildBranchName("Taxas de Dezembro", "feature/")).toBe("feature/taxas-de-dezembro");
  });

  it("rejects titles without letters or numbers", () => {
    expect(() => buildBranchName("!!!")).toThrow();
  });
});

describe("validateBranchName", () => {
  const companyConvention = /^(feature|support)\/[a-z0-9]+(-[a-z0-9]+)*$/;

  it("accepts names that follow the convention", () => {
    expect(validateBranchName("support/taxas-de-dezembro", companyConvention)).toBeNull();
  });

  it("reports names that break the convention", () => {
    expect(validateBranchName("fix/taxas", companyConvention)).toEqual({
      kind: "does-not-match-pattern",
      pattern: companyConvention.source,
    });
  });

  it.each(["", "-x", "a..b", "a b", "a/.b", "a.lock", "a/", "x~1"])(
    "rejects invalid git ref %j",
    (name) => {
      expect(validateBranchName(name)).not.toBeNull();
    },
  );
});
