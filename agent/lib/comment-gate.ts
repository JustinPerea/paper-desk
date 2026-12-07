import { defaultGitHubAuth, type GitHubComment, type GitHubInboundContext, type GitHubInboundResult } from "eve/channels/github";

export const OWNER = "JustinPerea";
export const REPO = "paper-desk";
/** The login GitHub gives this App. Night issues and PRs must be opened by it. */
export const APP_LOGIN = "paper-desk[bot]";
/** Justin's GitHub user id. The only account whose comments start a turn. */
export const JUSTIN_GITHUB_ID = 72950107;

function isTargetRepo(ctx: GitHubInboundContext): boolean {
  const repo = ctx.repository;
  if (!repo) return false;
  return (
    repo.owner.toLowerCase() === OWNER.toLowerCase() &&
    repo.name.toLowerCase() === REPO.toLowerCase() &&
    repo.fullName.toLowerCase() === `${OWNER}/${REPO}`.toLowerCase()
  );
}

function openerLookupPath(ctx: GitHubInboundContext): string | null {
  const conv = ctx.conversation;
  if (!conv) return null;
  if (conv.kind === "issue") {
    const n = conv.issueNumber;
    return typeof n === "number" && Number.isInteger(n) && n > 0 ? `/repos/${OWNER}/${REPO}/issues/${n}` : null;
  }
  if (conv.kind === "pull_request" || conv.kind === "review_thread") {
    const n = conv.pullRequestNumber;
    return typeof n === "number" && Number.isInteger(n) && n > 0 ? `/repos/${OWNER}/${REPO}/pulls/${n}` : null;
  }
  return null;
}

async function authorizeIfBotOpened(ctx: GitHubInboundContext, path: string): Promise<GitHubInboundResult> {
  try {
    const res = await ctx.github.request<{ user?: { login?: unknown; type?: unknown } }>({ method: "GET", path });
    if (res?.ok === false) return null;
    const user = res?.body && typeof res.body === "object" ? (res.body as { user?: { login?: unknown; type?: unknown } }).user : undefined;
    if (user?.login !== APP_LOGIN || user?.type !== "Bot") return null;
  } catch {
    return null;
  }
  return { auth: defaultGitHubAuth(ctx) };
}

/**
 * The GitHub channel's onComment gate. The repo is public, so the default gate (any comment containing the
 * bot token starts a turn) would let anyone spend Justin's model key and feed the agent text.
 *
 * Authorizes a turn only when:
 * 1. The webhook is for JustinPerea/paper-desk.
 * 2. Both the comment author id and the webhook sender id are Justin's (72950107).
 * 3. The issue or PR was opened by this App's own bot (paper-desk[bot], type Bot).
 *
 * eve's GitHub channel strips `payload.issue` and `payload.pull_request` before invoking `onComment`
 * (`comment.raw` holds only `payload.comment`), so step 3 queries GitHub through `ctx.github.request`
 * only after steps 1 and 2 pass (strangers and other repos return null synchronously with no API call).
 * It lives here, apart from lib/github.ts, so tests and the harness can import it without Vercel Connect.
 */
export function justinOnlyComments(ctx: GitHubInboundContext, comment: GitHubComment): GitHubInboundResult | Promise<GitHubInboundResult> {
  if (!isTargetRepo(ctx)) return null;
  if (comment.author?.id !== JUSTIN_GITHUB_ID || ctx.sender?.id !== JUSTIN_GITHUB_ID) return null;
  const path = openerLookupPath(ctx);
  if (!path || typeof ctx.github?.request !== "function") return null;
  return authorizeIfBotOpened(ctx, path);
}
