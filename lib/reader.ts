import * as cheerio from "cheerio";
import { FIGURE_LABELS, type ParsedPaper } from "./arxiv-html.ts";
import { FIGURE_ID_RE, FullRecord, MAX_UNIT_LENGTH } from "./record.ts";
import type { VerifyResult } from "./verify.ts";

import { ReaderOutput } from "./reader-schema.ts";
import { cleanText, LIMITS } from "./sanitize.ts";

export { ReaderOutput };

/** Render the parsed paper as plain text with every citable block prefixed by its id, e.g. "[S3.p4] (3 Results) text". */
export function paperForReader(paper: ParsedPaper, maxChars = 300_000): { text: string; truncated: boolean } {
  let text = `Title: ${paper.title}\nAuthors: ${paper.authors_as_printed.join(", ")}\n`;
  const blocks: string[] = [
    ...paper.abstract.map((p) => `[${p.id}] (Abstract) ${p.text}`),
    ...paper.paragraphs.map((p) => `[${p.id}] (${p.section_title}) ${p.text}`),
    ...paper.tables.map((t) => `[${t.id}] (Table) ${t.caption}\n${t.text}`),
    ...paper.figures.map((f) => `[${f.id}] (${FIGURE_LABELS[f.kind]}) ${f.caption}${f.body ? `\n${f.body}` : ""}`),
  ];
  let truncated = false;
  for (const b of blocks) {
    if (text.length + 2 + b.length > maxChars) {
      truncated = true;
      break;
    }
    text += `\n${b}\n`;
  }
  return { text, truncated };
}

/** Build the full record. The paper identity comes only from code; FullRecord.parse throws on a malformed record. */
export function assembleRecord(out: ReaderOutput, paper: ParsedPaper, meta: { url: string; license: string | null; read_at: string }): FullRecord {
  const sectionOf = new Map<string, string>();
  for (const p of paper.abstract) sectionOf.set(p.id, "Abstract");
  for (const p of paper.paragraphs) sectionOf.set(p.id, p.section_title);
  for (const t of paper.tables) sectionOf.set(t.id, "");
  for (const f of paper.figures) sectionOf.set(f.id, "");
  const figureById = new Map(paper.figures.map((f) => [f.id, f]));
  const seenFigs = new Set<string>();
  const figures = out.figures.flatMap((f) => {
    // Let malformed ids reach FullRecord.parse so they fail with ZodError instead of being silently dropped.
    if (!FIGURE_ID_RE.test(f.id)) return [{ ...f, caption: "", license_ok: false }];
    const parsed = figureById.get(f.id);
    if (!parsed || seenFigs.has(f.id)) return [];
    seenFigs.add(f.id);
    return [{ id: parsed.id, caption: cleanText(parsed.caption, LIMITS.long) ?? "", license_ok: false }];
  });
  // Prose the reader wrote from attacker-controlled text: strip markup and links, cap length. Quotes and number
  // values are left alone; the verifier checks them against the page word for word.
  const prose = (s: string) => cleanText(s, LIMITS.long) ?? "";
  const proseOrNull = (s: string | null) => (s == null ? null : cleanText(s, LIMITS.long));
  const proseList = (xs: string[]) => xs.map((x) => cleanText(x, LIMITS.short)).filter((x): x is string => !!x);
  return FullRecord.parse({
    // Spread first: any field the schema does not know reaches the strict FullRecord and is rejected, not dropped.
    ...out,
    claims: out.claims.map((c) => ({ ...c, text: prose(c.text) })).filter((c) => c.text),
    numbers: out.numbers.map((n) => ({
      ...n,
      unit: cleanText(n.unit, MAX_UNIT_LENGTH) ?? "",
      comparison: n.comparison == null ? null : cleanText(n.comparison, LIMITS.short),
      condition: n.condition == null ? null : cleanText(n.condition, LIMITS.short),
    })),
    limits_authors: out.limits_authors.map((l) => ({ ...l, text: prose(l.text) })).filter((l) => l.text),
    counter_evidence: out.counter_evidence.map((c) => ({ ...c, text: prose(c.text) })).filter((c) => c.text),
    likely_overclaims: proseList(out.likely_overclaims),
    named_people: proseList(out.named_people),
    // The program decides figure licensing and fills captions from the parsed paper, not the model.
    figures,
    change_for_agents: proseOrNull(out.change_for_agents),
    paper: {
      title: paper.title,
      authors_as_printed: paper.authors_as_printed,
      affiliations: paper.affiliations,
      arxiv_id: paper.arxiv_id,
      version: paper.version,
      url: meta.url,
      license: meta.license,
      read_at: meta.read_at,
      source: "html",
    },
    quotes: out.quotes.map((q) => ({ ...q, section_title: sectionOf.get(q.anchor) ?? "" })),
    compact: {
      ...out.compact,
      claim: prose(out.compact.claim),
      method: prose(out.compact.method),
      results: out.compact.results
        .map((r) => ({ finding: prose(r.finding), location: r.location == null ? null : cleanText(r.location, LIMITS.title) }))
        .filter((r) => r.finding),
      limits: proseOrNull(out.compact.limits),
      applies_to: proseList(out.compact.applies_to),
      code_url: codeUrlOnPage(out.compact.code_url, paper),
      license: meta.license,
      depth: "full",
    },
  });
}

