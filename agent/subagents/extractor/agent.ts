import { defineAgent } from "eve";
import { model, modelSettings } from "../../lib/models";

/**
 * Extracts one arXiv paper's PDF into a verified bundle in its own sandbox (sandbox/sandbox.ts): no parent sandbox, so
 * no GitHub App git auth, no default tools, no network. Only an authored workflow tool calls it (tool: false). The model
 * hop exists because eve gives a subagent's sandbox only to that subagent's own session; the turn is one tool call.
 */
export default defineAgent({
  description: "Extract one arXiv paper's PDF into a verified Markdown bundle in an isolated sandbox.",
  model: model("haiku"),
  ...modelSettings,
  tool: false,
  defaultTools: false,
  limits: {
    // One tool call and a copied answer. The root's cap covers every subagent's cap plus 50k of its own
    // (test/wiring.test.ts), and the night's subagents already take 930k of its 1,000k, so this one gets 20k.
    sessionUsage: ({ window }) => window.inputTokens - window.cacheReadTokens >= 20_000 || window.outputTokens >= 2_000,
  },
});
