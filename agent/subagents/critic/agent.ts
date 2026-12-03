import { defineAgent } from "eve";
import { anthropic } from "eve/models/anthropic";

/**
 * Reviews the reader's finalized record against the paper and lists what it leaves out or overstates. The paper
 * text (and the record written from it) is hostile data: the critic has no tools, returns structured output only,
 * and read_night sends its notes to the reader alone, sanitized and checked against the page's block ids. Only
 * read_night calls it (tool: false).
 */
export default defineAgent({
  description: "Review a paper record against the paper: points it leaves out and statements it overstates.",
  model: anthropic("claude-opus-5-5"),
  tool: false,
  defaultTools: false,
  limits: {
    sessionUsage: ({ window }) => window.inputTokens - window.cacheReadTokens >= 200_000 || window.outputTokens >= 20_000,
  },
});
