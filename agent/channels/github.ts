import { githubChannel } from "eve/channels/github";
import { justinOnlyComments } from "../lib/comment-gate";
import { credentials } from "../lib/github";
import { reactOnTurnStarted } from "../lib/turn-started";

/**
 * Only Justin's comments on bot-opened issues/PRs in this repo start or continue a turn (see lib/comment-gate.ts,
 * which harness/github-gate also runs). Issues, PRs and CI events dispatch nothing (no onIssue, onPullRequest or CI hooks).
 *
 * `events["turn.started"]` is lib/turn-started.ts: the eyes reaction without eve's default sandbox checkout.
 */
export default githubChannel({
  credentials,
  onComment: justinOnlyComments,
  events: { "turn.started": reactOnTurnStarted },
});
