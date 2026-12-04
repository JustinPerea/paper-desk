import { defineAgent } from "eve";
import { anthropic } from "eve/models/anthropic";

/**
 * Render spike draft. Runs the night's render in its own Vercel Sandbox (sandbox/sandbox.ts): no parent sandbox, so no
 * GitHub App git auth, no default tools, and a deny-all network policy. Only read_night would call it (tool: false).
 */
export default defineAgent({
  description: "Render a night's video from its verified script in an isolated sandbox.",
  model: anthropic("claude-haiku-5-5"),
  tool: false,
  defaultTools: false,
  limits: {
    sessionUsage: ({ window }) => window.inputTokens - window.cacheReadTokens >= 30_000 || window.outputTokens >= 2_000,
  },
});
