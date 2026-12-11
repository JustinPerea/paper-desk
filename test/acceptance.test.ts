import { deepEqual, equal, notEqual, ok } from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { cpSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { CELL_FOLDS, KEPT } from "../lib/acceptance-alphabets.ts";
import { hyphenItems } from "../lib/acceptance-hyphens.ts";
import { cellKey, renderedCell } from "../lib/acceptance-tables.ts";
import { slotFamilyItems } from "../lib/acceptance-slots.ts";
import { checkBundle, expectedCounts, familyCounts, gridHasCell, latexToSymbols, foldSymbols, normCell, normHeading, parseGrid, symbolsMatch, tokens, TRUTH_FIELDS, truthProblems, type GroundTruth, type Verdict, loadTruth } from "../lib/acceptance.ts";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const FIXTURE = join(root, "test", "fixtures", "bundles", "2611.33791v1-pr38");
const truthFile = (id: string): string => join(root, "test", "fixtures", "ground-truth", `${id}.json`);
const TRUTH = loadTruth(truthFile("2611.33791v1"));

const run = (dir: string): Verdict[] => checkBundle(dir, TRUTH);
const pick = (vs: Verdict[], family: string, item: string): Verdict => {
  const v = vs.find((x) => x.family === family && x.item === item);
  if (!v) throw new Error(`no verdict ${family} / ${item}`);
  return v;
};
const BASE = run(FIXTURE);

/** Copies the fixture to a temp dir, lets `edit` change it, runs the checks, removes the dir. */
function mutant(edit: (dir: string) => void): Verdict[] {
  const dir = mkdtempSync(join(tmpdir(), "acceptance-"));
  try {
    cpSync(FIXTURE, dir, { recursive: true });
    edit(dir);
    return run(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
const edit = (dir: string, file: string, fn: (text: string) => string): void => {
  const p = join(dir, file);
  const before = readFileSync(p, "utf8");
  const after = fn(before);
  if (after === before) throw new Error(`mutation changed nothing in ${file}`);
  writeFileSync(p, after);
};
const replaceOnce = (from: string, to: string) => (t: string): string => {
  if (!t.includes(from)) throw new Error(`text not found: ${from}`);
  return t.replace(from, to);
};
const replaceAll = (from: string, to: string) => (t: string): string => t.split(from).join(to);
const json = (dir: string, file: string, fn: (v: any) => void): void =>
  edit(dir, file, (t) => {
    const v = JSON.parse(t);
    fn(v);
    return JSON.stringify(v, null, 1);
  });

/** Repairs the references defect: entry 26 is the tail of entry [4], so dropping it leaves the 25 printed. */
const dropStrayReference = (dir: string): void => json(dir, "references.json", (v) => v.pop());
/** Repairs the split URLs in both files. */
const joinUrls = (dir: string): void => {
  edit(dir, "paper.md", (t) => t.replace(/\b(https?|ftp): +\/\//gi, "$1://"));
  edit(dir, "references.json", (t) => t.replace(/\b(https?|ftp): +\/\//gi, "$1://"));
};

describe("acceptance checks on the PR #38 bundle (a record of known defects)", () => {
  // Every FAIL was checked by hand against the fixture and the truth; the comment on each line is the evidence.
  // Lines are in paper.md of test/fixtures/bundles/2611.33791v1-pr38, pages are the truth's.
  /** The line-end hyphens paper.md keeps where the PDF breaks a word; each of the other 159 passes. */
  const HYPHEN_FAILS = [
    "p1 con-/stitutes", // paper.md line 33 reads 'con-stitutes'
    "p1 practition-/ers", // paper.md line 33 reads 'practition-ers'
    "p1 con-/sists", // paper.md line 35 reads 'con-sists'
    "p2 Nev-/ertheless", // paper.md line 68 reads 'Nev-ertheless'
    "p2 offer-/ing", // paper.md line 68 reads 'offer-ing'
    "p2 mod-/elled", // paper.md line 72 reads 'mod-elled'
    "p2 ex-/amine", // paper.md line 76 reads 'ex-amine'
    "p3 pre-/defined", // paper.md line 106 reads 'pre-defined'
    "p3 Contex-/tual", // paper.md line 108 reads 'Contex-tual'
    "p3 simulta-/neous", // paper.md line 110 reads 'simulta-neous'
    "p3 hallu-/cinations", // paper.md line 114 reads 'hallu-cinations'
    "p4 fiction-/alized", // paper.md line 200 reads 'fiction-alized'
    "p5 ran-/domness", // paper.md line 204 reads 'ran-domness'
    "p5 atten-/tion", // paper.md line 237 reads 'atten-tion'
    "p5 be-/havior", // paper.md line 247 reads 'be-havior'
    "p5 vary-/ing", // paper.md line 247 reads 'vary-ing'
    "p6 per-/ceptual", // paper.md line 273 reads 'per-ceptual'
    "p6 al-/location", // paper.md line 273 reads 'al-location'
    "p6 concen-/trations", // paper.md line 273 reads 'concen-trations'
    "p6 re-/ject", // paper.md line 273 reads 're-ject'
    "p7 denomi-/nator", // paper.md line 351 reads 'denomi-nator'
    "p8 pre-/dictable", // paper.md line 423 reads 'pre-dictable'
    "p8 tran-/scribed", // paper.md line 431 reads 'tran-scribed'
    "p8 prop-/agated", // paper.md line 431 reads 'prop-agated'
    "p8 dis-/tance", // paper.md line 433 reads 'dis-tance'
    "p8 calcu-/late", // paper.md line 433 reads 'calcu-late'
    "p9 volun-/teers", // paper.md line 443 reads 'volun-teers'
    "p9 ab-/stain", // paper.md line 443 reads 'ab-stain'
    "p9 dis-/criminate", // paper.md line 443 reads 'dis-criminate'
    "p9 confidential-/ity", // paper.md line 445 reads 'confidential-ity'
    "p10 Ran-/jeet", // paper.md line 456 reads 'Ran-jeet'
    "p10 Empir-/ical", // paper.md line 456 reads 'Empir-ical'
    "p10 Ar-/avind", // paper.md line 460 reads 'Ar-avind'
    "p10 Di-/mosthenis", // paper.md line 462 reads 'Di-mosthenis'
    "p10 IC-/DAR2019", // paper.md line 462 reads 'IC-DAR2019'
    "p10 Cal-/ifornia", // paper.md line 464 reads 'Cal-ifornia'
    "p10 Mom-/ina", // paper.md line 466 reads 'Mom-ina'
    "p11 Euro-/pean", // paper.md line 473 reads 'Euro-pean'
    "p11 Dimosthe-/nis", // paper.md line 474 reads 'Dimosthe-nis'
    "p11 Mack-/owiak", // paper.md line 476 reads 'Mack-owiak'
    "p31 rec-/onciliation", // paper.md line 1149 reads 'rec-onciliation'
  ];
  const HYPHEN_ITEMS = hyphenItems(TRUTH.hyphens?.entries ?? []);
  const HYPHENS: Array<[string, string, boolean]> = HYPHEN_ITEMS.map((i) => ["hyphen", i, !HYPHEN_FAILS.includes(i)]);
  const PINNED: Array<[string, string, boolean]> = [
    ["table", "count", true],
    ["table", "Table 1", true],
    ["table", "Table 2", true],
    ["table", "Table 3", true],
    ["table", "Table 4", false], // parts/table04.md is an empty code fence; truth p8 grid has 97.2, which Table 3's grid also holds
    ["table", "Table 5", true],
    ["table", "Table 6", false], // parts/table06.md holds Table 7's grid (header 'Perfect Value F1 (%)'); truth p27 Table 6 header is 'Minutes per document'
    ["table", "Table 7", false], // parts/table07.md is an empty code fence (paper.md lines 1029-1035); truth p27 has a four-column grid
    ["table", "Table 8", true],
    ["table", "Table 9", false], // parts/table09.md row 1 is 'Water loss audit' with '02' split onto row 2; truth p30 prints 'Water loss audit 02' in one cell
    ["table", "Table 10", true],
    ["table-shape", "Table 1", true],
    ["table-numbers", "Table 1", true],
    ["table-cells", "Table 1", false], // 'Extraction challenges' centred over its span (column 4), printed leftmost (column 2); 'Cross- references' keeps the wrap space
    ["table-shape", "Table 2", true],
    ["table-numbers", "Table 2", true],
    ["table-cells", "Table 2", true],
    ["table-shape", "Table 3", false], // parts/table03.md holds Table 4's grid: 44 rows of 13 columns; truth p7 prints 1-2 header + 20 body rows of 5
    ["table-numbers", "Table 3", false], // the same swap: its numbers are Table 4's (0.0 x31 among them)
    ["table-cells", "Table 3", false], // not compared: Table 4's grid
    ["table-shape", "Table 4", false], // parts/table04.md is an empty code fence; truth p8 prints 22 rows of 13
    ["table-numbers", "Table 4", false], // the same empty part
    ["table-cells", "Table 4", false], // empty part
    ["table-shape", "Table 5", true],
    ["table-numbers", "Table 5", true],
    ["table-cells", "Table 5", false], // 'Grounding F1' centred over its span (column 5), printed leftmost (column 2)
    ["table-shape", "Table 6", false], // parts/table06.md holds Table 7's grid (22 rows); truth p27 prints 2-3 header + 21 body
    ["table-numbers", "Table 6", false], // the same swap: Table 7's numbers in place of Table 6's
    ["table-cells", "Table 6", false], // not compared: Table 7's grid
    ["table-shape", "Table 7", false], // parts/table07.md is an empty code fence; truth p27 prints 22 rows of 7
    ["table-numbers", "Table 7", false], // the same empty part
    ["table-cells", "Table 7", false], // empty part
    ["table-shape", "Table 8", true],
    ["table-numbers", "Table 8", true],
    ["table-cells", "Table 8", true],
    ["table-shape", "Table 9", false], // parts/table09.md has 14 rows: '02' and two '01' split onto rows of their own; truth p30 prints 2 header + 10 body
    ["table-numbers", "Table 9", true], // the split rows keep every number, only their place changes
    ["table-cells", "Table 9", false], // not compared: 14 rows
    ["table-shape", "Table 10", true],
    ["table-numbers", "Table 10", true],
    ["table-cells", "Table 10", true],
    ["heading", "Abstract", true],
    ["heading", "1 Introduction", true],
    ["heading", "2 Related Work", true],
    ["heading", "3 Controllable Synthesis of Extraction Tasks", true],
    ["heading", "3.1 Task Definition", true],
    ["heading", "3.2 From Real Documents to Synthetic Tasks", true],
    ["heading", "3.3 Generator Development with Coding Agents", true],
    ["heading", "4 ExtractBench Pro", false], // paper.md line 253 comes after '4.1' at line 241; truth p5 prints 4 before 4.1
    ["heading", "4.1 Benchmark Construction", false], // paper.md line 241 comes before '4' at line 253; truth p5 prints 4 before 4.1
    ["heading", "4.2 Evaluation Metrics", false], // paper.md line 301 comes after '5.1 Setup' at line 299; truth p6 prints 4.2 before 5
    ["heading", "5 Experiments", true],
    ["heading", "5.1 Setup", true],
    ["heading", "5.2 Overall Results", true],
    ["heading", "5.3 Results by Challenge", true],
    ["heading", "5.4 Trace Analysis", true],
    ["heading", "5.5 Realism", true],
    ["heading", "6 Conclusion", true],
    ["heading", "References", true],
    ["heading", "A Dataset Details", true],
    ["heading", "A.1 Gallery", true],
    ["heading", "A.2 Examples", true],
    ["heading", "A.2.1 Interpretation rules", false], // no such heading; line 518 renders the figure's JSON key as '## holdings[14].value'; truth p13
    ["heading", "A.2.2 Custom terminology", true],
    ["heading", "A.2.3 Conditional aggregation", true],
    ["heading", "A.2.4 Relational diagrams", true],
    ["heading", "A.2.5 Charts and maps", true],
    ["heading", "A.2.6 Long single pages", true],
    ["heading", "B Generator Details", true],
    ["heading", "B.1 Sources of the Challenges", true],
    ["heading", "B.2 Challenging Elements", true],
    ["heading", "B.3 A Page at Four Stages", true],
    ["heading", "B.4 Validation", true],
    ["heading", "C Evaluation Protocol", true],
    ["heading", "C.1 Systems and Data Versions", true],
    ["heading", "C.2 Cost and Latency", true],
    ["heading", "D Detailed Results", true],
    ["heading", "D.1 Grounding by Challenge", true],
    ["heading", "D.2 Latency and Execution Outcomes", true],
    ["heading", "D.3 Cost by Challenge", true],
    ["heading", "D.4 Per-Document Results", true],
    ["heading", "E Failure Cases", true],
    ["heading", "E.1 Case Selection", true],
    ["heading", "E.2 Examples", true],
    ["heading", "F Additional Analyses", true],
    ["heading", "F.1 Document-Level Score Distributions", true],
    ["heading", "F.2 System Complementarity and Oracle Coverage", true],
    ["heading", "F.3 Reasoning-Effort Scaling", true],
    ["heading", "extra headings", false], // paper.md lines 206 ('ExtractBench Pro') and 518, 550, 580, 619, 663, 706 (JSON keys) are not printed headings
    ["heading-body", "Abstract", true],
    ["heading-body", "1 Introduction", true],
    ["heading-body", "2 Related Work", true],
    ["heading-body", "3 Controllable Synthesis of Extraction Tasks", true],
    ["heading-body", "3.1 Task Definition", true],
    ["heading-body", "3.2 From Real Documents to Synthetic Tasks", true],
    ["heading-body", "3.3 Generator Development with Coding Agents", true],
    ["heading-body", "4 ExtractBench Pro", true],
    ["heading-body", "4.1 Benchmark Construction", true],
    ["heading-body", "4.2 Evaluation Metrics", true],
    ["heading-body", "5.1 Setup", false], // paper.md lines 299-301: '### 5.1 Setup' is followed at once by '### 4.2 Evaluation Metrics'; truth p6 has text under 5.1
    ["heading-body", "5.2 Overall Results", true],
    ["heading-body", "5.3 Results by Challenge", true],
    ["heading-body", "5.4 Trace Analysis", true],
    ["heading-body", "5.5 Realism", true],
    ["heading-body", "6 Conclusion", true],
    ["heading-body", "References", true],
    ["heading-body", "A.1 Gallery", true],
    ["heading-body", "A.2.1 Interpretation rules", false], // the heading is missing (see heading A.2.1)
    ["heading-body", "A.2.2 Custom terminology", false], // paper.md lines 548-550: the next line is the JSON key heading; truth p15 has text under A.2.2
    ["heading-body", "A.2.3 Conditional aggregation", false], // paper.md lines 578-580: the next line is the JSON key heading; truth p16
    ["heading-body", "A.2.4 Relational diagrams", false], // paper.md lines 617-619: the next line is the JSON key heading; truth p18
    ["heading-body", "A.2.5 Charts and maps", false], // paper.md lines 661-663: the next line is the JSON key heading; truth p20
    ["heading-body", "A.2.6 Long single pages", false], // paper.md lines 704-706: the next line is the JSON key heading; truth p22
    ["heading-body", "B.1 Sources of the Challenges", true],
    ["heading-body", "B.2 Challenging Elements", true],
    ["heading-body", "B.4 Validation", true],
    ["heading-body", "C.1 Systems and Data Versions", true],
    ["heading-body", "C.2 Cost and Latency", true],
    ["heading-body", "D.1 Grounding by Challenge", true],
    ["heading-body", "D.2 Latency and Execution Outcomes", true],
    ["heading-body", "D.3 Cost by Challenge", true],
    ["heading-body", "D.4 Per-Document Results", true],
    ["heading-body", "E.1 Case Selection", true],
    ["heading-body", "E.2 Examples", true],
    ["heading-body", "F.1 Document-Level Score Distributions", true],
    ["heading-body", "F.2 System Complementarity and Oracle Coverage", true],
    ["heading-body", "F.3 Reasoning-Effort Scaling", true],
    ["references", "count", false], // references.json has 26 entries; truth p10-11 prints 25 (entry 26 is paper.md line 478, '105. URL https://aclanthology.org/2025.emnlp-industry.105/.', the tail of entry [4] at line 456 that continues past a page break)
    ["references", "first entry", true],
    ["references", "last entry", false], // the last entry is that stray URL tail, not '[25] Boyang Zhang, Adrian Lyjak, ...'
    ["table-md", "Table 1", true],
    ["table-md", "Table 2", true],
    ["table-md", "Table 3", true],
    ["table-md", "Table 4", false], // no pipe table under its head (parts/table04.md is an empty code fence); truth p8 prints the table
    ["table-md", "Table 5", true],
    ["table-md", "Table 6", true],
    ["table-md", "Table 7", false], // no pipe table under its head (paper.md lines 1029-1035 hold an empty code fence); truth p27 prints the table
    ["table-md", "Table 8", true],
    ["table-md", "Table 9", true],
    ["table-md", "Table 10", true],
    ["table-md", "strays", true],
    ["text", "page 1", false], // line 13: the pdf-route note in this bundle's wording ("Equations: no LaTeX engine (not installed (…))"), which the writer no longer writes and the registry no longer lists, so its words read as paper text
    ["text", "page 2", true],
    ["text", "page 3", true],
    ["text", "page 4", true],
    ["text", "page 5", false], // line 206 '## ExtractBench Pro', words Figure 3 prints, as a heading; line 228 '- +': Figure 3 prints a '+', and an item holding only '+' is an empty nested list to a CommonMark parser, so the figure's list ends there and lines 229-235 read as running text
    ["text", "page 6", false], // line 279 'Md', 'Gd', line 291 'F1,d', line 303 'Cd' with no lowered-text notation; truth p6 prints M, G, F, C with a lowered d (F with 1,d)
    ["text", "page 7", true],
    ["text", "page 8", true],
    ["text", "page 9", true],
    ["text", "page 10", true],
    ["text", "page 11", false], // lines 474-475 'Štˇepán', 'Uˇriˇcáˇr', 'Matˇej', 'Jiˇrí', 'Grali´nski', 'Lipi´nski' (spacing accents); truth p11 prints the accented letters
    ["text", "page 12", false], // line 518 '## holdings[14].value' and line 520, Figure 6's question, before its head
    ["text", "page 13", false], // the rest of line 520; the heading 'A.2.1 Interpretation rules' on truth p13 is left out (line 518 has the JSON key)
    ["text", "page 14", true],
    ["text", "page 15", false], // lines 550-554 '## bookings[17].category' and Figure 7's question, before its head
    ["text", "page 16", false], // lines 580-582 '## weeks[0].other_points' and Figure 8's question, before its head
    ["text", "page 17", true],
    ["text", "page 18", false], // lines 619-621 '## dmas[10].customers' and Figure 9's question, before its head
    ["text", "page 19", true],
    ["text", "page 20", false], // lines 663-665 '## assemblies.bha_1.vibration_feet' and Figure 10's question, before its head
    ["text", "page 21", true],
    ["text", "page 22", false], // lines 706-708 '## gr.at_11262_ft' and Figure 11's question, before its head
    ["text", "page 23", true],
    ["text", "page 24", true],
    ["text", "page 25", true],
    ["text", "page 26", false], // lines 856-997: Table 6's cells as '- ' items under '**Table (unnumbered).**' (line 852); truth p27 prints them in Table 6, and its head at line 1003 holds Table 7's grid
    ["text", "page 27", true],
    ["text", "page 28", true],
    ["text", "page 29", true],
    ["text", "page 30", true],
    ["text", "page 31", true],
    ["text", "page 32", true],
    ["text", "page 33", true],
    ["figure-text", "Figure 1", true],
    ["figure-text", "Figure 2", true],
    ["figure-text", "Figure 3", false], // the same: '- ' items
    ["figure-text", "Figure 4", true],
    ["figure-text", "Figure 5", true],
    ["figure-text", "Figure 6", false], // the same: '- ' items
    ["figure-text", "Figure 7", false], // the same: '- ' items
    ["figure-text", "Figure 8", false], // the same: '- ' items
    ["figure-text", "Figure 9", false], // the same: '- ' items
    ["figure-text", "Figure 10", false], // the same: '- ' items
    ["figure-text", "Figure 11", false], // the same: '- ' items
    ["figure-text", "Figure 12", true],
    ["figure-text", "Figure 13", true],
    ["figure-text", "Figure 14", true],
    ["figure-text", "Figure 15", true],
    ["figure-text", "strays", true],
    ["display", "display 1", true],
    ["display", "strays", true],
    ["slot", "plot-value", true], // no pgfplots data block in the fixture
    ["slot", "page", true],
    ["slot", "page-list", true],
    ["slot", "pages", true],
    ["slot", "arxiv-id", false], // the header names the source file: the truth has an arXiv record, so its id is expected
    ["slot", "submitted", false], // the same: no submission date
    ["slot", "updated", true],
    ["slot", "categories", false], // the same: no categories
    ["slot", "licence", false], // the same: no licence
    ["slot", "arxiv-comment", true],
    ["slot", "authors", true],
    ["slot", "arxiv-title", true],
    ["slot", "source-file", true],
    ["slot", "bundle-path", false], // the fixture keeps paper.md, index.json, parts/, references.json and equations.json: none of the 11 files named (figures/, tables/, equations/) is in it
    ["slot", "bundle-paths", false], // the same: none of the 15 figures/ files is in the fixture
    ["slot", "figure-number", true],
    ["slot", "figure-label", true],
    ["slot", "figure-page", true],
    ["slot", "figure-phrase", true], // no pgfplots data block in the fixture
    ["slot", "plot-header", true],
    ["slot", "table-number", true],
    ["slot", "table-label", true],
    ["slot", "table-page", false], // line 363 says Table 3 is printed across pages 7-8; truth p7 prints it on one page (its part holds Table 4's p8 grid too)
    ["slot", "cell", true],
    ["slot", "column", true],
    ["slot", "column-number", true],
    ["slot", "equation-number", true],
    ["slot", "cite-label", false], // the 25 references are written without the reference-key form
    ["blocks", "declared forms", true],
    ...HYPHENS,
    ["accent", "Štěpán Šimsa", false], // paper.md line 474 reads 'Štˇepán' (caron as a separate U+02C7); truth p11
    ["accent", "Milan Šulc", true],
    ["accent", "Michal Uřičář", false], // paper.md line 474 reads 'Uˇriˇcáˇr'; truth p11
    ["accent", "Matěj Kocián", false], // paper.md line 474 reads 'Matˇej'; truth p11
    ["accent", "Matyáš Skalický", true],
    ["accent", "Jiří Matas", false], // paper.md line 474 reads 'Jiˇrí'; truth p11
    ["accent", "Mickaël Coustaty", true],
    ["accent", "Andrés Muñoz Garza", true],
    ["accent", "Filip Graliński", false], // paper.md line 475 reads "Grali´nski" (acute as U+00B4); truth p11
    ["accent", "Anna Wróblewska", true],
    ["accent", "Dawid Lipiński", false], // paper.md line 475 reads "Lipi´nski"; truth p11
    ["equation1", "Eq. (1)", true],
    ["break", "p1 Domains such as engineering and planning", false], // paper.md line 29 stops at 'like relational'; the rest ('diagrams, charts, and maps.') starts line 33; truth p1
    ["break", "p2 We examine their traces and mistakes and", false], // paper.md line 76 stops at 'develop intuitions'; 'for how future extraction systems may improve.' is line 78 (and line 76 reads 'ex-amine'); truth p2
    ["break", "p7 On weaker-performing systems, perfect do", true],
    ["break", "p7 For example, although Pulse Effort achie", false], // paper.md line 359 stops at 'extracts less'; 'than one-third as many documents perfectly.' is line 421; truth p7
    ["break", "p8 Coding agents also still struggled to pr", true],
    ["url-split", "urls", false], // paper.md lines 460, 467, 468, 474 and references.json entries hold 'https: //'; truth p10-11 prints unbroken URLs
  ];

  it("gives exactly these verdicts", () => {
    deepEqual(
      BASE.map((v) => [v.family, v.item, v.pass]),
      PINNED,
    );
  });

  it("names only hyphens the truth lists, and grades all 200", () => {
    for (const i of HYPHEN_FAILS) ok(HYPHEN_ITEMS.includes(i), i);
    equal(HYPHEN_FAILS.length, 41);
    equal(HYPHENS.length, 200);
  });

  it("gives every verdict a reason", () => {
    for (const v of BASE) ok(v.reason.length > 0, `${v.family} ${v.item}`);
  });

  it("gives each family as many verdicts as its truth entries call for", () => {
    const counts = familyCounts(BASE);
    for (const [f, want] of Object.entries(expectedCounts(TRUTH))) {
      const c = counts.get(f)!;
      equal(c.pass + c.fail, want, f);
    }
    equal(BASE.filter((v) => v.family === "coverage" || v.family === "truth").length, 0);
  });

  const cli = (...args: string[]) =>
    spawnSync(process.execPath, ["--import", "tsx", join(root, "scripts", "acceptance.ts"), ...args], { cwd: root, encoding: "utf8" });

  it("the CLI takes the paper id, prints the truth it chose, one line per verdict and every family's count, and exits 1", () => {
    const res = cli("2611.33791v1", FIXTURE);
    equal(res.status, 1);
    const lines = res.stdout.split("\n");
    equal(lines[0], `truth: ${truthFile("2611.33791v1")}`);
    equal(lines.filter((l) => /^(PASS|FAIL) /.test(l)).length, PINNED.length);
    ok(lines.includes("table: 11 verdicts, 7 pass, 4 fail"));
    ok(lines.includes("url-split: 1 verdicts, 0 pass, 1 fail"));
    ok(lines.includes("hyphen: 200 verdicts, 159 pass, 41 fail"));
    ok(lines.includes("truth: 0 verdicts, 0 pass, 0 fail"));
    ok(lines.includes("coverage: 0 verdicts, 0 pass, 0 fail"));
    const j = cli("2611.33791v1", FIXTURE, "--json");
    equal((JSON.parse(j.stdout) as Verdict[]).length, PINNED.length);
    equal(j.stderr.trim(), `truth: ${truthFile("2611.33791v1")}`);
  });

  it("the CLI fails a truth for another paper, and a bundle that names another paper", () => {
    const wrongTruth = cli("2611.33791v1", FIXTURE, "--truth", truthFile("2611.27106v1"));
    equal(wrongTruth.status, 1);
    ok(wrongTruth.stdout.includes("FAIL run truth id: the truth is for 2611.27106v1, not 2611.33791v1"));
    const wrongBundle = cli("2611.27106v1", FIXTURE);
    equal(wrongBundle.status, 1);
    ok(wrongBundle.stdout.includes("FAIL run bundle id: index.json names 2611.33791v1, not 2611.27106v1"));
    equal(cli(FIXTURE).status, 2);
    equal(cli("33791", FIXTURE).status, 2);
  });
});

describe("repair mutants: a FAIL on #38 turns into a PASS when the one defect is fixed", () => {
  const flips = (vs: Verdict[], family: string, item: string): void => {
    equal(pick(BASE, family, item).pass, false, `${family} ${item} fails on the fixture`);
    equal(pick(vs, family, item).pass, true, `${family} ${item}: ${pick(vs, family, item).reason}`);
  };

  it("table: Table 9's wrapped cell joined", () => {
    flips(mutant((d) => {
      edit(d, "parts/table09.md", replaceOnce("| Water loss audit |", "| Water loss audit 02 |"));
    }), "table", "Table 9");
  });

  it("table: Table 6's part holds a grid with its own header", () => {
    flips(mutant((d) => {
      writeFileSync(join(d, "parts/table06.md"), "| System | Minutes per document | Runs scoring 0 |\n|---|---|---|\n| A | 1 | 2 |\n");
    }), "table", "Table 6");
  });

  it("heading: A.2.1 present instead of the JSON key", () => {
    flips(mutant((d) => {
      edit(d, "paper.md", replaceOnce("## holdings[14].value", "#### A.2.1 Interpretation rules"));
    }), "heading", "A.2.1 Interpretation rules");
  });

  it("heading: 4, 4.1 and 4.2 back in printed order", () => {
    const vs = mutant((d) => {
      edit(d, "paper.md", (t) => {
        const lines = t.split("\n");
        const set = (n: number, text: string): void => {
          lines[n - 1] = text;
        };
        set(241, "## 4 ExtractBench Pro");
        set(253, "### 4.1 Benchmark Construction");
        set(297, "### 4.2 Evaluation Metrics");
        set(299, "## 5 Experiments");
        set(301, "### 5.1 Setup");
        return lines.join("\n");
      });
    });
    for (const h of ["4 ExtractBench Pro", "4.1 Benchmark Construction", "4.2 Evaluation Metrics"]) flips(vs, "heading", h);
  });

  it("heading: the extra headings made plain text", () => {
    flips(mutant((d) => {
      edit(d, "paper.md", (t) =>
        t
          .split("\n")
          .map((l) => (/^## (ExtractBench Pro|\w+\[\d+\]\.\w+|weeks\[0\]\.other_points|assemblies\.bha_1\.vibration_feet|gr\.at_11262_ft)$/.test(l) ? l.replace(/^## /, "") : l))
          .join("\n"));
    }), "heading", "extra headings");
  });

  it("heading-body: text under 5.1 Setup, and under A.2.2", () => {
    const vs = mutant((d) => {
      edit(d, "paper.md", replaceOnce("### 5.1 Setup\n", "### 5.1 Setup\n\nEvery system ran under the same budget.\n"));
      edit(d, "paper.md", replaceOnce("#### A.2.2 Custom terminology\n", "#### A.2.2 Custom terminology\n\nThe question asks for a defined term.\n"));
    });
    flips(vs, "heading-body", "5.1 Setup");
    flips(vs, "heading-body", "A.2.2 Custom terminology");
  });

  it("references: the stray entry dropped fixes the count and the last entry", () => {
    const vs = mutant(dropStrayReference);
    flips(vs, "references", "count");
    flips(vs, "references", "last entry");
  });

  it("hyphen: 'con-stitutes' joined", () => {
    flips(mutant((d) => {
      edit(d, "paper.md", replaceOnce("con-stitutes", "constitutes"));
    }), "hyphen", "p1 con-/stitutes");
  });

  it("accent: the detached caron replaced by the composed letter, in paper.md and references.json", () => {
    flips(mutant((d) => {
      edit(d, "paper.md", replaceOnce("Štˇepán Šimsa", "Štěpán Šimsa"));
      edit(d, "references.json", replaceOnce("Štˇepán Šimsa", "Štěpán Šimsa"));
    }), "accent", "Štěpán Šimsa");
  });

  it("break: the continuation rejoined", () => {
    flips(mutant((d) => {
      edit(d, "paper.md", (t) => {
        const lines = t.split("\n");
        const i = 28;
        if (!(lines[i] ?? "").endsWith("like relational")) throw new Error("line 29 changed");
        lines[i] += " diagrams, charts, and maps.";
        return lines.join("\n");
      });
    }), "break", "p1 Domains such as engineering and planning");
  });

  it("url-split: every 'https: //' joined", () => {
    flips(mutant(joinUrls), "url-split", "urls");
  });
});

describe("failing mutants: one change turns a PASS into a FAIL", () => {
  const breaks = (vs: Verdict[], family: string, item: string, reason?: RegExp): void => {
    const before = pick(BASE, family, item);
    const after = pick(vs, family, item);
    equal(before.pass, true, `${family} ${item} passes on the fixture`);
    equal(after.pass, false, `${family} ${item} should fail`);
    if (reason) ok(reason.test(after.reason), after.reason);
  };

  it("references: an entry dropped changes the count", () => {
    const vs = mutant((d) => {
      dropStrayReference(d);
      json(d, "references.json", (v) => v.splice(10, 1));
    });
    equal(pick(vs, "references", "count").pass, false);
    ok(/24 entries/.test(pick(vs, "references", "count").reason));
  });

  it("references: the first entry's start edited", () => {
    const vs = mutant((d) => json(d, "references.json", (v) => {
      v[0].printed = v[0].printed.replace("Anthropic. Claude code.", "Anthropic. Claude design.");
    }));
    breaks(vs, "references", "first entry");
  });

  it("accent: a name repaired in paper.md still fails on its broken form in references.json", () => {
    const v = pick(mutant((d) => edit(d, "paper.md", replaceOnce("Štˇepán Šimsa", "Štěpán Šimsa"))), "accent", "Štěpán Šimsa");
    equal(v.pass, false);
    ok(/^accent printed as a separate spacing mark beside the letter at references\.json entry 22/.test(v.reason), v.reason);
  });

  it("accent: a name broken only in references.json fails beside its right form in paper.md", () => {
    const vs = mutant((d) => edit(d, "references.json", replaceOnce("Milan Šulc", "Milan Šulc".normalize("NFD"))));
    breaks(vs, "accent", "Milan Šulc", /decomposed form at references\.json entry 22/);
  });

  it("table: a table object dropped from index.json fails the count", () => {
    const vs = mutant((d) => json(d, "index.json", (v) => {
      v.objects = v.objects.filter((o: { kind?: string; number?: unknown }) => !(o.kind === "table" && String(o.number) === "10"));
    }));
    breaks(vs, "table", "count", /9 table objects in index\.json, printed 10/);
  });

  it("hyphen: a kept compound broken at its own place only", () => {
    // paper.md keeps "multi-hop" at two other places; the PDF breaks it in "larger multi-/hop reasoning" (p24)
    const dropped = mutant((d) => edit(d, "paper.md", replaceOnce("larger multi-hop reasoning", "larger multihop reasoning")));
    breaks(dropped, "hyphen", "p24 multi-/hop", /the hyphen dropped: paper\.md reads "larger multihop reasoning"/);
    const split = mutant((d) => edit(d, "paper.md", replaceOnce("larger multi-hop reasoning", "larger multi- hop reasoning")));
    breaks(split, "hyphen", "p24 multi-/hop", /left broken before a space: paper\.md reads "larger multi- hop reasoning"/);
    const spaced = mutant((d) => edit(d, "paper.md", replaceOnce("larger multi-hop reasoning", "larger multi hop reasoning")));
    breaks(spaced, "hyphen", "p24 multi-/hop", /a space where the PDF has a hyphen/);
  });

  it("hyphen: a broken word left dangling before a figure", () => {
    const vs = mutant((d) => edit(d, "paper.md", replaceOnce("human review and", "human re-\n\n**Figure 9.** A caption.\n\nview and")));
    breaks(vs, "hyphen", "p1 re-/view", /left broken: paper\.md reads "human re-" with the rest of the word elsewhere/);
  });

  it("hyphen: a broken form at the anchor fails though the joined form is there too", () => {
    const vs = mutant((d) => edit(d, "paper.md", replaceOnce("human review and", "human review and human re-view and")));
    breaks(vs, "hyphen", "p1 re-/view", /the hyphen kept/);
  });

  it("accent: a character outside the BMP before a name moves no verdict", () => {
    const vs = mutant((d) => edit(d, "paper.md", (t) => `|\u{1D445}| ${t}`));
    deepEqual(vs.filter((v) => v.family === "accent"), BASE.filter((v) => v.family === "accent"));
  });

  it("accent: a composed name turned into NFD", () => {
    const vs = mutant((d) => edit(d, "paper.md", replaceOnce("Milan Šulc", "Milan Šulc".normalize("NFD"))));
    breaks(vs, "accent", "Milan Šulc", /decomposed/);
  });

  it("accent: an accent dropped", () => {
    const vs = mutant((d) => edit(d, "paper.md", replaceOnce("Matyáš Skalický", "Matyas Skalický")));
    breaks(vs, "accent", "Matyáš Skalický", /dropped/);
  });

  it("hyphen: a joined word re-split as 're- view'", () => {
    const vs = mutant((d) => edit(d, "paper.md", replaceOnce("human review and", "human re- view and")));
    breaks(vs, "hyphen", "p1 re-/view", /left broken before a space/);
  });

  it("hyphen: a joined word re-split as 're-view'", () => {
    const vs = mutant((d) => edit(d, "paper.md", replaceOnce("human review and", "human re-view and")));
    breaks(vs, "hyphen", "p1 re-/view", /the hyphen kept: paper\.md reads "human re-view and", where the PDF reads "human review and"/);
  });

  it("hyphen: a joined word dropped", () => {
    const vs = mutant((d) => edit(d, "paper.md", replaceOnce("human review and", "human and")));
    breaks(vs, "hyphen", "p1 re-/view", /"human review and" is not in paper\.md; "review" is, \d+ times, not between these words/);
  });

  it("hyphen: a kept compound split", () => {
    const vs = mutant((d) => edit(d, "paper.md", replaceAll("multi-hop", "multi- hop")));
    breaks(vs, "hyphen", "p24 multi-/hop", /left broken before a space/);
  });

  it("table: two tables' part files swapped", () => {
    const vs = mutant((d) => {
      const a = readFileSync(join(d, "parts/table01.md"), "utf8");
      const b = readFileSync(join(d, "parts/table02.md"), "utf8");
      writeFileSync(join(d, "parts/table01.md"), b);
      writeFileSync(join(d, "parts/table02.md"), a);
    });
    breaks(vs, "table", "Table 1");
    breaks(vs, "table", "Table 2");
  });

  it("table: a table's cell found in another table's grid is a pairing error", () => {
    const vs = mutant((d) => {
      const b = readFileSync(join(d, "parts/table01.md"), "utf8");
      writeFileSync(join(d, "parts/table02.md"), readFileSync(join(d, "parts/table02.md"), "utf8") + "\n" + b);
    });
    breaks(vs, "table", "Table 1", /also a whole cell of Table 2/);
  });

  it("table: a caption start edited", () => {
    const vs = mutant((d) => edit(d, "paper.md", replaceOnce("**Table 1.** Coverage of extraction", "**Table 1.** Overview of extraction")));
    breaks(vs, "table", "Table 1", /caption/);
  });

  it("table: a caption moved more than 8 lines away is not found", () => {
    const vs = mutant((d) => json(d, "index.json", (v) => {
      const o = v.objects.find((x: any) => x.kind === "table" && x.number === "1");
      o.line_start += 40;
      o.line_end += 40;
    }));
    breaks(vs, "table", "Table 1", /not found/);
  });

  it("heading: two headings swapped", () => {
    const vs = mutant((d) => edit(d, "paper.md", (t) =>
      t.replace("### 5.3 Results by Challenge", "@@A").replace("### 5.4 Trace Analysis", "### 5.3 Results by Challenge").replace("@@A", "### 5.4 Trace Analysis")));
    breaks(vs, "heading", "5.3 Results by Challenge", /out of order/);
    breaks(vs, "heading", "5.4 Trace Analysis", /out of order/);
    equal(pick(vs, "heading", "5.2 Overall Results").pass, true);
  });

  it("heading: a heading duplicated", () => {
    const vs = mutant((d) => edit(d, "paper.md", replaceOnce("### 5.5 Realism\n", "### 5.5 Realism\n\n### 5.5 Realism\n")));
    breaks(vs, "heading", "5.5 Realism", /2 times/);
  });

  it("heading: an extra heading added", () => {
    const vs = mutant((d) => edit(d, "paper.md", (t) => t + "\n## Appendix Z\n"));
    equal(pick(vs, "heading", "extra headings").pass, false);
  });

  it("heading: math spacing around a relation is typography, the symbols and numbers are not", () => {
    // 2611.33402v1 p11 prints "δ = 0.75" (TeX's math spacing); the TeX route copies the source's "δ=0.75"
    equal(normHeading("Prose guidance, δ=0.75 (excerpt)."), normHeading("Prose guidance, δ = 0.75 (excerpt)."));
    equal(normHeading("for k ≤ 3"), normHeading("for k≤3"));
    notEqual(normHeading("δ = 0.75"), normHeading("δ = 0.7 5"));
    notEqual(normHeading("δ = 0.75"), normHeading("δ ≤ 0.75"));
    notEqual(normHeading("a - b"), normHeading("a-b"));
    // the section number is read before the spacing goes
    equal(normHeading("1. < foo"), normHeading("1 < foo"));
  });

  it("heading: a heading inside a code fence is not a heading", () => {
    const vs = mutant((d) => edit(d, "paper.md", (t) => t + "\n```text\n# Not a heading\n```\n"));
    equal(pick(vs, "heading", "extra headings").pass, pick(BASE, "heading", "extra headings").pass);
  });

  it("heading-body: a body line deleted under a heading", () => {
    const vs = mutant((d) => edit(d, "paper.md", (t) => {
      const lines = t.split("\n");
      const i = lines.findIndex((l) => l === "### 3.1 Task Definition");
      lines.splice(i + 1, 3); // the blank line, the one paragraph, the blank line
      return lines.join("\n");
    }));
    breaks(vs, "heading-body", "3.1 Task Definition");
  });

  it("equation1: one glyph changed", () => {
    const vs = mutant((d) => json(d, "equations.json", (v) => {
      v[0].glyphs = v[0].glyphs.replace("Md + Gd", "Md - Gd");
    }));
    breaks(vs, "equation1", "Eq. (1)");
  });

  it("equation1: a LaTeX-only entry passes, then fails on an unknown command", () => {
    const latex = "F_{1,d}=\\frac{2C_d}{M_d+G_d}.";
    const good = mutant((d) => json(d, "equations.json", (v) => {
      v[0].glyphs = null;
      v[0].latex = latex;
    }));
    equal(pick(good, "equation1", "Eq. (1)").pass, true);
    const bad = mutant((d) => json(d, "equations.json", (v) => {
      v[0].glyphs = null;
      v[0].latex = "F_{1,d}=\\frac{2C_d}{M_d+G_d}\\foo.";
    }));
    breaks(bad, "equation1", "Eq. (1)", /unknown LaTeX command \\foo/);
  });

  it("equation1: no entry numbered 1 fails", () => {
    const vs = mutant((d) => json(d, "equations.json", (v) => {
      v[0].number = "2";
    }));
    breaks(vs, "equation1", "Eq. (1)", /no entry numbered/);
  });

  it("break: a sentence cut in two by an inserted line", () => {
    const vs = mutant((d) => edit(d, "paper.md", replaceOnce("still struggled to provide", "still struggled\n\nTable 11. A float.\n\nto provide")));
    breaks(vs, "break", "p8 Coding agents also still struggled to pr");
  });

  it("break: a footnote reference inside a sentence does not cut it", () => {
    const vs = mutant((d) => edit(d, "paper.md", replaceOnce("still struggled to provide", "still struggled[^3] to provide")));
    equal(pick(vs, "break", "p8 Coding agents also still struggled to pr").pass, true);
  });

  it("url-split: one 'https://' changed to 'https: //' on an otherwise repaired bundle", () => {
    const clean = mutant(joinUrls);
    equal(pick(clean, "url-split", "urls").pass, true);
    const vs = mutant((d) => {
      joinUrls(d);
      edit(d, "paper.md", replaceOnce("https://", "https: //"));
    });
    equal(pick(vs, "url-split", "urls").pass, false);
    const vs2 = mutant((d) => {
      joinUrls(d);
      edit(d, "paper.md", replaceOnce("https://", "https:/ /"));
    });
    equal(pick(vs2, "url-split", "urls").pass, false);
  });

  it("url-split: a split URL only in references.json fails", () => {
    const vs = mutant((d) => {
      joinUrls(d);
      edit(d, "references.json", replaceOnce("https://", "https:\\n//"));
    });
    const v = pick(vs, "url-split", "urls");
    equal(v.pass, false);
    ok(/references\.json entry/.test(v.reason), v.reason);
  });
});

describe("no silent passes", () => {
  it("a missing file or object is a FAIL with a reason, in every family that needs it", () => {
    const vs = mutant((d) => {
      for (const f of ["paper.md", "index.json", "references.json", "equations.json"]) rmSync(join(d, f));
    });
    equal(vs.length, BASE.length);
    for (const v of vs) {
      equal(v.pass, false, `${v.family} ${v.item}`);
      ok(/missing/.test(v.reason), `${v.family} ${v.item}: ${v.reason}`);
    }
  });

  it("a family whose truth is null or [] gives no verdicts, and the table count still compares", () => {
    const text = { id: "x", pages: 1, tables: [], figures: [], displays: [], equation_numbers: [], runs: [] };
    const empty: GroundTruth = { id: "x", pages: 1, tables: { count: 0, items: [] }, headings: [], references: null, line_end_hyphens: [], accented_names: null, breaks: [], equation1: null, arxiv: null, text };
    const vs = checkBundle(FIXTURE, empty);
    const fixed = new Set(["table-md", "text", "figure-text", "display", "slot", "blocks"]);
    deepEqual(vs.filter((v) => !fixed.has(v.family)).map((v) => [v.family, v.item, v.pass]), [["table", "count", false], ["url-split", "urls", false]]);
    // what needs no truth entry still gives its verdicts: the strays, one per page, one per slot type, the declared forms
    deepEqual(vs.filter((v) => fixed.has(v.family)).map((v) => [v.family, v.item]), [
      ["table-md", "strays"], ["text", "page 1"], ["figure-text", "strays"], ["display", "strays"],
      ...slotFamilyItems(true).map((t) => ["slot", t]), ["blocks", "declared forms"],
    ]);
    equal(checkBundle(FIXTURE, { ...empty, tables: null })[0]?.reason, "10 table objects in index.json, printed 0");
  });

  it("a truth field left out fails, and nothing else runs", () => {
    const { breaks: _left, ...partial } = TRUTH;
    deepEqual(checkBundle(FIXTURE, partial).map((v) => [v.family, v.item, v.pass]), [["truth", "breaks", false]]);
    deepEqual(checkBundle(FIXTURE, {}).map((v) => v.item), [...TRUTH_FIELDS, "text"]);
    deepEqual(checkBundle(FIXTURE, { ...TRUTH, references: { count: 25 } as never }).map((v) => [v.family, v.item]), [["truth", "references"]]);
  });

  it("a truth that leaves out references.numbered, the arXiv record or one of its keys fails, and nothing else runs", () => {
    // left out, numbered would read as false, an author-year list, and pass every key slot as "it prints no key"
    const { numbered: _n, ...refs } = TRUTH.references!;
    const noNumbered = checkBundle(FIXTURE, { ...TRUTH, references: refs as never });
    deepEqual(noNumbered.map((v) => [v.family, v.item, v.pass]), [["truth", "references", false]]);
    ok(/numbered \(true or false\)/.test(noNumbered[0]?.reason ?? ""), noNumbered[0]?.reason);
    // left out, the record would pass every arXiv slot as "not covered"
    const { arxiv: _a, ...noArxiv } = TRUTH;
    deepEqual(checkBundle(FIXTURE, noArxiv).map((v) => [v.family, v.item, v.pass]), [["truth", "arxiv", false]]);
    // a key left out would read as "arXiv gives none"; null is how the record says so
    const { updated: _u, ...noUpdated } = TRUTH.arxiv!;
    const vs = checkBundle(FIXTURE, { ...TRUTH, arxiv: noUpdated as never });
    deepEqual(vs.map((v) => [v.family, v.item, v.pass]), [["truth", "arxiv", false]]);
    equal(vs[0]?.reason, "needs updated (a string or null); a key left out is not the value null");
    deepEqual(truthProblems({ ...TRUTH, arxiv: { ...TRUTH.arxiv!, updated: null } }), []);
    deepEqual(truthProblems({ ...TRUTH, arxiv: { ...TRUTH.arxiv!, authors: "Ada" as never } }).map((v) => v.item), ["arxiv"]);
    // a paper with no arXiv record says so with null
    deepEqual(truthProblems({ ...TRUTH, arxiv: null }), []);
  });

  it("equation1: scripts the truth marks unordered match in either order; any other swap still fails", () => {
    equal(symbolsMatch("ztr=f", "zrt=f", [["r", "t"]]), true);
    equal(symbolsMatch("zrt=f", "zrt=f", [["r", "t"]]), true);
    equal(symbolsMatch("z1−rt", "zr−1t", [["r−1", "t"]]), false); // a run keeps its own order
    equal(symbolsMatch("ztr−1", "zr−1t", [["r−1", "t"]]), true);
    equal(symbolsMatch("zrt=fθ", "zrt=θf", [["r", "t"]]), false);
    equal(symbolsMatch("ztr=f", "zrt=f"), false);
    const eq = (symbols: string, unordered?: string[][]): Verdict =>
      pick(checkBundle(FIXTURE, { ...TRUTH, equation1: { symbols, ...(unordered ? { unordered } : {}) } }), "equation1", "Eq. (1)");
    // the fixture's Eq. (1) reads "F1,d=2CdMd+Gd."
    equal(eq("F1,d=2CdMd+dG.", [["d", "G"]]).pass, true);
    equal(eq("F1,d=2CdMd+dG.").pass, false);
    equal(eq("F1,d=C2dMd+dG.", [["d", "G"]]).pass, false);
    ok(/is not once/.test(eq("F1,d=2CdCd+Gd.", [["C", "d"]]).reason));
    deepEqual(truthProblems({ ...TRUTH, equation1: { symbols: "x", unordered: [["x"]] } }).map((v) => v.item), ["equation1"]);
  });

  it("an unparseable grid fails", () => {
    const vs = mutant((d) => writeFileSync(join(d, "parts/table02.md"), "not a table\n"));
    equal(pick(vs, "table", "Table 2").pass, false);
    ok(/no grid rows/.test(pick(vs, "table", "Table 2").reason));
  });
});

describe("LaTeX reduction", () => {
  it("reduces each truth file's own LaTeX description to the symbols the truth records", () => {
    let n = 0;
    for (const f of readdirSync(join(root, "test", "fixtures", "ground-truth")).filter((n) => n.endsWith(".json"))) {
      const t = JSON.parse(readFileSync(join(root, "test", "fixtures", "ground-truth", f), "utf8")) as {
        id: string;
        equation1: { symbols: string; description: string } | null;
      };
      if (!t.equation1) continue;
      equal(foldSymbols(latexToSymbols(t.equation1.description)), foldSymbols(t.equation1.symbols), t.id);
      n++;
    }
    equal(n, 5);
  });

  it("refuses a command it does not know", () => {
    let msg = "";
    try {
      latexToSymbols("\\mathfrak{x}");
    } catch (e) {
      msg = (e as Error).message;
    }
    equal(msg, "unknown LaTeX command \\mathfrak");
  });

  it("reads 2611.33896v1 Eq. (1), written with old-style font switches, as the truth's symbols, bold letters bold", () => {
    const latex = "{\\bf z}^t_r = f_\\theta\\bigl({\\bf z}^t_{r-1};\\,{\\bf c}^{<t}_r\\bigr), \\qquad r=1,\\dots,R,";
    const got = foldSymbols(latexToSymbols(latex));
    const truth = foldSymbols("𝐳rt=fθ(𝐳r−1t;𝐜r<t),r=1,…,R,");
    // the source writes ^t_r where the truth reads the subscript first; the truth marks those pairs unordered
    equal(got, "𝐳tr=fθ(𝐳tr−1;𝐜<tr),r=1,...,R,");
    equal(symbolsMatch(got, truth, [["r", "t"], ["r−1", "t"], ["r", "<t"]]), true);
    // the PDF prints the z and c in LMRoman10-Bold: plain letters are other symbols
    equal(symbolsMatch(foldSymbols(latexToSymbols(latex.replace(/\\bf /g, ""))), truth, [["r", "t"], ["r−1", "t"], ["r", "<t"]]), false);
  });

  it("an old-style switch acts to the end of its group; \\cal maps letters through the \\mathcal table", () => {
    for (const f of ["it", "rm", "tt"]) {
      equal(latexToSymbols(`{\\${f} a} b`), latexToSymbols("a b"), f);
      equal(latexToSymbols(`\\${f} a b`), latexToSymbols("a b"), f);
    }
    for (const f of ["mathit", "mathtt", "mathrm", "operatorname"]) equal(latexToSymbols(`\\${f}{a} b`), latexToSymbols("a b"), f);
    // bold and sans-serif letters and digits are Unicode's mathematical ones, kept by the folds
    equal(latexToSymbols("{\\bf a1} b"), "𝐚𝟏 b");
    equal(latexToSymbols("\\bf a \\sf b"), "𝐚 𝖻");
    equal(latexToSymbols("\\mathbf{Zz9}\\mathsf{Ce}\\mathbf x"), "𝐙𝐳𝟗𝖢𝖾𝐱");
    equal(latexToSymbols("{\\bf z \\mathrm{d} \\theta \\max} z"), "𝐳 d θ max z");
    equal(latexToSymbols("{\\bf \\mathbb{E} \\bar z}"), "𝔼 𝐳̄");
    equal(foldSymbols("𝐳𝖢"), "𝐳𝖢");
    equal(latexToSymbols("{\\cal L} x"), "ℒ x");
    equal(latexToSymbols("{\\cal L} x"), latexToSymbols("\\mathcal{L} x"));
    equal(latexToSymbols("{\\cal LD}x"), "ℒ𝒟x");
    // only the letters typed in the group: a command's own letters keep their font, and the group ends the switch
    equal(latexToSymbols("{\\cal L_\\theta \\mathrm{d} \\max {W}} L"), "ℒθ d max 𝒲 L");
    let msg = "";
    try {
      latexToSymbols("{\\cal Q}");
    } catch (e) {
      msg = (e as Error).message;
    }
    equal(msg, "unknown LaTeX command \\cal{Q}");
  });
});

describe("checks on the other truth files stay well-formed", () => {
  it("every truth file loads, has every field of the right type, and is named for its id", () => {
    for (const f of readdirSync(join(root, "test", "fixtures", "ground-truth")).filter((n) => n.endsWith(".json"))) {
      const t = loadTruth(join(root, "test", "fixtures", "ground-truth", f));
      deepEqual(truthProblems(t), [], f);
      // without its grid, hyphen and text files, a paper with tables and hand-read hyphens fails the truth check
      const bare = JSON.parse(readFileSync(join(root, "test", "fixtures", "ground-truth", f), "utf8")) as GroundTruth;
      deepEqual(truthProblems(bare).map((v) => v.item), ["table_grids", "hyphens", "text"], f);
      for (const k of TRUTH_FIELDS) ok(k in t, `${f}: ${k}`);
      equal(`${t.id}.json`, f);
      ok(t.tables?.items && t.tables.items.length > 0, f);
      ok(t.headings && t.headings.length > 0, f);
      ok(t.references, f);
    }
  });
});

describe("text normalization and whole cells", () => {
it("compares words under NFKC, and cells as table-cells does with the PDF route's script markup unwrapped", () => {
  // 2611.26897v1's PDF sets |R| in mathematical italic (U+1D445) and the bundle copies it
  equal(normCell("|\u{1D445}|"), "|R|");
  deepEqual(tokens("|\u{1D445}| is the number"), ["r", "is", "the", "number"]);
  // 2611.33402v1's Table 2 prints a raised double dagger after "Planning"
  equal(normCell("Planning^{\u2021}"), "Planning\u2021");
  // a bundle's cell reads as it renders, emphasis unwrapped; the truth's cell is read as written
  equal(parseGrid("| q_{L} **bold** |")[0]?.[0], "qL bold");
  equal(normCell("q_{L} **bold**"), "qL **bold**");
  // 2611.33402v1's Tables 2, 5, 6 and 10 print q_ℒ and q_𝒲 (\mathcal): a cell written q_L is another cell
  equal(normCell("q_{ℒ}"), "qℒ");
  ok(normCell("q_{ℒ}") !== normCell("q_{L}"));
  equal(gridHasCell([["q_{𝒲}"]], "q_{𝒲}"), true);
  equal(gridHasCell([["q_{W}"]], "q_{𝒲}"), false);
  // a digit of any face is the digit
  equal(normCell("𝟎.𝟖𝟓"), "0.85");
});

it("reads the math alphabets in a cell as table-cells does: 𝐳 is not z, and **z** is z", () => {
  // \mathbf{z} prints another glyph from z, as \mathcal{L} does from L; bold emphasis around a plain letter is the letter
  equal(gridHasCell([["Ours", "𝐳"]], "𝐳"), true);
  equal(gridHasCell([["Ours", "z"]], "𝐳"), false);
  equal(gridHasCell([["Ours", "𝐳"]], "z"), false);
  equal(gridHasCell(parseGrid("| Ours | **z** |"), "z"), true);
  equal(gridHasCell(parseGrid("| Ours | *z* |"), "z"), true);
  // every math-alphabet character, kept or folded, reads the same in both readers of a cell
  for (const c of [...KEPT.cells.keys(), ...CELL_FOLDS]) {
    equal(normCell(c), cellKey(c), `U+${(c.codePointAt(0) as number).toString(16).toUpperCase()}`);
    equal(normCell(`x${c}y`), cellKey(`x${c}y`), `U+${(c.codePointAt(0) as number).toString(16).toUpperCase()} between letters`);
  }
});

it("reads a cell one way in both table families, apart from raised and lowered runs, which the table family reads as text", () => {
  const unwrap = (k: string): string => k.replace(/[\^_]\{([^{}]*)\}/g, "$1");
  const hex = (c: number): string => `U+${c.toString(16).toUpperCase().padStart(4, "0")}`;
  const differ: string[] = [];
  // every code point of the BMP, the math alphabets (Mathematical Alphanumeric Symbols, Arabic Mathematical Alphabetic
  // Symbols), and the segmented and outlined digits, alone and between letters
  const ranges: Array<[number, number]> = [[0x0, 0xffff], [0x1d400, 0x1d7ff], [0x1ee00, 0x1eeff], [0x1fbf0, 0x1fbf9], [0x1ccf0, 0x1ccf9]];
  for (const [lo, hi] of ranges)
    for (let c = lo; c <= hi; c++) {
      if (c >= 0xd800 && c <= 0xdfff) continue;
      const ch = String.fromCodePoint(c);
      for (const s of [ch, `x${ch}y`]) if (normCell(s) !== unwrap(cellKey(s))) differ.push(`${hex(c)} in ${JSON.stringify(s)}`);
    }
  deepEqual(differ, []);
  // NFKC's other folds are not cell folds, in either family: ① is not 1, µ is not μ
  const nfkcOnly: Array<[string, string]> = [["①", "1"], ["µ", "μ"], ["℃", "°C"], ["№", "No"], ["™", "TM"], ["ℵ", "א"], ["\u{1FBF1}", "1"], ["\u{1CCF1}", "1"]];
  for (const [printed, other] of nfkcOnly) {
    notEqual(normCell(printed), normCell(other), `${printed} and ${other}`);
    notEqual(cellKey(printed), cellKey(other), `${printed} and ${other}`);
  }
  // a bundle's cell reads as it renders in both: paired emphasis and code spans unwrapped, then escapes undone; a lone
  // star, an underscore inside a word and an unpaired run stay
  const markup = ["__z__", "_𝐳_", "**z", "\\*\\*z\\*\\*", "**z**", "*z*", "`z`", "419*", "5.1*–6.2*", "provider\\_calls", "Pattern \\ Final", "a\\\\b", "x^{2}", "q_{ℒ}"];
  for (const raw of markup) equal(parseGrid(`| ${raw} |`)[0]?.[0], unwrap(cellKey(renderedCell(raw))), raw);
  deepEqual(
    ["__z__", "_𝐳_", "**z", "\\*\\*z\\*\\*", "419*", "provider\\_calls"].map((raw) => parseGrid(`| ${raw} |`)[0]?.[0]),
    ["z", "𝐳", "**z", "**z**", "419*", "provider_calls"],
  );
});

it("holds a cell only whole; one side of a slashed cell counts only in the table's own header row", () => {
  const grid = [["Model", "Group / Drafter"], ["GPT-5.6 Sol", "0.81 / 0.41"]];
  // another table's slashed data cell is not a whole 0.81 (2611.27139v1 Table 13 against Table 4)
  equal(gridHasCell(grid, "0.81"), false);
  equal(gridHasCell(grid, "0.81", true), false);
  equal(gridHasCell(grid, "0.81 / 0.41"), true);
  // the TeX route's flattened header "Group / Drafter" holds Drafter for the table's own check only
  equal(gridHasCell(grid, "Drafter", true), true);
  equal(gridHasCell(grid, "Drafter"), false);
});
});

describe("public wording in the acceptance files", () => {
  // The repo is public: a check, its tests and the truth's notes state each rule, and never cite it by who decided it
  // or by a label from a private thread. The pattern is spelled in pieces so that this file doesn't match itself.
  const label = new RegExp(["coordin" + "ator", "\\brul" + "ing\\b", "\\brul" + "ed\\b", "\\bQ[1-9] rul" + "ing"].join("|"), "i");
  // nor by the working session or the model that wrote or reviewed it, in the code, the tests and this branch's notes
  // (the fixtures README is read in its own change)
  const session = new RegExp(["\\bla" + "nes?\\b", "\\b(?:Son" + "net|Op" + "us|Fab" + "le|Hai" + "ku)\\b"].join("|"), "i");
  // The names of models and products that papers print, and that tests and truth builders quote as printed text (a
  // model with its version as a table row, a reference to a product), are read where a file speaks for itself: its
  // comments, docstrings, identifiers and test titles, with the text of every other string and regular expression
  // blanked (spokenTs, spokenPy); and this branch's notes whole.
  const printed = new RegExp("\\b(?:Cla" + "ude|Cod" + "ex|G" + "PT|Gem" + "ini)\\b", "i");
  const TITLED = new Set(["describe", "it", "test"]);
  const blank = (out: string[], from: number, to: number): void => {
    for (let i = from; i < to; i++) if (out[i] !== "\n") out[i] = " ";
  };
  /** A TypeScript file with the text of each string, template piece and regular expression blanked, but a test's title. */
  const spokenTs = (f: string, text: string): string => {
    const sf = ts.createSourceFile(f, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
    const out = text.split("");
    const titled = (n: ts.Node): boolean => {
      const call = n.parent;
      if (!call || !ts.isCallExpression(call) || call.arguments[0] !== n) return false;
      const callee = ts.isPropertyAccessExpression(call.expression) ? call.expression.expression : call.expression;
      return ts.isIdentifier(callee) && TITLED.has(callee.text);
    };
    const visit = (n: ts.Node): void => {
      const literal = ts.isStringLiteral(n) || ts.isNoSubstitutionTemplateLiteral(n) || ts.isTemplateLiteralToken(n) || ts.isRegularExpressionLiteral(n);
      if (literal && !titled(n)) blank(out, n.getStart(sf) + 1, n.end - 1);
      ts.forEachChild(n, visit);
    };
    visit(sf);
    return out.join("");
  };
  /**
   * A Python file with the text of each string literal blanked, but a docstring (a triple-quoted string that starts its
   * line); comments are kept. String prefixes, the four quote forms and backslash escapes are read as Python reads them.
   */
  const spokenPy = (text: string): string => {
    const out = text.split("");
    let i = 0;
    while (i < text.length) {
      if (text[i] === "#") {
        while (i < text.length && text[i] !== "\n") i++;
        continue;
      }
      const m = /^([rRbBuUfF]{0,2})('{3}|"{3}|'|")/.exec(text.slice(i, i + 5));
      if (m && !/\w/.test(text[i - 1] ?? "")) {
        const q = m[2] as string;
        const start = i + m[0].length;
        let j = start;
        while (j < text.length && !text.startsWith(q, j) && !(q.length === 1 && text[j] === "\n")) j += text[j] === "\\" ? 2 : 1;
        const docstring = q.length === 3 && text.slice(text.lastIndexOf("\n", i - 1) + 1, i).trim() === "";
        if (!docstring) blank(out, start, Math.min(j, text.length));
        i = j + q.length;
        continue;
      }
      i++;
    }
    return out.join("");
  };
  // implementation-notes.md from this branch's heading to the next level-2 heading; the sections before it are read
  // when the whole file is
  const NOTES_HEAD = "## Text truth: every printed word with its class (2026-12-11, branch `extract/acceptance-text`)";
  const root = join(dirname(fileURLToPath(import.meta.url)), "..");
  const files = [
    ...readdirSync(join(root, "lib")).filter((f) => /^acceptance.*\.ts$/.test(f)).map((f) => join("lib", f)),
    ...readdirSync(join(root, "test")).filter((f) => /^acceptance.*\.test\.ts$/.test(f)).map((f) => join("test", f)),
    join("scripts", "acceptance.ts"),
    join("test", "support", "blocks_conformance.py"),
    join("test", "fixtures", "README.md"),
    ...["hyphens", "text"].flatMap((d) =>
      readdirSync(join(root, "test", "fixtures", "ground-truth", d)).filter((f) => f.endsWith(".py")).map((f) => join("test", "fixtures", "ground-truth", d, f))),
  ];
  /** Lines of `files` (read through `read`) and of this branch's part of `notesText` that cite a rule by a label or a decider. */
  const wordingHits = (read: (f: string) => string, notesText: string): string[] => {
    const hit = (f: string, l: string): boolean => label.test(l) || (f.endsWith("README.md") ? false : session.test(l));
    const hits = files.flatMap((f) => {
      const text = read(f);
      const spoken = (f.endsWith(".ts") ? spokenTs(f, text) : f.endsWith(".py") ? spokenPy(text) : text).split("\n");
      return text.split("\n").flatMap((l, i) =>
        hit(f, l) || (!f.endsWith("README.md") && printed.test(spoken[i] as string)) ? [`${f}:${i + 1}: ${l.trim().slice(0, 100)}`] : []);
    });
    const notes = notesText.split("\n");
    const from = notes.indexOf(NOTES_HEAD);
    if (from < 0) return [...hits, `implementation-notes.md has no line ${NOTES_HEAD}`];
    const after = notes.findIndex((l, i) => i > from && l.startsWith("## "));
    const to = after < 0 ? notes.length : after;
    if (to - from <= 400) return [...hits, `this branch's notes run ${to - from} lines, from L${from + 1}`];
    for (let i = from; i < to; i++) {
      const l = notes[i] as string;
      if (hit("implementation-notes.md", l) || printed.test(l)) hits.push(`implementation-notes.md:${i + 1}: ${l.trim().slice(0, 100)}`);
    }
    return hits;
  };
  it("state each rule, with no label or decider", () => {
    ok(files.length >= 15, files.join(", "));
    deepEqual(wordingHits((f) => readFileSync(join(root, f), "utf8"), readFileSync(join(root, "implementation-notes.md"), "utf8")), []);
  });
  it("state each rule: the check flags a model named in a file and in this branch's part of the notes, and only there", () => {
    const model = "Son" + "net";
    const part = Array.from({ length: 450 }, (_v, i) => `A plain line ${i}.`);
    part[300] = `A ${model} check of the change found two defects.`;
    const notes = ["# Notes", `A ${model} line before the part.`, NOTES_HEAD, ...part, "## The next part", `A ${model} line after it.`].join("\n");
    const first = files[0] as string;
    deepEqual(wordingHits((f) => (f === first ? `x\nA ${model} review said so.` : ""), notes), [
      `${first}:2: A ${model} review said so.`,
      `implementation-notes.md:304: A ${model} check of the change found two defects.`,
    ]);
    deepEqual(wordingHits(() => "", notes.replace(NOTES_HEAD, "## Some other part")), [`implementation-notes.md has no line ${NOTES_HEAD}`]);
    // a part that runs 400 lines or fewer is the heading found in the wrong place, or the part cut short
    const short = ["# Notes", "x", NOTES_HEAD, ...part.slice(0, 300), "## The next part"].join("\n");
    deepEqual(wordingHits(() => "", short), ["this branch's notes run 301 lines, from L3"]);
    deepEqual(wordingHits(() => "", ["# Notes", "x", NOTES_HEAD, ...part.slice(0, 398), "## The next part"].join("\n")), ["this branch's notes run 399 lines, from L3"]);
  });
  it("state each rule: a model papers print is flagged where a file speaks for itself, not in the printed text it quotes", () => {
    const [g, c, cl, ge] = ["G" + "PT", "Cod" + "ex", "Cla" + "ude", "Gem" + "ini"];
    const tsFile = files.find((f) => f.endsWith(".test.ts")) as string;
    const pyFile = files.find((f) => f.endsWith(".py")) as string;
    const tsText = [
      `const rows = [["${g}-5.6", "0.81"], ["${c} ${g}-6 Luna", "0.7"]];`,
      `const ref = \`Anthropic. ${cl} code. \${rows}\`;`,
      `// A ${ge} review found two defects.`,
      `it("reads the row as a ${c} check would", () => ok(true));`,
      `const ${g} = rows;`,
      `/* rows ${cl} wrote */`,
      `ok(/printed "${g}-5\\.6"/.test(ref));`,
    ].join("\n");
    const q3 = '"'.repeat(3);
    const pyText = [
      `ROWS = {(5, 3, "${g.toLowerCase()}-5 6 luna"): 'a label', (1, 4, r"\\"${cl} code\\""): ${q3}a ${c} row${q3}}`,
      `def rows():`,
      `    ${q3}Read as the ${ge} pass said.${q3}`,
      `    return ROWS  # rows ${cl} wrote`,
      `SKIP = b'${g}' + f"${c}{ROWS}"`,
    ].join("\n");
    const part = Array.from({ length: 450 }, (_v, i) => `A plain line ${i}.`);
    part[10] = `The ${ge} model's table is read as printed.`;
    const notes = ["# Notes", NOTES_HEAD, ...part, "## The next part"].join("\n");
    deepEqual(wordingHits((f) => (f === tsFile ? tsText : f === pyFile ? pyText : ""), notes), [
      `${tsFile}:3: // A ${ge} review found two defects.`,
      `${tsFile}:4: it("reads the row as a ${c} check would", () => ok(true));`,
      `${tsFile}:5: const ${g} = rows;`,
      `${tsFile}:6: /* rows ${cl} wrote */`,
      `${pyFile}:3: ${q3}Read as the ${ge} pass said.${q3}`,
      `${pyFile}:4: return ROWS  # rows ${cl} wrote`,
      `implementation-notes.md:13: The ${ge} model's table is read as printed.`,
    ]);
  });
});
