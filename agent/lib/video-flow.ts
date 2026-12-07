import type { WorkflowToolContext } from "eve/tools";
import { z } from "zod";
import { VIDEO } from "./video-config";
import { commitNightVideo, settledNightHead } from "./video-steps";

/**
 * The night video, as read_night runs it after the PR is open: one renderer turn, which calls render_video, then
 * read_night's own step that checks the blob and commits it. Runs inside a workflow body, so it imports only zod,
 * the config, types and steps. Nothing here can fail the night: a video that doesn't render or doesn't pass its
 * check leaves the PR as it was, and the summary says so with a code.
 */

export const RENDER_ERRORS = [
  "inputs_missing",
  "network_open",
  "render_failed",
  "video_too_large",
  "video_not_mp4",
  "video_length_out_of_range",
  "video_not_from_this_script",
] as const;

/** render_video's result, and the renderer turn's structured output. The error is a code, never free text. */
export const RenderResult = z.object({
  rendered: z.boolean(),
  blob_sha: z.string().nullable().describe("The git blob sha render_video returned, unchanged."),
  bytes: z.number().int().nullable(),
  seconds: z.number().nullable(),
  narrated: z.boolean(),
  error: z.enum(RENDER_ERRORS).nullable(),
});
export type RenderResult = z.infer<typeof RenderResult>;

export function renderPrompt(date: string, headSha: string): string {
  return `Night ${date}, commit ${headSha}. Call render_video with date "${date}" and head_sha "${headSha}".`;
}

type Ctx = Pick<WorkflowToolContext, "agent" | "abortSignal">;

export async function addNightVideo(ctx: Ctx, date: string, pr: { number: number; head_sha: string }): Promise<{ head_sha: string; note: string }> {
  const unchanged = (note: string) => ({ head_sha: pr.head_sha, note });
  if (!VIDEO.enabled) return unchanged("");
  let blobSha: string | null = null;
  try {
    const turn = await (await ctx.agent("renderer").send(renderPrompt(date, pr.head_sha), { outputSchema: RenderResult, signal: ctx.abortSignal })).result();
    if (turn.status !== "completed" || !turn.data) return unchanged(` The video didn't render (renderer ${turn.status}).`);
    const out = RenderResult.safeParse(turn.data);
    if (!out.success) return unchanged(" The video didn't render (renderer output malformed).");
    if (!out.data.rendered || !out.data.blob_sha) return unchanged(` The video didn't render (${out.data.error ?? "no blob"}).`);
    blobSha = out.data.blob_sha;
    const committed = await commitNightVideo(date, pr.number, pr.head_sha, out.data.blob_sha, out.data.narrated);
    if (!committed.ok) return unchanged(` The video failed its check (${committed.codes.join(", ")}), so it isn't in the PR.`);
    return { head_sha: committed.head_sha, note: ` The video (${committed.seconds} s) is in the PR.` };
  } catch (e) {
    if (ctx.abortSignal?.aborted) throw e;
    // Something threw. If the branch already moved to this video's commit, the PR head is that commit, not pr.head_sha.
    if (blobSha) {
      const head = await settledNightHead(date, pr.head_sha, blobSha).catch(() => pr.head_sha);
      if (head !== pr.head_sha) return { head_sha: head, note: " The video is in the PR, though a later step failed." };
    }
    return unchanged(" The video step failed, so the PR has no video.");
  }
}
