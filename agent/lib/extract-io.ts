import * as cheerio from "cheerio";
import { parseAbsMeta } from "../../lib/arxiv-html";
import { licenseFromAbsHtml } from "../../lib/reader";
import { cleanText, LIMITS } from "../../lib/sanitize";
import { fetchBoundedBytes, fetchBoundedText, MAX_ARXIV_HTML_BYTES, ResponseTooLargeError } from "./fetch";
import { USER_AGENT } from "./night-io";
import { sha256 } from "./video-io";

/** arXiv reads for a paper extraction. Plain helpers: only step bodies call them, never a workflow body. */

export const MAX_PDF_BYTES = 50 * 1024 * 1024;
export const PDF_TIMEOUT_MS = 60_000;
const MAX_REDIRECTS = 3;

export const absUrl = (id: string) => `https://arxiv.org/abs/${id}`;
export const pdfUrl = (id: string) => `https://arxiv.org/pdf/${id}`;

/**
 * The abs page of exactly this version: its licence link, title and authors. Null when arXiv doesn't serve it: a
 * status other than 200, a redirect (not followed, so the page read is the one this id names), a page over the size
 * cap, a timeout or a network error.
 */
export async function readAbs(id: string): Promise<{ license: string | null; title: string | null; authors: string[] } | null> {
  let abs: { status: number; text: string };
  try {
    abs = await fetchBoundedText(absUrl(id), {
      headers: { "user-agent": USER_AGENT },
      maxBytes: MAX_ARXIV_HTML_BYTES,
      redirect: "manual",
      onlyReadStatus: 200,
    });
  } catch {
    return null;
  }
  if (abs.status !== 200) return null;
  const $ = cheerio.load(abs.text);
  const title = cleanText($('meta[name="citation_title"]').first().attr("content") ?? null, LIMITS.title);
  return { license: licenseFromAbsHtml(abs.text), title, authors: parseAbsMeta(abs.text).authors };
}

export type PdfFetch =
  | { ok: true; bytes: Uint8Array; sha256: string }
  | { ok: false; code: "pdf_unavailable" | "pdf_too_large" | "pdf_not_pdf" };

/**
 * Where a PDF redirect may go: https://arxiv.org/pdf/<this id>, with or without ".pdf", and nothing else in the URL. So
 * a redirect can't swap in another paper or another version.
 */
export function isPdfRedirect(next: URL, id: string): boolean {
  if (next.protocol !== "https:" || next.host !== "arxiv.org" || next.username || next.password || next.search || next.hash) return false;
  return next.pathname === `/pdf/${id}` || next.pathname === `/pdf/${id}.pdf`;
}

/**
 * The PDF of exactly this version, from arxiv.org only: redirects are followed by hand and only to this paper's own
 * /pdf/ path, each response is capped at MAX_PDF_BYTES and each request, body included, at PDF_TIMEOUT_MS, and the
 * bytes must start with %PDF-. A timeout or network error is pdf_unavailable.
 */
export async function fetchArxivPdf(id: string): Promise<PdfFetch> {
  let url = pdfUrl(id);
  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    let res: Awaited<ReturnType<typeof fetchBoundedBytes>>;
    try {
      res = await fetchBoundedBytes(url, {
        headers: { "user-agent": USER_AGENT },
        maxBytes: MAX_PDF_BYTES,
        timeoutMs: PDF_TIMEOUT_MS,
        redirect: "manual",
        onlyReadStatus: 200,
      });
    } catch (e) {
      return { ok: false, code: e instanceof ResponseTooLargeError ? "pdf_too_large" : "pdf_unavailable" };
    }
    if (res.status >= 300 && res.status < 400 && res.location) {
      let next: URL;
      try {
        next = new URL(res.location, url);
      } catch {
        return { ok: false, code: "pdf_unavailable" };
      }
      if (!isPdfRedirect(next, id)) return { ok: false, code: "pdf_unavailable" };
      url = next.toString();
      continue;
    }
    if (res.status !== 200) return { ok: false, code: "pdf_unavailable" };
    if (!isPdf(res.bytes)) return { ok: false, code: "pdf_not_pdf" };
    return { ok: true, bytes: res.bytes, sha256: sha256(res.bytes) };
  }
  return { ok: false, code: "pdf_unavailable" };
}

const PDF_MAGIC = [0x25, 0x50, 0x44, 0x46, 0x2d]; // %PDF-
export const isPdf = (b: Uint8Array) => b.length > PDF_MAGIC.length && PDF_MAGIC.every((c, i) => b[i] === c);
