import { defineAgent } from "eve";
import { anthropic } from "eve/models/anthropic";

/**
 * The bench's coverage judge: marks each "must" item of a paper's reference list as covered, partly or missing in a
 * record. No tools, structured output only. Bench-only; production has no judge. Only the bench's tools call it.
 */
export default defineAgent({
  description: "Judge how well a paper record covers a reference list of the paper's central points.",
  model: anthropic("claude-sonnet-5-5"),
  tool: false,
  defaultTools: false,
  limits: {
    sessionUsage: ({ window }) => window.inputTokens - window.cacheReadTokens >= 150_000 || window.outputTokens >= 20_000,
  },
});
