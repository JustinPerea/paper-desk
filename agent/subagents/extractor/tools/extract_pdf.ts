import { defineWorkflowTool } from "eve/tools";
import { z } from "zod";
import { ARXIV_VERSIONED_ID, type ExtractResult } from "../../../lib/extract-flow";
import { runExtraction, stagePaper, uploadBundle } from "../../../lib/extract-steps";

/**
 * The extractor's only tool. Its body runs on the eve server: it fetches the paper's PDF and writes it into this
 * subagent's sandbox (no network, no credentials), runs the harness there in its own step, reads a PASS bundle back and
 * uploads it as git blobs and one tree. extract_paper checks the tree and opens the PR. Returns codes, counts and the
 * tree sha only.
 */
export default defineWorkflowTool({
  description: "Extract one arXiv paper's PDF into a verified Markdown bundle and upload it. Returns a git tree sha or an error code.",
  inputSchema: z.object({
    arxiv_id: z.string().regex(ARXIV_VERSIONED_ID),
  }),
  async execute({ arxiv_id }, ctx): Promise<ExtractResult> {
    "use workflow";
    const staged = await stagePaper(ctx, arxiv_id);
    if (!staged.ok) return { extracted: false, tree_sha: null, verdict: null, files: null, error: staged.code };
    const run = await runExtraction(ctx, arxiv_id);
    if (run.verdict !== "PASS")
      return { extracted: false, tree_sha: null, verdict: run.verdict, files: null, error: run.verdict === "FAIL" ? "verdict_fail" : "extraction_failed" };
    return await uploadBundle(ctx, arxiv_id, { sha256: staged.pdf_sha256, bytes: staged.pdf_bytes });
  },
});
