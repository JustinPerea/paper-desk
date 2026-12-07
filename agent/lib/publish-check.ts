import { parseArxivHtml } from "../../lib/arxiv-html";
import { codeUrlOnPage } from "../../lib/reader";
import { FullRecord } from "../../lib/record";
import { checkScript, Script } from "../../lib/script";
import { verifyRecord } from "../../lib/verify";
import { fetchBoundedText, MAX_ARXIV_HTML_BYTES } from "./fetch";
import { gh, GitHubError, OWNER, REPO, repoPath } from "./github";
import { VerificationFile } from "./night-core";

class InvalidJson extends Error {}

async function fileAt(path: string, sha: string): Promise<unknown> {
  const f = await gh<{ content?: unknown; encoding?: unknown }>("GET", repoPath(`/contents/${path}?ref=${sha}`));
  if (typeof f?.content !== "string" || (f.encoding !== undefined && f.encoding !== "base64")) {
    throw new InvalidJson(`${path}: invalid content`);
  }
  try {
    return JSON.parse(Buffer.from(f.content, "base64").toString("utf8"));
  } catch {
    // V8's message quotes part of the input, and this text reaches the root model.
    throw new InvalidJson(`${path}: invalid JSON`);
  }
}

const norm = (s: string) => s.normalize("NFKC").replace(/\s+/g, " ").trim().toLowerCase();

export interface CheckNightOptions {
  /** Whether the PR includes verification.json. When omitted, checks it if present (404 = absent). */
  hasVerification?: boolean;
  /** Replaces the verifier, so a test can make it report a result the item checks alone would not catch. */
  verify?: typeof verifyRecord;
}

/**
 * The final check before a night merges, run on the files at the PR's head commit. Returns problems as codes and
 * paths (never the files' own prose or model-written ids, since this text reaches the root model); empty means it may merge.
 */
export async function checkNight(date: string, sha: string, options?: CheckNightOptions): Promise<string[]> {
  try {
    return await checkNightFiles(date, sha, options);
  } catch (e) {
    if (e instanceof InvalidJson) return [e.message];
    throw e;
  }
}

async function checkNightFiles(date: string, sha: string, options?: CheckNightOptions): Promise<string[]> {
  const rec = FullRecord.safeParse(await fileAt(`nights/${date}/record.json`, sha));
  if (!rec.success) return rec.error.issues.slice(0, 6).map((i) => `record ${i.path.join(".") || "(root)"}: ${i.code}`);
  const record = rec.data;
  const { arxiv_id, version } = record.paper;
  const res = await fetchBoundedText(`https://arxiv.org/html/${arxiv_id}${version}`, {
    headers: { "user-agent": `paper-desk (https://github.com/${OWNER}/${REPO})` },
    maxBytes: MAX_ARXIV_HTML_BYTES,
    onlyReadStatus: 200,
  });
  if (res.status !== 200) return [`arXiv HTML for ${arxiv_id}${version} returned ${res.status}`];
  // The record's author names come from the abstract page, so the re-parse needs it too.
  const absRes = await fetchBoundedText(`https://arxiv.org/abs/${arxiv_id}${version}`, {
    headers: { "user-agent": `paper-desk (https://github.com/${OWNER}/${REPO})` },
    maxBytes: MAX_ARXIV_HTML_BYTES,
    onlyReadStatus: 200,
  });
  if (absRes.status !== 200) return [`arXiv abs page for ${arxiv_id}${version} returned ${absRes.status}`];
  const paper = parseArxivHtml(res.text, { arxivId: arxiv_id, version, absHtml: absRes.text });
  const v = (options?.verify ?? verifyRecord)(record, paper);
  const problems: string[] = [];
  if (record.quotes.length === 0) problems.push("record has no quotes");
  const expectedUrl = `https://arxiv.org/abs/${arxiv_id}${version}`;
  if (record.paper.url !== expectedUrl) problems.push("record paper.url does not match paper identity");
  if (record.compact.code_url !== null && codeUrlOnPage(record.compact.code_url, paper) !== record.compact.code_url) {
    problems.push("compact.code_url is not on the page");
  }
  record.figures.forEach((f, i) => {
    if (f.license_ok !== false) problems.push(`figure ${i}: license_ok must be false`);
  });
  // parseArxivHtml takes the id and version it's given, so paper_match alone can't catch a swapped title or authors.
  if (norm(record.paper.title) !== norm(paper.title)) problems.push("record title differs from the page");
  if (JSON.stringify(record.paper.authors_as_printed.map(norm)) !== JSON.stringify(paper.authors_as_printed.map(norm)))
    problems.push("record authors differ from the page");
  if (JSON.stringify(record.paper.affiliations.map(norm)) !== JSON.stringify(paper.affiliations.map(norm)))
    problems.push("record affiliations differ from the page");
  const beforeV = problems.length;
  if (!v.paper_match) problems.push("record names a different paper");
  // Report indexes and status codes only (never model-written ids, names or text).
  v.quotes.forEach((q, i) => {
    if (q.status !== "ok") problems.push(`quote ${i}: ${q.status}`);
  });
  v.numbers.forEach((n, i) => {
    if (n.status !== "ok") problems.push(`number ${i}: ${n.status}`);
  });
  for (const c of v.claims) if (c.status === "no_ok_quote") problems.push(`claim ${c.index}: no_ok_quote`);
  for (const l of v.limits_authors) if (l.status !== "ok") problems.push(`limit ${l.index}: ${l.status}`);
  for (const c of v.counter_evidence) if (c.status !== "ok") problems.push(`counter_evidence ${c.index}: ${c.status}`);
  for (const p of v.people) if (p.status !== "ok") problems.push(`person ${p.index}: ${p.status}`);
  for (const i of v.numeral_issues) problems.push(`unverified numeral in ${i.field}`);
  if (!v.all_ok && problems.length === beforeV) problems.push("record failed verification");
  if (problems.length) return problems;

  const scr = Script.safeParse(await fileAt(`nights/${date}/script.json`, sha));
  if (!scr.success) return scr.error.issues.slice(0, 6).map((i) => `script ${i.path.join(".") || "(root)"}: ${i.code}`);
  const scriptProblems = checkScript(scr.data, record).map((i) => `script${i.beat === undefined ? "" : ` beat ${i.beat}`}: ${i.code}`);
  if (scriptProblems.length) return scriptProblems;

  if (options?.hasVerification !== false) {
    let rawVer: unknown;
    let found = true;
    try {
      rawVer = await fileAt(`nights/${date}/verification.json`, sha);
    } catch (e) {
      if (options?.hasVerification !== true && e instanceof GitHubError && e.status === 404) {
        found = false;
      } else {
        throw e;
      }
    }
    if (found) {
      const ver = VerificationFile.safeParse(rawVer);
      if (!ver.success) return ver.error.issues.slice(0, 6).map((i) => `verification ${i.path.join(".") || "(root)"}: ${i.code}`);
      if (ver.data.arxiv_id !== arxiv_id || ver.data.version !== version) {
        return ["verification paper does not match record"];
      }
    }
  }
  return [];
}
