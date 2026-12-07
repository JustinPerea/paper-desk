import { test } from "node:test";
import assert from "node:assert/strict";
import { defaultGitHubAuth, type GitHubComment, type GitHubInboundContext, type GitHubUser } from "eve/channels/github";
import { JUSTIN_GITHUB_ID, justinOnlyComments } from "../agent/lib/comment-gate";
import { reactOnTurnStarted } from "../agent/lib/turn-started";

const justin: GitHubUser = { id: JUSTIN_GITHUB_ID, login: "JustinPerea", type: "User", htmlUrl: undefined, url: undefined };
const appBot = { id: 999, login: "paper-desk[bot]", type: "Bot" };
const strangerUser = { id: 1, login: "octocat", type: "User" };

interface CtxOptions {
  sender?: GitHubUser;
  owner?: string;
  repo?: string;
  fullName?: string;
  kind?: "issue" | "pull_request" | "review_thread";
  issueNumber?: number | null;
  pullRequestNumber?: number | null;
  opener?: { id: number; login: string; type: string } | null;
  throwOnRequest?: boolean;
  calls?: { method: string; path: string }[];
}

/** The inbound context eve builds for a comment; includes a mock github.request for issue/PR author lookup. */
function ctxFor(senderOrOpts: GitHubUser | CtxOptions): GitHubInboundContext {
  const opts: CtxOptions = "id" in senderOrOpts ? { sender: senderOrOpts } : senderOrOpts;
  const sender = opts.sender ?? justin;
  const owner = opts.owner ?? "JustinPerea";
  const repo = opts.repo ?? "paper-desk";
  const fullName = opts.fullName ?? `${owner}/${repo}`;
  const kind = opts.kind ?? "issue";
  const issueNumber = opts.issueNumber !== undefined ? opts.issueNumber : kind === "review_thread" ? null : 7;
  const pullRequestNumber = opts.pullRequestNumber !== undefined ? opts.pullRequestNumber : kind === "issue" ? null : 7;
  const opener = opts.opener === undefined ? appBot : opts.opener;
  const calls = opts.calls;
  return {
    conversation: { issueNumber, kind, pullRequestNumber },
    delivery: { event: kind === "review_thread" ? "pull_request_review_comment" : "issue_comment", id: "delivery-1" },
    github: {
      installationId: 42,
      repository: { fullName, id: 1, name: repo, owner, private: false },
      async request(input: { method: string; path: string }) {
        calls?.push({ method: input.method, path: input.path });
        if (opts.throwOnRequest) throw new Error("GitHub 500");
        return { ok: true, status: 200, body: opener ? { user: opener } : {} };
      },
    },
    repository: { fullName, id: 1, name: repo, owner, private: false },
    sender,
  } as unknown as GitHubInboundContext;
}

function comment(author: GitHubUser | undefined): GitHubComment {
  return { author, body: "@paper-desk read tonight's paper", id: 1, raw: {} } as unknown as GitHubComment;
}

test("Justin's comment starts a turn with the default GitHub auth", async () => {
  const calls: { method: string; path: string }[] = [];
  const ctx = ctxFor({ sender: justin, opener: appBot, calls });
  const result = await justinOnlyComments(ctx, comment(justin));
  assert.deepEqual(result, { auth: defaultGitHubAuth(ctx) });
  assert.equal(result?.auth?.principalId, `github:${JUSTIN_GITHUB_ID}`);
  assert.equal(result?.auth?.authenticator, "github-webhook");
  assert.deepEqual(calls, [{ method: "GET", path: "/repos/JustinPerea/paper-desk/issues/7" }]);
});

test("a stranger's comment, bot mention and all, starts nothing", async () => {
  const calls: { method: string; path: string }[] = [];
  const stranger: GitHubUser = { id: 1, login: "octocat", type: "User", htmlUrl: undefined, url: undefined };
  assert.equal(await justinOnlyComments(ctxFor({ sender: stranger, calls }), comment(stranger)), null);
  assert.equal(calls.length, 0);
});

test("a comment with no author starts nothing", async () => {
  const calls: { method: string; path: string }[] = [];
  assert.equal(await justinOnlyComments(ctxFor({ sender: justin, calls }), comment(undefined)), null);
  assert.equal(calls.length, 0);
});

test("a bot's comment starts nothing, including the App's own", async () => {
  const calls: { method: string; path: string }[] = [];
  const bot: GitHubUser = { id: 999, login: "paper-desk[bot]", type: "Bot", htmlUrl: undefined, url: undefined };
  assert.equal(await justinOnlyComments(ctxFor({ sender: bot, calls }), comment(bot)), null);
  assert.equal(calls.length, 0);
});

