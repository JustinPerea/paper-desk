import { defineWorkflowTool } from "eve/tools";
import { z } from "zod";
import { ARXIV_VERSIONED_ID, type ExtractResult } from "../../../lib/extract-flow";
import { runExtraction, stagePaper, uploadBundle } from "../../../lib/extract-steps";

/**
 * The extractor's only tool. Its body runs on the eve server: it fetches the paper's PDF and writes it into this
 * subagent's sandbox (no network, no credentials), runs the harness there under a time limit in its own step, reads a
 * PASS bundle back and uploads it as git blobs, one tree and the bundle's tag. extract_paper finds the bundle by that
 * tag, checks it and opens the PR. Returns codes and counts only.
 */
export default defineWorkflowTool({
  description: "Extract one arXiv paper's PDF into a verified Markdown bundle and upload it. Returns whether it was uploaded, or an error code.",
  inputSchema: z.object({
    arxiv_id: z.string().regex(ARXIV_VERSIONED_ID),
  }),
  async execute({ arxiv_id }, ctx): Promise<ExtractResult> {
    "use workflow";
    const staged = await stagePaper(ctx, arxiv_id);
    if (!staged.ok) return { extracted: false, verdict: null, files: null, error: staged.code };
    const run = await runExtraction(ctx, arxiv_id, staged.pdf_sha256);
    if (run.timed_out) return { extracted: false, verdict: null, files: null, error: "extraction_timeout" };
    // Only a PASS report from a run that exited 0: `run` exits non-zero for FAIL and for a crashed stage.
    if (run.verdict !== "PASS" || run.exit_code !== 0)
      return { extracted: false, verdict: run.verdict, files: null, error: run.verdict === "FAIL" ? "verdict_fail" : "extraction_failed" };
    return await uploadBundle(ctx, arxiv_id, { sha256: staged.pdf_sha256, bytes: staged.pdf_bytes }, run);
  },
});
