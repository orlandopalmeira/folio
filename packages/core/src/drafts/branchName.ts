/**
 * Turns a human title ("Taxas de Dezembro!") into a safe branch name
 * ("taxas-de-dezembro"): lowercase, no accents, words separated by dashes.
 */
export function slugify(title: string): string {
  return title
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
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