test("Justin's login on another account's id starts nothing (the gate keys on the id, not the login)", async () => {
  const calls: { method: string; path: string }[] = [];
  const spoof: GitHubUser = { id: JUSTIN_GITHUB_ID + 1, login: "JustinPerea", type: "User", htmlUrl: undefined, url: undefined };
  assert.equal(await justinOnlyComments(ctxFor({ sender: spoof, calls }), comment(spoof)), null);
  assert.equal(calls.length, 0);
});

test("lib/github.ts re-exports the same id", async () => {
  const github = await import("../agent/lib/github");
  assert.equal(github.JUSTIN_GITHUB_ID, JUSTIN_GITHUB_ID);
  assert.equal(github.JUSTIN_PRINCIPAL_ID, `github:${JUSTIN_GITHUB_ID}`);
});

test("F1: Justin commenting on another repository starts nothing and makes no GitHub API call", async () => {
  const calls: { method: string; path: string }[] = [];
  const otherRepo = ctxFor({ sender: justin, owner: "JustinPerea", repo: "other-repo", opener: appBot, calls });
  assert.equal(await justinOnlyComments(otherRepo, comment(justin)), null);
  assert.equal(calls.length, 0);

  const otherOwner = ctxFor({ sender: justin, owner: "stranger", repo: "paper-desk", opener: appBot, calls });
  assert.equal(await justinOnlyComments(otherOwner, comment(justin)), null);
  assert.equal(calls.length, 0);
});

test("F1: mismatched webhook sender id starts nothing even when comment author id is Justin", async () => {
  const calls: { method: string; path: string }[] = [];
  const stranger: GitHubUser = { id: 1, login: "octocat", type: "User", htmlUrl: undefined, url: undefined };
  assert.equal(await justinOnlyComments(ctxFor({ sender: stranger, opener: appBot, calls }), comment(justin)), null);
  assert.equal(calls.length, 0);
});

test("F1: Justin commenting on a stranger-opened issue or PR starts nothing", async () => {
  const issueCtx = ctxFor({ sender: justin, kind: "issue", opener: strangerUser });
  assert.equal(await justinOnlyComments(issueCtx, comment(justin)), null);

  const prCalls: { method: string; path: string }[] = [];
  const prCtx = ctxFor({ sender: justin, kind: "pull_request", opener: strangerUser, calls: prCalls });
  assert.equal(await justinOnlyComments(prCtx, comment(justin)), null);
  assert.deepEqual(prCalls, [{ method: "GET", path: "/repos/JustinPerea/paper-desk/pulls/7" }]);
});

test("F1: Justin's PR review comment is refused on a stranger's PR and admitted on a bot-opened PR", async () => {
  const strangerReview = ctxFor({ sender: justin, kind: "review_thread", pullRequestNumber: 12, opener: strangerUser });
  assert.equal(await justinOnlyComments(strangerReview, comment(justin)), null);

  const botCalls: { method: string; path: string }[] = [];
  const botReview = ctxFor({ sender: justin, kind: "review_thread", pullRequestNumber: 12, opener: appBot, calls: botCalls });
  const result = await justinOnlyComments(botReview, comment(justin));
  assert.deepEqual(result, { auth: defaultGitHubAuth(botReview) });
  assert.deepEqual(botCalls, [{ method: "GET", path: "/repos/JustinPerea/paper-desk/pulls/12" }]);
});

test("F1: Justin commenting on an issue opened by Justin himself starts nothing (must be opened by paper-desk[bot])", async () => {
  const ctx = ctxFor({ sender: justin, kind: "issue", opener: { id: JUSTIN_GITHUB_ID, login: "JustinPerea", type: "User" } });
  assert.equal(await justinOnlyComments(ctx, comment(justin)), null);
});

test("F1: non-Bot account with bot login is rejected and GitHub API failure fails closed", async () => {
  const nonBot = ctxFor({ sender: justin, opener: { id: 999, login: "paper-desk[bot]", type: "User" } });
  assert.equal(await justinOnlyComments(nonBot, comment(justin)), null);

  const failing = ctxFor({ sender: justin, throwOnRequest: true });
  assert.equal(await justinOnlyComments(failing, comment(justin)), null);

  const missingOpener = ctxFor({ sender: justin, opener: null });
  assert.equal(await justinOnlyComments(missingOpener, comment(justin)), null);
});

test("F1: the channel's turn.started handler reacts with eyes and never asks for the sandbox", async () => {
  const reactions: string[] = [];
  const ctx = {
    channel: { thread: { react: async (emoji: string) => void reactions.push(emoji) } },
    getSandbox: () => {
      throw new Error("the handler must not open the sandbox");
    },
  };
  await reactOnTurnStarted({ type: "turn.started" } as never, ctx as never);
  assert.deepEqual(reactions, ["eyes"]);

  // a failed reaction does not block the turn
  const failing = { ...ctx, channel: { thread: { react: async () => Promise.reject(new Error("403")) } } };
  await reactOnTurnStarted({ type: "turn.started" } as never, failing as never);
});
