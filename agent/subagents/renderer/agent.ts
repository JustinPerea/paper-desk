import { defineAgent } from "eve";
import { model, modelSettings } from "../../lib/models";
import { VIDEO } from "../../lib/video-config";

/**
 * Renders a night's video in its own sandbox (sandbox/sandbox.ts): no parent sandbox, so no GitHub App git auth, no
 * default tools, no network. Its one tool is render_video. Only read_night calls it (tool: false). The model hop
 * exists because eve gives a subagent's sandbox only to that subagent's own session; the turn is one tool call.
 */
export default defineAgent({
  description: "Render a night's video from its verified script in an isolated sandbox.",
  model: model(VIDEO.model),
  ...modelSettings,
  tool: false,
  defaultTools: false,
  limits: {
    sessionUsage: ({ window }) => window.inputTokens - window.cacheReadTokens >= 30_000 || window.outputTokens >= 2_000,
  },
});
