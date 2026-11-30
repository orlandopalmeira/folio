/** Longest slug Folio generates, so branch names stay readable and valid everywhere. */
export const MAX_SLUG_LENGTH = 60;

/**
 * Turns a human title ("Taxas de Dezembro!") into a safe branch name
 * ("taxas-de-dezembro"): lowercase, words separated by dashes. Accents on
 * Latin letters are dropped ("é" → "e"); letters of other scripts are kept
 * ("Отчёт за май" → "отчёт-за-май"), so every title with letters gives a name.
 */
export function slugify(title: string): string {
  const slug = title
    .normalize("NFD")
    // Drop combining marks after a Latin letter only (é → e); in other scripts
    // they're part of the letter (й, ё…), so they're recombined below.
    .replace(/([A-Za-z])[\u0300-\u036f]+/g, "$1")
    .normalize("NFC")
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, "-")
    .replace(/^-+|-+$/g, "");
  if (slug.length <= MAX_SLUG_LENGTH) return slug;
  // Cut at a word boundary when there is one reasonably close.
  const cut = slug.slice(0, MAX_SLUG_LENGTH);
  const dash = cut.lastIndexOf("-");
  return (dash > MAX_SLUG_LENGTH / 2 ? cut.slice(0, dash) : cut).replace(/-+$/, "");
}

export function buildBranchName(title: string, prefix = ""): string {
  const slug = slugify(title);
  if (slug.length === 0) {
    throw new Error("A draft title must contain at least one letter or number.");
  }
  return `${prefix}${slug}`;
}

export type BranchNameProblem =
  | { kind: "empty" }
  | { kind: "invalid-git-ref" }
  | { kind: "does-not-match-pattern"; pattern: string };

/**
 * Checks a branch name against git's ref rules and, optionally, a naming
 * convention (for example one read from the repository's GitHub rulesets).
 */
export function validateBranchName(name: string, pattern?: RegExp): BranchNameProblem | null {
  if (name.length === 0) return { kind: "empty" };
  if (!isValidGitBranchName(name)) return { kind: "invalid-git-ref" };
  if (pattern && !pattern.test(name)) {
    return { kind: "does-not-match-pattern", pattern: pattern.source };
  }
  return null;
}

/** A conservative subset of `git check-ref-format --branch`. */
function isValidGitBranchName(name: string): boolean {
  if (name.startsWith("-") || name.startsWith("/") || name.endsWith("/")) return false;
  if (name.endsWith(".") || name.endsWith(".lock")) return false;
  if (name.includes("..") || name.includes("//") || name.includes("@{")) return false;
  if (name === "@") return false;
  // Control characters, space, ~ ^ : ? * [ and backslash are not allowed.
  if (/[\x00-\x20\x7f~^:?*[\\]/.test(name)) return false;
  return name.split("/").every((part) => part.length > 0 && !part.startsWith("."));
}
