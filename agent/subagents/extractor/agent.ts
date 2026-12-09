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
    // One extract_pdf call and a copied answer. test/wiring.test.ts holds one extract_paper call, this turn included,
    // to $3.
    sessionUsage: ({ window }) => window.inputTokens - window.cacheReadTokens >= 20_000 || window.outputTokens >= 2_000,
  },
});
