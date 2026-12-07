import { defineWorkflowTool } from "eve/tools";
import { z } from "zod";
import { VIDEO } from "../../../lib/video-config";
import type { RenderResult } from "../../../lib/video-flow";
import { narrateNight, renderNight, stageNight, uploadVideo } from "../../../lib/video-steps";

/**
 * The renderer's only tool. Its body runs on the eve server: it copies the night's files at head_sha into this
 * subagent's sandbox (no network, no credentials), narrates and renders there in separate steps, reads the MP4 back,
 * checks it and uploads it as a git blob. read_night commits the blob. Returns codes, sizes and the blob sha only.
 */
export default defineWorkflowTool({
  description: "Render the night's video from its script.json at a commit and upload it. Returns the blob sha or an error code.",
  inputSchema: z.object({
    date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
    head_sha: z.string().regex(/^[0-9a-f]{40}$/),
  }),
  async execute({ date, head_sha }, ctx): Promise<RenderResult> {
    "use workflow";
    const staged = await stageNight(ctx, date, head_sha);
    if (staged.networkOpen) return { rendered: false, blob_sha: null, bytes: null, seconds: null, narrated: false, error: "network_open" };
    if (!staged.scriptSha256) return { rendered: false, blob_sha: null, bytes: null, seconds: null, narrated: false, error: "inputs_missing" };
    const narrated = VIDEO.narration === "kokoro" ? await narrateNight(ctx, date) : false;
    if (!(await renderNight(ctx, date, staged.scriptSha256, narrated)))
      return { rendered: false, blob_sha: null, bytes: null, seconds: null, narrated, error: "render_failed" };
    return await uploadVideo(ctx, date, staged.scriptSha256, narrated);
  },
});
