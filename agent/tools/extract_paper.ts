import { defineWorkflowTool } from "eve/tools";
import { z } from "zod";
import { ARXIV_VERSIONED_ID, ExtractResult, extractPrompt } from "../lib/extract-flow";
import { checkExtractRunner, gatePaper, openPaperPr } from "../lib/extract-steps";

const GATE_TEXT = {
  abs_unavailable: "arXiv doesn't serve the abstract page for that version",
  license_missing: "its abstract page names no licence",
  license_not_allowed: "its licence is not CC BY 4.0 or CC0 1.0",
  pdf_unavailable: "arXiv doesn't serve its PDF",
  pdf_too_large: "its PDF is over the size cap",
  pdf_not_pdf: "arXiv's response for its PDF is not a PDF",
} as const;

/**
 * One paper, by versioned arXiv id: the licence gate and the PDF's hash (the root's own reads), one extractor turn that
 * runs the harness in the extractor's sandbox and uploads a PASS bundle as a git tree, then the root's check of that
 * tree and a PR adding papers/<id>/ with ATTRIBUTION.md. The PR is never merged here.
 * Everything the root model sees is built from counts and codes, never paper text.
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
    const turn = await (await ctx.agent("extractor").send(extractPrompt(arxiv_id), { outputSchema: ExtractResult, signal: ctx.abortSignal })).result();
    if (turn.status !== "completed" || !turn.data) return none(`the extractor's turn ended ${turn.status}`);
    const out = ExtractResult.safeParse(turn.data);
    if (!out.success) return none("the extractor's answer was malformed");
    if (!out.data.extracted || !out.data.tree_sha) return none(`the extraction stopped (${out.data.error ?? "no tree"})`);
    const pr = await openPaperPr(arxiv_id, out.data.tree_sha, gate);
    if (!pr.ok) return none(`the bundle failed the check before the PR (${pr.code})`);
    return {
      pr: pr.number,
      url: pr.url,
      summary:
        `Opened PR #${pr.number} adding papers/${arxiv_id}/: ${pr.files} files, ${gate.license.name}. ` +
        `${pr.empty_parts} empty table parts are flagged in ATTRIBUTION.md and ${pr.omitted_crops} image crops were left out. ` +
        "It needs a review and a manual merge.",
    };
  },
});
