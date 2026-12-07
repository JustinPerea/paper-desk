import * as cheerio from "cheerio";
import { parseArxivHtml } from "../../lib/arxiv-html";
import { licenseFromAbsHtml } from "../../lib/reader";
import { fetchBoundedText, MAX_ARXIV_HTML_BYTES, MAX_JSON_BYTES } from "./fetch";
import { gh, GitHubError, OWNER, REPO, repoPath } from "./github";
import type { PaperRef } from "./night-core";

/** Plain helpers for read_night's steps. Only step bodies call them, so the workflow bundle never loads this module. */

/** arXiv categories read each night, fetched in one RSS request (about 500 items, 1 MB). */
export const CATEGORIES = ["cs.AI", "cs.CL", "cs.LG", "cs.MA"];
export { MAX_CANDIDATES } from "./night-core";
export const USER_AGENT = `paper-desk (https://github.com/${OWNER}/${REPO})`;

export async function fetchText(url: string, maxBytes = MAX_ARXIV_HTML_BYTES): Promise<{ status: number; text: string }> {
  const res = await fetchBoundedText(url, {
    headers: { "user-agent": USER_AGENT },
    maxBytes,
    onlyReadStatus: 200,
  });
  return { status: res.status, text: res.text };
}

/**
 * Extracts the latest paper version from arXiv's structured /abs markup (the download links in `.full-text`
 * or the `.submission-history` entries), never from the paper's title or abstract text.
 */
export function versionFromAbsHtml(html: string, arxivId: string): string {
  const $ = cheerio.load(html);
  const escaped = arxivId.replace(/\./g, "\\.");
  const htmlHref = $(".full-text a#latexml-download-link[href]").first().attr("href")?.trim();
  if (htmlHref) {
    const m = new RegExp(`^(?:https://arxiv\\.org)?/html/${escaped}(v\\d+)$`).exec(htmlHref);
    if (m?.[1]) return m[1];
  }
  const pdfHref = $(".full-text a.download-pdf[href]").first().attr("href")?.trim();
  if (pdfHref) {
    const m = new RegExp(`^(?:https://arxiv\\.org)?/pdf/${escaped}(v\\d+)(?:\\.pdf)?$`).exec(pdfHref);
    if (m?.[1]) return m[1];
  }
  const history = $(".submission-history").first();
  if (history.length > 0) {
    let max = 0;
    history.find("strong, b").each((_, el) => {
      const m = /^\[v(\d+)\]$/.exec($(el).text().trim());
      if (m) max = Math.max(max, Number(m[1]));
    });
    if (max > 0) return `v${max}`;
  }
  return "v1";
}

/** arXiv ids already read: every merged night's record. Skips malformed files so one bad record can't break later nights. */
export async function alreadyRead(): Promise<Set<string>> {
  const ids = new Set<string>();
  let dirs: { name: string; type: string }[] = [];
  try {
    dirs = await gh<{ name: string; type: string }[]>("GET", repoPath("/contents/nights"));
  } catch (e) {
    if (!(e instanceof GitHubError && e.status === 404)) throw e;
  }
  for (const d of dirs.filter((x) => x.type === "dir")) {
    const r = await fetchText(
      `https://raw.githubusercontent.com/${OWNER}/${REPO}/main/nights/${encodeURIComponent(d.name)}/record.json`,
      MAX_JSON_BYTES,
    );
    if (r.status !== 200) continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(r.text);
    } catch {
      continue;
    }
    const id =
      typeof parsed === "object" && parsed !== null
        ? (parsed as { paper?: { arxiv_id?: unknown } }).paper?.arxiv_id
        : undefined;
    if (typeof id === "string" && id) ids.add(id);
  }
  return ids;
}

/**
 * The abs page gives the current version, the license, the author names and (when the HTML has no abstract block) the
 * abstract; the HTML page gives the text. Null when there's no HTML.
 */
export async function loadPaper(arxivId: string) {
  const abs = await fetchText(`https://arxiv.org/abs/${arxivId}`);
  if (abs.status !== 200) return null;
  const version = versionFromAbsHtml(abs.text, arxivId);
  const html = await fetchText(`https://arxiv.org/html/${arxivId}${version}`);
  if (html.status !== 200) return null;
  // The unversioned page names the latest version. Names, abstract and license are read from the page of the version
  // whose HTML is parsed, so a later version cannot change them under the record.
  const absV = await fetchText(`https://arxiv.org/abs/${arxivId}${version}`);
  if (absV.status !== 200) return null;
  const parsed = parseArxivHtml(html.text, { arxivId, version, absHtml: absV.text });
  return { parsed, license: licenseFromAbsHtml(absV.text), version };
}

/** Re-parses the same version, so checks run against the page, not against anything the model saw or said. */
export async function parsedFor(ref: PaperRef) {
  const html = await fetchText(`https://arxiv.org/html/${ref.arxiv_id}${ref.version}`);
  if (html.status !== 200) throw new Error(`arXiv HTML ${ref.arxiv_id}${ref.version} -> ${html.status}`);
  const abs = await fetchText(`https://arxiv.org/abs/${ref.arxiv_id}${ref.version}`);
  if (abs.status !== 200) throw new Error(`arXiv abs ${ref.arxiv_id}${ref.version} -> ${abs.status}`);
  return parseArxivHtml(html.text, { arxivId: ref.arxiv_id, version: ref.version, absHtml: abs.text });
}

/** The clock the date checks read. Tests replace it with `setClock`; production never does. */
let clock: () => Date = () => new Date();
export function setClock(fn: (() => Date) | null): void {
  clock = fn ?? (() => new Date());
}

/** Today's YYYY-MM-DD date in America/New_York (matching the nightly 07:30 ET schedule). */
export function todayInNewYork(now: Date = clock()): string {
  return now.toLocaleDateString("en-CA", { timeZone: "America/New_York" });
}

/** The New York calendar day before today's, by date arithmetic (so a 23- or 25-hour day can't skip or repeat one). */
export function yesterdayInNewYork(now: Date = clock()): string {
  const d = new Date(`${todayInNewYork(now)}T12:00:00Z`);
  d.setUTCDate(d.getUTCDate() - 1);
  return d.toISOString().slice(0, 10);
}

export async function nightState(date: string): Promise<{ published: boolean; open_pr: number | null }> {
  let published = true;
  try {
    await gh("GET", repoPath(`/contents/nights/${date}/record.json?ref=main`));
  } catch (e) {
    if (!(e instanceof GitHubError && e.status === 404)) throw e;
    published = false;
  }
  const open = await gh<{ number: number }[]>("GET", repoPath(`/pulls?state=open&head=${OWNER}:${encodeURIComponent(`night/${date}`)}`));
  return { published, open_pr: open[0]?.number ?? null };
}
