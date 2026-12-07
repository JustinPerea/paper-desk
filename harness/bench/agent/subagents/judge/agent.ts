import { defineAgent } from "eve";
import { model, modelSettings } from "../../../../../agent/lib/models";

/**
 * The bench's coverage judge: marks every item of a paper's reference list (must and should) as covered, partly or
 * missing in a record. No tools, structured output only. Bench-only; production has no judge. Only the bench's tools call it.
 */
export default defineAgent({
  description: "Judge how well a paper record covers a reference list of the paper's central points.",
  model: model("sonnet"),
  ...modelSettings,
  tool: false,
  defaultTools: false,
  limits: {
    sessionUsage: ({ window }) => window.inputTokens - window.cacheReadTokens >= 150_000 || window.outputTokens >= 20_000,
  },
});
