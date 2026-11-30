import { describe, expect, it } from "vitest";
import { GitHub, GitHubError, parseGitHubRemote, summarizeReviews, type FetchLike } from "../src/index.js";

describe("parseGitHubRemote", () => {
  it.each([
    ["https://github.com/example-org/fees.git", "example-org", "fees"],
    ["https://github.com/example-org/fees", "example-org", "fees"],
    ["https://ana@github.com/example-org/fees.git", "example-org", "fees"],
    ["git@github.com:example-org/fees.git", "example-org", "fees"],
    ["ssh://git@github.com/example-org/fees.data.git", "example-org", "fees.data"],
    ["ssh://git@ssh.github.com:443/example-org/fees.git", "example-org", "fees"],
    ["ssh://git@github.com:22/example-org/fees.git", "example-org", "fees"],
  ])("reads %s", (url, owner, repo) => {
    expect(parseGitHubRemote(url)).toEqual({ owner, repo });
  });

  it("ignores other hosts", () => {
    expect(parseGitHubRemote("https://gitlab.com/example-org/fees.git")).toBeNull();
  });
});

describe("summarizeReviews", () => {
  const review = (login: string, state: string) => ({ user: { login }, state });

  it("uses each reviewer's latest decision", () => {
    expect(summarizeReviews([review("rita", "CHANGES_REQUESTED"), review("rita", "APPROVED")])).toBe("approved");
    expect(summarizeReviews([review("rita", "APPROVED"), review("rui", "CHANGES_REQUESTED")])).toBe(
      "changes-requested",
    );
    expect(summarizeReviews([review("rita", "COMMENTED")])).toBe("waiting");
  });
});

/** A fake GitHub that records requests and answers by method + path. */
function fakeFetch(routes: Record<string, unknown>, calls: { method: string; path: string; body?: unknown }[]) {
  const fetch: FetchLike = async (url, init) => {
    const path = url.replace("https://api.github.com", "");
    calls.push({ method: init.method, path, ...(init.body ? { body: JSON.parse(init.body) } : {}) });
    const key = `${init.method} ${path.split("?")[0]}`;
    if (!(key in routes)) {
      return { ok: false, status: 404, json: async () => ({ message: "Not Found" }), text: async () => "" };
    }
    const value = routes[key];
    if (value instanceof GitHubError) {
      return { ok: false, status: value.status, json: async () => ({ message: value.message }), text: async () => "" };
    }
    return { ok: true, status: 200, json: async () => value, text: async () => "" };
  };
  return fetch;
}

const pull = {
  number: 7,
  html_url: "https://github.com/example-org/fees/pull/7",
  title: "December fees",
  state: "open",
  draft: false,
  merged_at: null,
  requested_reviewers: [{ login: "rita" }],
  head: { sha: "abc", ref: "feature/december-fees" },
};
const repo = { owner: "example-org", repo: "fees" };

describe("GitHub", () => {
  it("creates a pull request and asks the chosen reviewers", async () => {
    const calls: { method: string; path: string; body?: unknown }[] = [];
    const github = new GitHub(
      "token",
      fakeFetch(
        {
          "POST /repos/example-org/fees/pulls": pull,
          "POST /repos/example-org/fees/pulls/7/requested_reviewers": {},
          "GET /repos/example-org/fees/pulls/7/reviews": [],
        },
        calls,
      ),
    );

    const pr = await github.createPullRequest(repo, {
      title: "December fees",
      body: "EUR to 1.6",
      head: "feature/december-fees",
      base: "main",
      reviewers: ["rita"],
    });

    expect(pr).toEqual({
      number: 7,
      url: "https://github.com/example-org/fees/pull/7",
      title: "December fees",
      state: "open",
      draft: false,
      review: "waiting",
      requestedReviewers: ["rita"],
      headSha: "abc",
    });
    expect(calls[0]).toEqual({
      method: "POST",
      path: "/repos/example-org/fees/pulls",
      body: { title: "December fees", body: "EUR to 1.6", head: "feature/december-fees", base: "main" },
    });
    expect(calls[1]).toMatchObject({ path: "/repos/example-org/fees/pulls/7/requested_reviewers", body: { reviewers: ["rita"] } });
  });

  it("finds the pull request of a branch, with its review state", async () => {
    const calls: { method: string; path: string }[] = [];
    const github = new GitHub(
      "token",
      fakeFetch(
        {
          "GET /repos/example-org/fees/pulls": [{ ...pull, state: "closed", merged_at: "2026-11-28T10:00:00Z" }],
          "GET /repos/example-org/fees/pulls/7/reviews": [{ user: { login: "rita" }, state: "APPROVED" }],
        },
        calls,
      ),
    );

    expect(await github.findPullRequest(repo, "feature/december-fees")).toMatchObject({
      state: "merged",
      review: "approved",
    });
    expect(calls[0]!.path).toContain("head=example-org%3Afeature%2Fdecember-fees");
  });

  it("returns null when the branch has no pull request", async () => {
    const github = new GitHub("token", fakeFetch({ "GET /repos/example-org/fees/pulls": [] }, []));
    expect(await github.findPullRequest(repo, "feature/x")).toBeNull();
  });

  it("explains GitHub's errors", async () => {
    const github = new GitHub(
      "token",
      fakeFetch({ "POST /repos/example-org/fees/pulls": new GitHubError(422, "Validation Failed") }, []),
    );
    await expect(
      github.createPullRequest(repo, { title: "x", body: "", head: "a", base: "main" }),
    ).rejects.toMatchObject({ status: 422, message: "Validation Failed" });
  });

  it("says when GitHub refused a reviewer, instead of pretending they were asked", async () => {
    const github = new GitHub(
      "token",
      fakeFetch(
        {
          "POST /repos/example-org/fees/pulls": pull,
          "POST /repos/example-org/fees/pulls/7/requested_reviewers": new GitHubError(422, "Reviews may only be requested from collaborators"),
          "GET /repos/example-org/fees/pulls/7/reviews": [],
        },
        [],
      ),
    );
    const pr = await github.createPullRequest(repo, { title: "x", body: "", head: "a", base: "main", reviewers: ["ghost"] });
    expect(pr.number).toBe(7);
    expect(pr.reviewerProblem).toContain("collaborators");
  });

  it("lists every page of possible reviewers", async () => {
    const page = (from: number, n: number) => Array.from({ length: n }, (_, i) => ({ login: `user${from + i}` }));
    let calls = 0;
    const fetch: FetchLike = async (url) => {
      calls++;
      const n = Number(/[?&]page=(\d+)/.exec(url)?.[1]);
      const body = n === 1 ? page(0, 100) : n === 2 ? page(100, 30) : [];
      return { ok: true, status: 200, json: async () => body, text: async () => "" };
    };
    const people = await new GitHub("token", fetch).reviewers(repo);
    expect(people).toHaveLength(130);
    expect(calls).toBe(2);
  });
});
