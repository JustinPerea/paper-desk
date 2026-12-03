/**
 * Measures how much of each arXiv HTML page the parser keeps in quotable blocks, so MIN_COVERAGE (lib/arxiv-html.ts)
 * can be re-checked against real pages.
 *
 *   node --import tsx scripts/parser-coverage.ts 2611.33160 2611.33322 ...
 *   node --import tsx scripts/parser-coverage.ts --file ids.json        (a JSON array of arXiv ids)
 *   node --import tsx scripts/parser-coverage.ts --cache <dir> ...      (reuse pages saved in <dir>/html and <dir>/abs)
 *   node --import tsx scripts/parser-coverage.ts --why ...               (also list the biggest text runs left out of any block)
 *
 * Each paper's HTML page (v1) and abstract page are downloaded one request at a time, 1.2 s apart, into a temp
 * folder outside the repository (deleted at the end unless --cache or --keep is given). Nothing is written to the
 * repository. The table lists coverage per paper, then the median and how many papers fall under 80, 90 and 95%.
 */
import { mkdirSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MIN_COVERAGE, parseArxivHtml, uncapturedText } from "../lib/arxiv-html.ts";

const UA = "paper-parser-check/1.0";
const GAP_MS = 1200;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

const args = process.argv.slice(2);
let cache: string | null = null;
let keep = false;
let why = false;
const ids: string[] = [];
for (let i = 0; i < args.length; i++) {
  const a = args[i]!;
  if (a === "--cache") cache = args[++i] ?? null;
  else if (a === "--keep") keep = true;
  else if (a === "--why") why = true;
  else if (a === "--file") ids.push(...(JSON.parse(readFileSync(args[++i]!, "utf8")) as string[]));
  else if (/^\d{4}\.\d{4,5}$/.test(a)) ids.push(a);
  else throw new Error(`unknown argument ${a}`);
}
if (ids.length === 0) throw new Error("give arXiv ids, or --file ids.json");

const dir = cache ?? mkdtempSync(join(tmpdir(), "paper-coverage-"));
mkdirSync(join(dir, "html"), { recursive: true });
mkdirSync(join(dir, "abs"), { recursive: true });

async function saved(kind: "html" | "abs", id: string): Promise<string> {
  const file = join(dir, kind, `${id}.html`);
  if (existsSync(file)) return readFileSync(file, "utf8");
  const url = kind === "html" ? `https://arxiv.org/html/${id}v1` : `https://arxiv.org/abs/${id}`;
  const res = await fetch(url, { headers: { "user-agent": UA } });
  await sleep(GAP_MS);
  const text = res.status === 200 ? await res.text() : "";
  writeFileSync(file, text);
  return text;
}

interface Row {
  id: string;
  html: boolean;
  ratio: number;
  body: number;
  paras: number;
  tables: number;
  figures: number;
  withBody: number;
  authors: number;
  affiliations: number;
  abstract: number;
}
const rows: Row[] = [];
for (const id of ids) {
  const html = await saved("html", id);
  if (!html) {
    rows.push({ id, html: false, ratio: 0, body: 0, paras: 0, tables: 0, figures: 0, withBody: 0, authors: 0, affiliations: 0, abstract: 0 });
    continue;
  }
  const p = parseArxivHtml(html, { arxivId: id, version: "v1", absHtml: await saved("abs", id) });
  if (why) {
    const left = uncapturedText(html, { arxivId: id, version: "v1" }).sort((a, b) => b.chars - a.chars).slice(0, 3);
    for (const x of left) console.log(`  ${id} left out: ${x.chars} chars in ${x.where} ${JSON.stringify(x.sample)}`);
  }
  rows.push({
    id,
    html: true,
    ratio: p.coverage.ratio,
    body: p.coverage.body_chars,
    paras: p.paragraphs.length,
    tables: p.tables.length,
    figures: p.figures.length,
    withBody: p.figures.filter((f) => f.body).length,
    authors: p.authors_as_printed.length,
    affiliations: p.affiliations.length,
    abstract: p.abstract.length,
  });
}

const pct = (x: number) => `${(x * 100).toFixed(1)}%`.padStart(6);
console.log("id          coverage  body_chars  paras tables figures(with text) authors affil abstract");
for (const r of [...rows].sort((a, b) => a.ratio - b.ratio))
  console.log(
    r.html
      ? `${r.id}  ${pct(r.ratio)}  ${String(r.body).padStart(10)}  ${String(r.paras).padStart(5)} ${String(r.tables).padStart(6)} ${String(r.figures).padStart(7)}(${String(r.withBody).padStart(3)})     ${String(r.authors).padStart(5)} ${String(r.affiliations).padStart(5)} ${String(r.abstract).padStart(8)}`
      : `${r.id}  no HTML page`,
  );
const withHtml = rows.filter((r) => r.html).map((r) => r.ratio).sort((a, b) => a - b);
const median = withHtml.length ? (withHtml[(withHtml.length - 1) >> 1]! + withHtml[withHtml.length >> 1]!) / 2 : 0;
const under = (t: number) => withHtml.filter((x) => x < t).length;
console.log(
  `\n${withHtml.length} pages with HTML of ${rows.length}; median ${pct(median)}; under 80%: ${under(0.8)}, under 90%: ${under(0.9)}, under 95%: ${under(0.95)}; MIN_COVERAGE ${pct(MIN_COVERAGE)} rejects ${under(MIN_COVERAGE)}`,
);

if (!cache && !keep) rmSync(dir, { recursive: true, force: true });
