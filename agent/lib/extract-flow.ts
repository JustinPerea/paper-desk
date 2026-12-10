import { z } from "zod";

/**
 * What crosses between extract_paper, the extractor's turn and extract_pdf. Workflow bodies import this module, so it
 * holds only zod schemas, constants and a prompt builder: no I/O, no Node built-ins.
 */

/** A versioned arXiv id, version 1 and up with no leading zero (extract-core.ts has the same pattern for the steps). */
export const ARXIV_VERSIONED_ID = /^\d{4}\.\d{4,5}v[1-9]\d*$/;

/** Why extract_pdf made no bundle. A code, never free text. */
export const EXTRACT_ERRORS = [
  "network_open",
  "abs_unavailable",
  "license_missing",
  "license_not_allowed",
  "pdf_unavailable",
  "pdf_too_large",
  "pdf_not_pdf",
  "pdf_unreadable",
  "pdf_too_long",
  "extraction_failed",
  "extraction_timeout",
  "verdict_fail",
  "bundle_rejected",
  "id_mismatch",
] as const;

/**
 * extract_pdf's result, and the extractor turn's structured output. extract_paper decides nothing on it: it reads the
 * bundle from the tag extract_pdf's code wrote, and uses this answer only to word a failure.
 */
export const ExtractResult = z.object({
  extracted: z.boolean(),
  verdict: z.enum(["PASS", "FAIL", "MISSING"]).nullable(),
  files: z.number().int().nullable(),
  error: z.enum(EXTRACT_ERRORS).nullable(),
});
export type ExtractResult = z.infer<typeof ExtractResult>;

export function extractPrompt(arxivId: string): string {
  return `Paper ${arxivId}. Call extract_pdf with arxiv_id "${arxivId}".`;
}

/** What gatePaper returns to extract_paper: the abs page's facts and the PDF's hash, or a refusal code. */
export type PaperGate =
  | {
      ok: true;
      license: { url: string; name: string };
      title: string | null;
      authors: string[];
      pdf_sha256: string;
      pdf_bytes: number;
    }
  | { ok: false; code: "abs_unavailable" | "license_missing" | "license_not_allowed" | "pdf_unavailable" | "pdf_too_large" | "pdf_not_pdf" };
