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
    // eve reports dollar cost only through AI Gateway, so on a direct key this cap counts tokens. eve counts every
    // ctx.agent session read_night starts (picker, reader, critic, scriptwriter) in the root's usage, so the cap is
    // the sum of their caps (900k new input, 110k output) plus room for the root's own turns; a smaller cap could
    // trip at the model call that should call publish_night. test/wiring.test.ts checks the sum. A night measured
    // $1.10 to $1.60; this cap allows about $8 at list prices before the night stops.
    sessionUsage: ({ window }) =>
      window.inputTokens - window.cacheReadTokens >= 1_000_000 || window.outputTokens >= 125_000,
  },
});
