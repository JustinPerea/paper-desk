import { defineAgent } from "eve";
import { model, modelSettings } from "./lib/models";

/**
 * Root agent. Every agent's model comes from lib/models.ts: an OpenRouter or direct Anthropic instance, never a
 * Gateway string, since a model string routes through AI Gateway even when the parent uses a direct provider
 * (eve 1.5.0 changelog).
 */
export default defineAgent({
  model: model("sonnet"),
  ...modelSettings,
  // No bash, file, web or agent tools. The sandbox adds the GitHub App's auth to outbound git, so a model
  // with bash could push to the repo outside publish_night's checks. The only tools are read_night and publish_night.
  defaultTools: false,
  limits: {
    // eve reports dollar cost only through AI Gateway, so on a direct key this cap counts tokens.
    // Sized to the owner's per-night spend limit of $8 (raised from $3 on 2026-11-30, with the critic pass on).
    // 1,000k new input and 125k output cost at most $7.50 at list prices if every token were Opus 5.5 and every
    // input token a 5-minute cache write ($5 and $20 per million). Cache reads are not counted ($0.20 per million).
    // eve counts every ctx.agent session read_night starts (picker, reader, critic, scriptwriter) in the root's
    // usage, so this is the cap on the whole night. It is the subagents' own caps summed (900k / 110k) plus room for
    // the root's turns, so a subagent stops at its own cap before the night does. A night with the critic pass
    // measured about 36k output tokens before the scriptwriter. When the cap trips, the session pauses and asks on
    // the night's issue. test/wiring.test.ts pins the two numbers, the sum and the dollar bound.
    sessionUsage: ({ window }) =>
      window.inputTokens - window.cacheReadTokens >= 1_000_000 || window.outputTokens >= 125_000,
  },
});
