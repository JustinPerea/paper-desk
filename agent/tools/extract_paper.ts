import { defineWorkflowTool } from "eve/tools";
import { z } from "zod";
import { ARXIV_VERSIONED_ID, ExtractResult, extractPrompt } from "../lib/extract-flow";
import { checkExtractRunner, dropBundleTags, gatePaper, openPaperPr } from "../lib/extract-steps";

const GATE_TEXT = {
  abs_unavailable: "arXiv doesn't serve the abstract page for that version",
  license_missing: "its abstract page names no licence",
  license_not_allowed: "its licence is not CC BY 4.0 or CC0 1.0",
  pdf_unavailable: "arXiv doesn't serve its PDF",
  pdf_too_large: "its PDF is over the size cap",
  pdf_not_pdf: "arXiv's response for its PDF is not a PDF",
} as const;

/**
 * Why there is no bundle for the PDF the root read, worded from the extractor's turn. The answer only explains a
 * failure; it decides nothing. bundle_missing: the turn reported no error, yet no bundle is tagged for this PDF.
 */
function turnFailure(turn: { status: string; data?: unknown }): string {
  if (turn.status !== "completed" || !turn.data) return `the extractor's turn ended ${turn.status}`;
  const out = ExtractResult.safeParse(turn.data);
  if (!out.success) return "the extractor's answer was malformed";
  return `the extraction stopped (${out.data.error ?? "bundle_missing"})`;
}

/**
 * One paper, by versioned arXiv id: the licence gate and the PDF's hash (the root's own reads), one extractor turn that
 * runs the harness in the extractor's sandbox and uploads a PASS bundle under a tag named from the id and that hash,
 * then the root's check of the tagged bundle and a PR adding papers/<id>/ with ATTRIBUTION.md. The PR is never merged
 * here. Everything the root model sees is built from counts and codes, never paper text.
 */
export default defineWorkflowTool({
  description:
    "Extract the arXiv paper Justin names by versioned id (for example 2611.33791v1) into a verified Markdown bundle and open a pull request adding it under papers/. Only CC BY 4.0 and CC0 1.0 papers. Returns the PR number, its link and a summary built from counts.",
  inputSchema: z.object({
    arxiv_id: z.string().regex(ARXIV_VERSIONED_ID).describe("A versioned arXiv id, for example 2611.33791v1."),
  }),
  async execute({ arxiv_id }, ctx) {
    "use workflow";
    await checkExtractRunner(ctx.session.auth.current);
    const none = (why: string) => ({ pr: null, url: null, summary: `No bundle for ${arxiv_id}: ${why}.` });
    const gate = await gatePaper(arxiv_id);
    if (!gate.ok) return none(GATE_TEXT[gate.code]);
    // A tag an earlier run left must not stand in for this run's bundle.
    await dropBundleTags(arxiv_id);
    try {
      const turn = await (await ctx.agent("extractor").send(extractPrompt(arxiv_id), { outputSchema: ExtractResult, signal: ctx.abortSignal })).result();
      // A new message on the thread, or a cancel, aborts the call: nothing is published after that.
      if (ctx.abortSignal?.aborted) return { pr: null, url: null, summary: `Stopped before opening a PR for ${arxiv_id} (aborted).` };
      // The PR step reads the bundle from its tag, whatever the turn answered.
      const pr = await openPaperPr(arxiv_id, gate);
      if (!pr.ok) return none(pr.code === "bundle_missing" ? turnFailure(turn) : `the bundle failed the check before the PR (${pr.code})`);
      return {
        pr: pr.number,
        url: pr.url,
        summary:
          `Opened PR #${pr.number} adding papers/${arxiv_id}/: ${pr.files} files, ${gate.license.name}. ` +
          `${pr.empty_parts} empty table parts are flagged in ATTRIBUTION.md and ${pr.omitted_crops} image crops were left out. ` +
          (pr.hidden_text_files ? `${pr.hidden_text_files} files have text a rendered view doesn't show, listed in ATTRIBUTION.md. ` : "") +
          "It needs a review and a manual merge.",
      };
    } finally {
      // Every bundle tag goes (no id: every paper's), this paper's and any other the turn uploaded. A failure here is
      // logged, not thrown, so a PR that already opened is still reported; the next run's cleanup removes a tag left.
      try {
        await dropBundleTags();
      } catch (e) {
        console.warn(`extract_paper ${arxiv_id}: removing bundle tags failed, so a tag may be left: ${e instanceof Error ? e.message : String(e)}`);
      }
    }
  },
});