const DOTTED_HOST = /^[a-z0-9-]+(?:\.[a-z0-9-]+)+$/i;
const PAGE_URL_CANDIDATE = /(?:https?:\/\/[^\s<>"'`)\]]+|(?<![A-Za-z0-9._/@-])[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+\/[^\s<>"'`)\]]+)/gi;

function normalizeCodeUrl(raw: string, allowHttp = false): string | null {
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    return null;
  }
  if (u.protocol !== "https:" && !(allowHttp && u.protocol === "http:")) return null;
  if (u.username || u.password) return null;
  if (!DOTTED_HOST.test(u.hostname)) return null;
  u.protocol = "https:";
  const path = u.pathname.replace(/\/+$/, "");
  return `${u.origin}${path}${u.search}${u.hash}`;
}

/** The reader's code link, kept only if it is https and matches a URL printed in the paper's own text. */
export function codeUrlOnPage(url: string | null, paper: ParsedPaper): string | null {
  if (!url) return null;
  const want = normalizeCodeUrl(url.trim(), false);
  if (!want) return null;
  const page = [...paper.abstract, ...paper.paragraphs]
    .map((p) => p.text)
    .concat(
      paper.tables.map((x) => `${x.caption} ${x.text}`),
      paper.figures.map((f) => `${f.caption} ${f.body}`),
    )
    .join("\n");
  for (const m of page.matchAll(PAGE_URL_CANDIDATE)) {
    const cleaned = m[0].replace(/[.,;:!?]+$/, "");
    const cand = /^https?:\/\//i.test(cleaned) ? cleaned : `https://${cleaned}`;
    if (normalizeCodeUrl(cand, true) === want) return want;
  }
  return null;
}

/** One repair round's message, or null when nothing failed. */
export function repairMessage(result: VerifyResult, record: FullRecord): string | null {
  if (result.all_ok && result.numeral_issues.length === 0) return null;
  const lines: string[] = [];
  const q = result.quotes.filter((x) => x.status !== "ok");
  if (q.length) {
    lines.push("Quotes that failed verification:");
    for (const x of q) {
      const rec = record.quotes.find((r) => r.id === x.id);
      const where = x.found_in?.length ? `; the text was found under ${x.found_in.join(", ")}, not under ${rec?.anchor ?? "its anchor"}` : "";
      lines.push(`- ${x.id}: ${x.status}${where}`);
    }
  }
  const n = result.numbers.filter((x) => x.status !== "ok");
  if (n.length) {
    lines.push("Numbers that failed:");
    for (const x of n) lines.push(`- ${x.id}: ${x.status}`);
    lines.push('A number\'s value keeps its sign, comparator, currency and attached unit or scale exactly as printed in the quote ("<0.05", "5ms", "~100", "$5 million"). A unit is at most 40 characters of letters, digits, spaces and symbols, with no link.');
  }
  const c = result.claims.filter((x) => x.status === "no_ok_quote");
  if (c.length) {
    lines.push('Claims marked "authors" with no verified quote (add a verified quote, mark them "inference", or remove them):');
    for (const x of c) lines.push(`- claims[${x.index}]: ${record.claims[x.index]?.text.slice(0, 120) ?? ""}`);
  }
  const l = result.limits_authors.filter((x) => x.status !== "ok");
  if (l.length) {
    lines.push("Author limits that failed:");
    for (const x of l) lines.push(`- limits_authors[${x.index}]: ${x.status}`);
  }
  const ce = result.counter_evidence.filter((x) => x.status !== "ok");
  if (ce.length) {
    lines.push("counter_evidence entries that failed (each needs a verified quote, and every numeral in its text must be in one of its own quotes):");
    for (const x of ce) lines.push(`- counter_evidence[${x.index}]: ${x.status}`);
  }
  const figs = result.figures.filter((x) => x.status !== "ok");
  if (figs.length) {
    lines.push("Figures that failed:");
    for (const x of figs) lines.push(`- ${x.id}: ${x.status}`);
  }
  if (result.numeral_issues.length) {
    lines.push("Numerals that appear in a field but in no verified number or quote:");
    for (const x of result.numeral_issues) lines.push(`- ${x.field}: ${x.numeral}`);
  }
  if (!result.paper_match) lines.push("The record names a different paper or version than the one you were given.");
  return [
    "Verification found problems in your output.",
    ...lines,
    "",
    "Return the full corrected output in the same format. Fix each quote by copying the text word for word from the paragraph whose id is the anchor. Remove anything you cannot support from the paper text.",
  ].join("\n");
}

/** The license URL from arXiv's abstract page, normalized to https, or null. */
export function licenseFromAbsHtml(html: string): string | null {
  const $ = cheerio.load(html);
  const href = $(".abs-license a[href]").first().attr("href")?.trim();
  if (!href) return null;
  try {
    const u = new URL(href, "https://arxiv.org/");
    if (u.protocol !== "http:" && u.protocol !== "https:") return null;
    u.protocol = "https:";
    return u.toString();
  } catch {
    return null;
  }
}
