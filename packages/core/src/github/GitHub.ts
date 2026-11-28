/**
 * The small slice of GitHub's REST API Folio needs. Uses `fetch`, so it runs
 * in Node, browsers and VS Code alike; tests pass their own fetch.
 */

export interface GitHubRepo {
  owner: string;
  repo: string;
}

/** Reads owner and name from a github.com remote URL (HTTPS or SSH). */
export function parseGitHubRemote(url: string): GitHubRepo | null {
  const match =
    /^(?:https?:\/\/(?:[^@/]+@)?github\.com\/|(?:ssh:\/\/)?git@github\.com[:/])([^/]+)\/([^/]+?)(?:\.git)?\/?$/i.exec(
      url.trim(),
    );
  return match ? { owner: match[1]!, repo: match[2]! } : null;
}

export type ReviewState = "approved" | "changes-requested" | "waiting";

export interface PullRequest {
  number: number;
  url: string;
  title: string;
  state: "open" | "closed" | "merged";
  draft: boolean;
  /** Summary of the latest review of each reviewer. */
  review: ReviewState;
  /** People asked to review who haven't yet. */
  requestedReviewers: string[];
  headSha: string;
}

export interface Person {
  login: string;
}

export type FetchLike = (
  url: string,
  init: { method: string; headers: Record<string, string>; body?: string },
) => Promise<{ ok: boolean; status: number; json(): Promise<unknown>; text(): Promise<string> }>;

export class GitHubError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
    this.name = "GitHubError";
  }
}

interface ApiPull {
  number: number;
  html_url: string;
  title: string;
  state: "open" | "closed";
  draft?: boolean;
  merged_at: string | null;
  requested_reviewers?: { login: string }[];
  head: { sha: string; ref: string };
}

interface ApiReview {
  user: { login: string } | null;
  state: string;
}

export class GitHub {
  constructor(
    private readonly token: string,
    private readonly fetch: FetchLike = globalThis.fetch as unknown as FetchLike,
    private readonly api = "https://api.github.com",
  ) {}

  /** The most recent pull request whose head is `branch` (open ones first). */
  async findPullRequest({ owner, repo }: GitHubRepo, branch: string): Promise<PullRequest | null> {
    const query = `head=${encodeURIComponent(`${owner}:${branch}`)}&state=all&sort=created&direction=desc&per_page=10`;
    const pulls = await this.request<ApiPull[]>("GET", `/repos/${owner}/${repo}/pulls?${query}`);
    const pull = pulls.find((p) => p.state === "open") ?? pulls[0];
    return pull ? this.withReviews({ owner, repo }, pull) : null;
  }

  async createPullRequest(
    { owner, repo }: GitHubRepo,
    pr: { title: string; body: string; head: string; base: string; reviewers?: string[] },
  ): Promise<PullRequest> {
    const pull = await this.request<ApiPull>("POST", `/repos/${owner}/${repo}/pulls`, {
      title: pr.title,
      body: pr.body,
      head: pr.head,
      base: pr.base,
    });
    if (pr.reviewers && pr.reviewers.length > 0) {
      // Best effort: the PR exists either way, and GitHub may assign reviewers itself.
      await this.request("POST", `/repos/${owner}/${repo}/pulls/${pull.number}/requested_reviewers`, {
        reviewers: pr.reviewers,
      }).catch(() => undefined);
    }
    return this.withReviews({ owner, repo }, pull);
  }

  /** People who can be asked to review: those with access to the repository. */
  async reviewers({ owner, repo }: GitHubRepo, exclude?: string): Promise<Person[]> {
    const people = await this.request<{ login: string; type?: string }[]>(
      "GET",
      `/repos/${owner}/${repo}/assignees?per_page=100`,
    );
    return people
      .filter((p) => p.type !== "Bot" && p.login !== exclude)
      .map((p) => ({ login: p.login }));
  }

  async currentUser(): Promise<Person> {
    const user = await this.request<{ login: string }>("GET", "/user");
    return { login: user.login };
  }

  private async withReviews(repo: GitHubRepo, pull: ApiPull): Promise<PullRequest> {
    const reviews = await this.request<ApiReview[]>(
      "GET",
      `/repos/${repo.owner}/${repo.repo}/pulls/${pull.number}/reviews?per_page=100`,
    ).catch(() => []);
    return {
      number: pull.number,
      url: pull.html_url,
      title: pull.title,
      state: pull.merged_at ? "merged" : pull.state,
      draft: pull.draft ?? false,
      review: summarizeReviews(reviews),
      requestedReviewers: (pull.requested_reviewers ?? []).map((r) => r.login),
      headSha: pull.head.sha,
    };
  }

  private async request<T>(method: string, path: string, body?: unknown): Promise<T> {
    const response = await this.fetch(`${this.api}${path}`, {
      method,
      headers: {
        Accept: "application/vnd.github+json",
        Authorization: `Bearer ${this.token}`,
        "X-GitHub-Api-Version": "2022-11-28",
        ...(body === undefined ? {} : { "Content-Type": "application/json" }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    if (!response.ok) {
      let message = `GitHub answered ${response.status}`;
      try {
        const data = (await response.json()) as { message?: string; errors?: { message?: string }[] };
        const detail = data.errors?.map((e) => e.message).filter(Boolean).join("; ");
        message = detail ? `${data.message ?? message}: ${detail}` : (data.message ?? message);
      } catch {
        // Keep the generic message.
      }
      throw new GitHubError(response.status, message);
    }
    return (await response.json()) as T;
  }
}

/** Each reviewer's latest decision counts; one "changes requested" outweighs approvals. */
export function summarizeReviews(reviews: readonly ApiReview[]): ReviewState {
  const latest = new Map<string, string>();
  for (const review of reviews) {
    if (!review.user || !["APPROVED", "CHANGES_REQUESTED", "DISMISSED"].includes(review.state)) continue;
    latest.set(review.user.login, review.state);
  }
  const states = [...latest.values()];
  if (states.includes("CHANGES_REQUESTED")) return "changes-requested";
  if (states.includes("APPROVED")) return "approved";
  return "waiting";
}
