import { parseArxivHtml } from "../../lib/arxiv-html";
import { FullRecord } from "../../lib/record";
import { checkScript, Script } from "../../lib/script";
import { verifyRecord } from "../../lib/verify";
import { gh, OWNER, REPO, repoPath } from "./github";

class InvalidJson extends Error {}

async function fileAt(path: string, sha: string): Promise<unknown> {
  const f = await gh<{ content: string }>("GET", repoPath(`/contents/${path}?ref=${sha}`));
  try {
    return JSON.parse(Buffer.from(f.content, "base64").toString("utf8"));
  } catch {
    // V8's message quotes part of the input, and this text reaches the root model.
    throw new InvalidJson(`${path}: invalid JSON`);
  }
}

const norm = (s: string) => s.normalize("NFKC").replace(/\s+/g, " ").trim().toLowerCase();

/**
 * The final check before a night merges, run on the files at the PR's head commit. Returns problems as codes and
 * paths (never the files' own prose, since this text reaches the root model); empty means it may merge.
 */
export async function checkNight(date: string, sha: string): Promise<string[]> {
  try {
    return await checkNightFiles(date, sha);
  } catch (e) {
    if (e instanceof InvalidJson) return [e.message];
    throw e;
  }
}

async function checkNightFiles(date: string, sha: string): Promise<string[]> {
  const rec = FullRecord.safeParse(await fileAt(`nights/${date}/record.json`, sha));
  if (!rec.success) return rec.error.issues.slice(0, 6).map((i) => `record ${i.path.join(".")}: ${i.code}`);
  const record = rec.data;
  const { arxiv_id, version } = record.paper;
  const res = await fetch(`https://arxiv.org/html/${arxiv_id}${version}`, {
    headers: { "user-agent": `paper-desk (https://github.com/${OWNER}/${REPO})` },
  });
  if (res.status !== 200) return [`arXiv HTML for ${arxiv_id}${version} returned ${res.status}`];
  // The record's author names come from the abstract page, so the re-parse needs it too.
  const absRes = await fetch(`https://arxiv.org/abs/${arxiv_id}${version}`, {
    headers: { "user-agent": `paper-desk (https://github.com/${OWNER}/${REPO})` },
  });
  if (absRes.status !== 200) return [`arXiv abs page for ${arxiv_id}${version} returned ${absRes.status}`];
  const paper = parseArxivHtml(await res.text(), { arxivId: arxiv_id, version, absHtml: await absRes.text() });
  const v = verifyRecord(record, paper);
  const problems: string[] = [];
  if (!v.paper_match) problems.push("record names a different paper");
  // parseArxivHtml takes the id and version it's given, so paper_match alone can't catch a swapped title or authors.
  if (norm(record.paper.title) !== norm(paper.title)) problems.push("record title differs from the page");
  if (JSON.stringify(record.paper.authors_as_printed.map(norm)) !== JSON.stringify(paper.authors_as_printed.map(norm)))
    problems.push("record authors differ from the page");
  if (JSON.stringify(record.paper.affiliations.map(norm)) !== JSON.stringify(paper.affiliations.map(norm)))
    problems.push("record affiliations differ from the page");
  for (const q of v.quotes) if (q.status !== "ok") problems.push(`quote ${q.id}: ${q.status}`);
  for (const n of v.numbers) if (n.status !== "ok") problems.push(`number ${n.id}: ${n.status}`);
  for (const c of v.claims) if (c.status === "no_ok_quote") problems.push(`claim ${c.index}: no_ok_quote`);
  for (const l of v.limits_authors) if (l.status !== "ok") problems.push(`limit ${l.index}: ${l.status}`);
  for (const c of v.counter_evidence) if (c.status !== "ok") problems.push(`counter_evidence ${c.index}: ${c.status}`);
  for (const p of v.people) if (p.status !== "ok") problems.push(`person ${p.index}: ${p.status}`);
  for (const i of v.numeral_issues) problems.push(`unverified numeral in ${i.field}`);
  if (problems.length) return problems;
  const scr = Script.safeParse(await fileAt(`nights/${date}/script.json`, sha));
  if (!scr.success) return scr.error.issues.slice(0, 6).map((i) => `script ${i.path.join(".")}: ${i.code}`);
  return checkScript(scr.data, record).map((i) => `script${i.beat === undefined ? "" : ` beat ${i.beat}`}: ${i.code}`);
}
