import { defineAgent } from "eve";
import { anthropic } from "eve/models/anthropic";

/**
 * Root agent. Models are direct Anthropic instances (Justin's own key, card #3479), never Gateway strings:
 * a model string routes through AI Gateway even when the parent uses a direct provider (eve 1.5.0 changelog).
 */
export default defineAgent({
  model: anthropic("claude-sonnet-5-5"),
  // No bash, file, web or agent tools. The sandbox adds the GitHub App's auth to outbound git, so a model
  // with bash could push to the repo outside publish_night's checks. The only tools are read_night and publish_night.
  defaultTools: false,
  limits: {
    // eve reports dollar cost only through AI Gateway, so on a direct key this cap counts tokens.
    // Sized to about $3 a night at list prices: the owner's per-night spend limit. eve counts every ctx.agent session
    // read_night starts (picker, reader, critic, scriptwriter) in the root's usage, so this is the cap on the whole
    // night and it is lower than the subagents' own caps summed. A night with the critic pass measured about 36k
    // output tokens before the scriptwriter, against the 60k here; when the cap trips, the session pauses and asks
    // on the night's issue. test/wiring.test.ts pins the two numbers so a change is deliberate.
    sessionUsage: ({ window }) =>
      window.inputTokens - window.cacheReadTokens >= 400_000 || window.outputTokens >= 60_000,
  },
});
