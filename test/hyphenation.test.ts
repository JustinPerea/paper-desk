import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { hasPython, runPython } from "./support/python";

/**
 * How the PDF route joins a paragraph's printed lines (harness/hyphenation.py) and merges TeX's spacing accents into
 * their letters (pdftext.compose_accents). A line-end hyphen either splits one word ("con-" + "stitutes") or belongs
 * to a compound ("multi-" + "hop"); a URL broken across lines ("https:" + "//arxiv.org/…") goes on without a space.
 *
 * test/fixtures/line-end-hyphens.json holds every line-end hyphen the six papers' ground truth lists, with the counts
 * the harness's Evidence gives for it from that paper's text lines: how often the joined word, the hyphenated pair
 * and each half are printed inside a line. test/support/hyphenation-cases.py runs the harness modules on them, and
 * the places assemble_pdf.py joins boxes across a column or page change and normalises a line's text.
 */
const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const HARNESS = join(ROOT, "agent/subagents/extractor/sandbox/workspace/paper_extract/harness");

type Counts = { joined?: number; hyphenated?: number; first?: number; second?: number };
/** A reference block as assemble_pdf.ref_geometry gives it: its text, page, the page's width and each line's x0. */
type RefBlock = { text: string; geo: { page: number; width: number; xs: number[] } | null };
type Decide = { token: string; next: string; counts?: Counts };
type Request = {
  decide?: Decide[];
  url?: ([string, string] | [string, string, Record<string, number>])[];
  join?: { lines: string[]; counts?: Record<string, number> }[];
  accents?: [string, number, number][][];
  long?: number[];
  carry?: { para: string | null; text: string; counts?: Record<string, number> }[];
  refs?: { refs: (string | RefBlock)[]; numbered: boolean; counts?: Record<string, number> }[];
  footnote?: string[];
  refline?: string[];
  fnentry?: [string, number, number[]][];
  headless?: string[][];
  fold?: string[];
  clip?: [string, number, number][][];
  box?: string[][];
};
type Result = {
  decide: [string, string][];
  url: boolean[];
  join: string[];
  accents: string[];
  long: [number, boolean][];
  carry: (string | null)[];
  refs: string[][];
  footnote: boolean[];
  refline: string[];
  fnentry: boolean[];
  headless: { out: string[]; keyed: number }[];
  keyed: { label: string; printed: string[] }[];
  fold: string[];
  clip: string[][];
  box: string[][];
};

function run(req: Request): Result {
  const r = runPython([join(ROOT, "test/support/hyphenation-cases.py"), HARNESS], { input: JSON.stringify(req) });
  assert.equal(r.status, 0, r.stderr);
  return JSON.parse(r.stdout) as Result;
}

const skip = !hasPython && "no python3 on this machine";

type Truth = { paper: string; printed: string; word: string; token: string; next: string; expect: string; counts: Counts };
const TRUTH = JSON.parse(readFileSync(join(ROOT, "test/fixtures/line-end-hyphens.json"), "utf8")) as Truth[];

test("every line-end hyphen in the six papers' ground truth is joined or kept as printed", { skip }, () => {
  assert.equal(TRUTH.length, 47);
  const out = run({ decide: TRUTH });
  const wrong = TRUTH.flatMap((c, k) => {
    const [got, why] = out.decide[k] ?? ["missing", ""];
    return got === c.expect ? [] : [`${c.paper} ${c.printed}: ${got}, ${why}`];
  });
  assert.deepEqual(wrong, []);
  // the words no other line of their paper prints, so only the word list can join them
  const unseen = TRUTH.filter((c) => c.expect === "join" && !c.counts.joined).map((c) => c.word);
  for (const w of ["sequences", "constructing", "independence", "dynamically", "constitutes", "Nevertheless", "perceptual", "calculate"]) {
    assert.ok(unseen.includes(w), w);
  }
});

test("a compound's hyphen stays: both halves are words, or the document prints the pair hyphenated", { skip }, () => {
  const cases: [Decide, string][] = [
    [{ token: "co-", next: "adaptation" }, "keep"],
    [{ token: "coarse-", next: "graining" }, "keep"],          // grain + ing
    [{ token: "attribute-", next: "guided" }, "keep"],
    [{ token: "off-", next: "the-shelf" }, "keep"],
    [{ token: "re-", next: "training", counts: { hyphenated: 2 } }, "keep"],
    [{ token: "multi-", next: "head", counts: { joined: 3, hyphenated: 1 } }, "join"],
  ];
  const out = run({ decide: cases.map(([c]) => c) });
  assert.deepEqual(out.decide.map((d) => d[0]), cases.map(([, e]) => e));
});

test("never joined: URLs, paths, emails, digits and a capital after the hyphen", { skip }, () => {
  const cases: Decide[] = [
    { token: "https://github.com/org/data-", next: "sets" },
    { token: "(www.example-", next: "site.org)" },
    { token: "doi.org/10.1145/sub-", next: "mission" },
    { token: "/usr/local/re-", next: "sources" },
    { token: "first.last@uni-", next: "versity.edu" },
    { token: "GPT-", next: "4o" },
    { token: "MATH-", next: "500" },
    { token: "LIGO-", next: "P150914" },
    { token: "non-", next: "English" },
    { token: "Erdős-", next: "Rényi" },
  ];
  const out = run({ decide: cases });
  cases.forEach((c, k) => assert.equal(out.decide[k]?.[0], "keep", `${c.token}${c.next}: ${out.decide[k]?.[1]}`));
  // a split all in capitals is one word broken by hyphenation
  assert.equal(run({ decide: [{ token: "SCO-", next: "TUS" }] }).decide[0]?.[0], "join");
});

test("a British spelling of a listed word joins; letters before a digit join when the document prints them joined", { skip }, () => {
  const out = run({
    join: [
      { lines: ["documents mod-", "elled after real ones"] },      // the list is US English: modeled
      { lines: ["by label-", "ling them"] },
      { lines: ["Recognition IC-", "DAR2019 competition"], counts: { ICDAR: 3 } },
      { lines: ["Recognition IC-", "DAR2019 competition"] },
    ],
  });
  assert.deepEqual(out.join, [
    "documents modelled after real ones",
    "by labelling them",
    "Recognition ICDAR2019 competition",
    "Recognition IC-DAR2019 competition",
  ]);
});

test("a URL broken across lines goes on without a space; a sentence after a URL does not", { skip }, () => {
  const cases: [string, string, boolean][] = [
    ["see https:", "//arxiv.org/abs/2602.12394", true],
    ["(https:", "//github.com/org/repo)", true],
    ["https://arxiv.org/abs/2602.", "12394.", true],
    ["https://doi.org/10.", "1007/s10032-026-00604-7.", true],
    ["https://arxiv.", "org/abs/2602.11964.", true],
    ["https://platform.example.", "com/docs/en/models.", true],
    ["https://example.com/search?q=a&", "b=c", true],
    ["https://arxiv.org/abs/2310.06770.", "arXiv:2310.06770.", false],
    ["https://www.example.com/transparency.", "Claude models", false],
    ["https://doi.org/10.1016/j.rser.2017.05.166", "Get the data", false],
    ["the https:", "protocol", false],
    ["ends a sentence.", "next", false],
    // after a digit: a digit, or a dot or slash closed up to what follows, goes on; a word may start a new one
    ["https://arxiv.org/abs/2602.1", "2394", true],
    ["https://doi.org/10.1016/j.rser.2017", ".05.166", true],
    ["see https://example.com/v2", "for details", false],
    ["https://github.com/org/repo1", "and data", false],
    ["https://github.com/org/repo2", "vec/blob/main", false],
    // an arXiv version after its identifier, new style or old; not a word that starts with v
    ["https://arxiv.org/abs/2310.06770", "v2", true],
    ["https://arxiv.org/abs/2310.06770", "v2.", true],
    ["https://arxiv.org/abs/hep-th/9901001", "v3)", true],
    ["https://arxiv.org/abs/2310.06770", "vision models", false],
    ["https://example.com/v2", "v3 of", false],
    // a dot or slash alone on the next line
    ["https://example.org/2017", ".", true],
    ["https://example.org/1", "/", true],
  ];
  const out = run({ url: cases.map(([t, l]) => [t, l]) });
  assert.deepEqual(out.url, cases.map(([, , e]) => e));
  // a word after a digit goes on when the document prints the two joined elsewhere
  assert.deepEqual(run({ url: [["https://github.com/org/repo2", "vec/blob/main", { repo2vec: 1 }]] }).url, [true]);
});

test("a URL that ends a line in a digit is followed by the next line's word, spaced", { skip }, () => {
  const out = run({
    join: [
      { lines: ["see https://example.com/v2", "for details"] },
      { lines: ["code at https://github.com/org/repo1", "and data at"] },
      { lines: ["at https://github.com/org/repo2", "vec/blob/main"], counts: { repo2vec: 1 } },
      { lines: ["https://arxiv.org/abs/2602.1", "2394 and"] },
      { lines: ["see https://arxiv.org/abs/2310.06770", "v2 for details"] },
    ],
  });
  assert.deepEqual(out.join, [
    "see https://example.com/v2 for details",
    "code at https://github.com/org/repo1 and data at",
    "at https://github.com/org/repo2vec/blob/main",
    "https://arxiv.org/abs/2602.12394 and",
    "see https://arxiv.org/abs/2310.06770v2 for details",
  ]);
});

test("join_lines puts it together", { skip }, () => {
  const out = run({
    join: [
      { lines: ["available at https:", "//arxiv.org/abs/2602.", "12394. Accessed"] },
      { lines: ["This con-", "stitutes a long tail"] },
      { lines: ["for multi-", "hop questions"], counts: { "multi-hop": 2 } },
      { lines: ["a co-", "adaptation of"] },
      { lines: ["one", "two"] },
    ],
  });
  assert.deepEqual(out.join, [
    "available at https://arxiv.org/abs/2602.12394. Accessed",
    "This constitutes a long tail",
    "for multi-hop questions",
    "a co-adaptation of",
    "one two",
  ]);
});

test("an en or em dash closed up to the word before it joins the next line with no space; a spaced dash keeps it", { skip }, () => {
  const out = run({
    join: [
      { lines: ["pages 10–", "12 of"] },
      { lines: ["H2–", "H3"] },
      { lines: ["a word—", "next"] },
      { lines: ["a word –", "next"] },
      { lines: ["a word —", "next"] },
    ],
  });
  assert.deepEqual(out.join, ["pages 10–12 of", "H2–H3", "a word—next", "a word – next", "a word — next"]);
});

test("a slash or hyphen closed up to the word before it joins with no space; set after a space it keeps the space", { skip }, () => {
  const out = run({
    join: [
      { lines: ["Informed/", "tuned"] },
      { lines: ["Committee chair /", "written witness evidence"] }, // 2611.27139v1 Table 6, p16
      { lines: ["a word -", "next"] },
      { lines: ["see https://example.org/", "path/to"] },
      // a hyphen right after a letter is decided by the line-end hyphen rule first, as before
      { lines: ["for multi-", "hop questions"], counts: { "multi-hop": 2 } },
      { lines: ["by con-", "structing it"] },
    ],
  });
  assert.deepEqual(out.join, [
    "Informed/tuned",
    "Committee chair / written witness evidence",
    "a word - next",
    "see https://example.org/path/to",
    "for multi-hop questions",
    "by constructing it",
  ]);
});

test("a line holding a long run of letters with no space is joined in linear time", { skip }, () => {
  // a backtracking search for the line-end word took about 0.3 s on a 600-letter run and grew with its cube. Ten
  // times the run takes about ten times as long (a square would take a hundred); each time is the fastest of three
  // runs, so the ratio holds whatever the machine's load
  const [[small, keptSmall], [large, kept]] = run({ long: [20000, 200000] }).long as [[number, boolean], [number, boolean]];
  assert.ok(keptSmall && kept, "every character kept, the broken word joined, the URL followed by a space");
  assert.ok(large / small < 30, `ten times the run took ${(large / small).toFixed(1)} times as long`);
});

test("a TeX accent drawn over its letter is attached to it, composed where Unicode has the letter", { skip }, () => {
  const out = run({
    accents: [
      [["M", 0, 8], ["a", 8, 12], ["t", 12, 15], ["ˇ", 15.3, 18.7], ["e", 15, 19], ["j", 19, 21]],
      [["L", 0, 6], ["o", 6, 11], ["¨", 11.2, 13.8], ["ı", 11, 14], ["c", 14, 18]],     // on a dotless i
      [["´", 0.5, 5.5], ["E", 0, 7]],
      [["n", 0, 5], ["´", 0.5, 4.5], ["s", 5, 9]],                                    // drawn after its letter
      [["`", 0, 4], ["a", 5, 9]],                                                     // a backtick standing apart
      [["ˇ", 0.2, 3.8], ["q", 0, 4]],                                                 // q + U+030C: no composed form
    ],
  });
  assert.deepEqual(out.accents, ["Matěj", "Loïc", "É", "ńs", "`a", `q${String.fromCodePoint(0x30c)}`]);
  for (const s of out.accents) assert.equal(s, s.normalize("NFC"));
});

test("an accent over two narrow letters goes to the one it overlaps more, the one after it on a tie", { skip }, () => {
  // the acute overlaps ı by 2.0 and l by 1.5: both are over half its width (1.25), and ı is the base
  const out = run({
    accents: [
      [["ı", 0, 3.5], ["´", 1.5, 4], ["l", 2.5, 5.5]],
      [["ı", 0, 3], ["´", 2, 5], ["l", 2.5, 5.5]],          // l by 2.5, ı by 1.0: l
      [["n", 0, 5], ["´", 3, 7], ["s", 5, 9]],              // 2.0 each: the one after
    ],
  });
  assert.deepEqual(out.accents, ["íl", "ıĺ", "nś"]);
});

test("a paragraph broken by a column or page change is joined by the line rules", { skip }, () => {
  // assemble_pdf.carry_on: the next box goes on when it starts in lower case or with "(" and the paragraph does
  // not end a sentence
  const out = run({
    carry: [
      { para: "This con-", text: "stitutes a long tail" },
      { para: "for multi-", text: "hop questions", counts: { "multi-hop": 2 } },
      { para: "see https://example.org/", text: "path/to it" },
      { para: "as shown", text: "(see Fig. 2) and" },
      { para: "It ends here.", text: "next starts" },
      { para: "no full stop", text: "Capital starts" },
      { para: null, text: "first box" },
    ],
  });
  assert.deepEqual(out.carry, [
    "This constitutes a long tail",
    "for multi-hop questions",
    "see https://example.org/path/to it",
    "as shown (see Fig. 2) and",
    null,
    null,
    null,
  ]);
});

test("a reference the layout model split in two is joined by the line rules", { skip }, () => {
  // assemble_pdf.join_split_refs: in a numbered list an entry without a number continues the one before; otherwise
  // one starting in lower case or with a URL
  const out = run({
    refs: [
      { refs: ["[5] J. Howard. Data. https:", "//doi.org/10.1101/x.", "[6] K. Smith. Other."], numbered: true },
      { refs: ["[1] A. Author. A study of con-", "stitutional law. 2020.", "[2] B. Author."], numbered: true },
      { refs: ["Howard, J. Data. medRxiv", "https://doi.org/10.1101/x (2026).", "Smith, K. Other."], numbered: false },
    ],
  });
  assert.deepEqual(out.refs, [
    ["[5] J. Howard. Data. https://doi.org/10.1101/x.", "[6] K. Smith. Other."],
    ["[1] A. Author. A study of constitutional law. 2020.", "[2] B. Author."],
    ["Howard, J. Data. medRxiv https://doi.org/10.1101/x (2026).", "Smith, K. Other."],
  ]);
});

/** A reference block on page `page` of a 612 pt wide page whose lines start at `xs`. */
const blk = (text: string, page: number, ...xs: number[]): RefBlock => ({ text, geo: { page, width: 612, xs } });

test("a reference list with a hanging indent joins a block that starts at the continuation indent", { skip }, () => {
  // assemble_pdf.hanging_indents and ref_side: entries start at x 108 and go on at 118 (2611.27139v1). A block split
  // off at a page break ("2024. doi: …", the running head between the halves) or at a column top ("Proceedings of
  // …", 2611.33402v1) starts at 118 and goes on from the entry before it, whatever its first word. Mutants caught:
  // without the geometry rule both stay entries (digit and capital starts); with the edge test dropped, the
  // lower-case entry "van Dijk" at the edge is joined to the one before.
  const out = run({
    refs: [
      {
        numbered: false,
        refs: [
          blk("Anthropic. How we built our system. https://www.anthropic.com/engineering/system, 2025.", 11, 108, 118, 118),
          blk("Aryaman Arora, Dan Jurafsky, and Christopher Potts. CausalGym: Benchmarking causal interpretability", 11, 108, 118),
          blk("2024. doi: 10.18653/v1/2024.acl-long.785.", 12, 118, 118),
          blk("Kenneth J. Arrow. The Limits of Organization. W. W. Norton, 1974.", 12, 108),
          blk("Solomon E. Asch. Effects of group pressure upon the modification and distortion", 12, 108, 118),
          blk("Joydeep Biswas, Sheila Schoepp, Gautham Vasan, and Anthony Opipari. Something", 12, 108, 118, 118),
          blk("van Dijk, J. and B. Author. A study of things. 2020.", 12, 108, 118),
        ],
      },
      {
        numbered: false,
        refs: [
          blk("Yufan Dang, Chen Qian, Xueheng Luo, Jingru Fan. Multi-agent collaboration. 2025.", 8, 70.9, 81.5),
          blk("Xiang Deng, Jeff Da, Edwin Pan. SWE-Bench Pro. In Proceedings of ICML, volume 306 of", 8, 70.9, 81.5, 81.5),
          blk("Proceedings of Machine Learning Research, pages 23917-23934.", 8, 316.7, 316.7),
          blk("Bowen Ding, Qixin Wang, Lexing Ruan, Weiyi Lu. Some title here. 2026.", 8, 306.1, 316.7, 316.7),
          blk("Daniel Furman, Peter Zhong, Zhen Li, and Others. Another title. 2026.", 8, 306.1, 316.7),
        ],
      },
    ],
  });
  assert.deepEqual(out.refs, [
    [
      "Anthropic. How we built our system. https://www.anthropic.com/engineering/system, 2025.",
      "Aryaman Arora, Dan Jurafsky, and Christopher Potts. CausalGym: Benchmarking causal interpretability 2024. doi: 10.18653/v1/2024.acl-long.785.",
      "Kenneth J. Arrow. The Limits of Organization. W. W. Norton, 1974.",
      "Solomon E. Asch. Effects of group pressure upon the modification and distortion",
      "Joydeep Biswas, Sheila Schoepp, Gautham Vasan, and Anthony Opipari. Something",
      "van Dijk, J. and B. Author. A study of things. 2020.",
    ],
    [
      "Yufan Dang, Chen Qian, Xueheng Luo, Jingru Fan. Multi-agent collaboration. 2025.",
      "Xiang Deng, Jeff Da, Edwin Pan. SWE-Bench Pro. In Proceedings of ICML, volume 306 of Proceedings of Machine Learning Research, pages 23917-23934.",
      "Bowen Ding, Qixin Wang, Lexing Ruan, Weiyi Lu. Some title here. 2026.",
      "Daniel Furman, Peter Zhong, Zhen Li, and Others. Another title. 2026.",
    ],
  ]);
});

test("a reference list with no measured hanging indent keeps the text rules", { skip }, () => {
  // Must not fire: every line flush left (no hanging indent); only one block of two lines on its page and column
  // (nothing to agree with); blocks whose later lines start at different places (no one indent); and labels set
  // flush right ("[9]" right of "[10]"), where "[9]" is at neither edge and keeps its label. Mutants caught:
  // measuring from a single block joins "Proceedings …" in the second list; dropping the agreement test joins it
  // in the third; two agreeing blocks of five (under 60%) measure nothing in the fifth, and with no minimum share it
  // joins "Proceedings …".
  const out = run({
    refs: [
      {
        numbered: false,
        refs: [
          blk("Xiang Deng, Jeff Da. SWE-Bench Pro. In Proceedings of ICML, volume 306 of", 8, 70.9, 70.9),
          blk("Yufan Dang, Chen Qian. Multi-agent collaboration. 2025.", 8, 70.9, 70.9),
          blk("Proceedings of Machine Learning Research, pages 23917-23934.", 8, 70.9),
        ],
      },
      {
        numbered: false,
        refs: [
          blk("Xiang Deng, Jeff Da. SWE-Bench Pro. In Proceedings of ICML, volume 306 of", 8, 70.9, 81.5),
          blk("Proceedings of Machine Learning Research, pages 23917-23934.", 8, 81.5),
        ],
      },
      {
        numbered: false,
        refs: [
          blk("A. Author. One. In", 5, 70.9, 81.5),
          blk("B. Author. Two. In", 5, 70.9, 90.0),
          blk("C. Author. Three. In", 5, 75.0, 85.0),
          blk("Proceedings of a meeting, 2020.", 5, 85.0),
        ],
      },
      {
        numbered: true,
        refs: [
          blk("[8] A. Author. One. 2020.", 3, 81.5, 96.0),
          blk("[9] B. Author. Two. 2021.", 3, 81.5, 96.0),
          blk("[10] C. Author. Three. 2022.", 3, 76.5, 96.0),
          blk("[11] D. Author. Four. 2023.", 3, 76.5, 96.0),
          blk("[12] E. Author. Five. 2024.", 3, 76.5, 96.0),
        ],
      },
      {
        numbered: false,
        refs: [
          blk("A. Author. One. In", 5, 70.9, 81.5),
          blk("B. Author. Two. In", 5, 70.9, 81.5),
          blk("C. Author. Three. In", 5, 70.9, 90.0),
          blk("D. Author. Four. In", 5, 72.0, 84.0),
          blk("E. Author. Five. In", 5, 74.0, 81.5),
          blk("Proceedings of a meeting, 2020.", 5, 81.5),
        ],
      },
    ],
  });
  assert.deepEqual(out.refs, [
    [
      "Xiang Deng, Jeff Da. SWE-Bench Pro. In Proceedings of ICML, volume 306 of",
      "Yufan Dang, Chen Qian. Multi-agent collaboration. 2025.",
      "Proceedings of Machine Learning Research, pages 23917-23934.",
    ],
    [
      "Xiang Deng, Jeff Da. SWE-Bench Pro. In Proceedings of ICML, volume 306 of",
      "Proceedings of Machine Learning Research, pages 23917-23934.",
    ],
    ["A. Author. One. In", "B. Author. Two. In", "C. Author. Three. In", "Proceedings of a meeting, 2020."],
    ["[8] A. Author. One. 2020.", "[9] B. Author. Two. 2021.", "[10] C. Author. Three. 2022.",
      "[11] D. Author. Four. 2023.", "[12] E. Author. Five. 2024."],
    ["A. Author. One. In", "B. Author. Two. In", "C. Author. Three. In", "D. Author. Four. In", "E. Author. Five. In",
      "Proceedings of a meeting, 2020."],
  ]);
});

test("in a numbered list, a label in another style or out of sequence at the continuation indent goes on", { skip }, () => {
  // 2611.33791v1 page 10: the layout model splits [4] in two and the tail "105. URL …" starts at the text indent
  // (91.9), like any line of [4] after its first. "105." looks like a label
  // but is not in the list's "[N]" style. In a "N." list, "105. …" at the indent is not the label after 3. A real
  // label at the indent ("[6]" set where the text runs) stays an entry, and so does "3." in sequence after [2] in
  // the list's own style. Mutants caught: dropping the style test leaves "3. pp. 1–10" an entry; dropping the
  // sequence test leaves "105. Proceedings" one; joining every labelled block at the indent swallows "[6]".
  const out = run({
    refs: [
      {
        numbered: true,
        refs: [
          blk("[3] Datalab. Structured data extraction api overview. https://www.datalab.to/, 2025.", 10, 76.5, 91.9, 91.9),
          blk("[4] Karan Dua, Hitesh Patel. Benchmark. In Proceedings of EMNLP, pages 98–", 10, 76.5, 91.9, 91.9),
          blk("105. URL https://aclanthology.org/2025.emnlp-industry.105/.", 10, 91.9, 91.9),
          blk("[5] Extend. Extend extraction configuration. https://extend.ai/, 2025.", 10, 76.5, 91.9),
          blk("[6] Extend AI. LongArray-Extract. 2025.", 10, 91.9),
        ],
      },
      {
        numbered: true,
        refs: [
          blk("[1] A. Author. One. 2019.", 6, 76.5, 91.9),
          blk("[2] B. Author. Two. Journal of Things, vol.", 6, 76.5, 91.9),
          blk("3. pp. 1–10, 2020.", 6, 91.9),
          blk("[3] C. Author. Three. 2021.", 6, 76.5, 91.9),
        ],
      },
      {
        numbered: true,
        refs: [
          blk("2. A. Author. One. In", 4, 72, 84, 84),
          blk("3. B. Author. Two. In", 4, 72, 84, 84),
          blk("105. Proceedings of a meeting.", 4, 84),
          blk("4. C. Author. Three.", 4, 72, 84),
        ],
      },
    ],
  });
  assert.deepEqual(out.refs, [
    [
      "[3] Datalab. Structured data extraction api overview. https://www.datalab.to/, 2025.",
      "[4] Karan Dua, Hitesh Patel. Benchmark. In Proceedings of EMNLP, pages 98–105. URL https://aclanthology.org/2025.emnlp-industry.105/.",
      "[5] Extend. Extend extraction configuration. https://extend.ai/, 2025.",
      "[6] Extend AI. LongArray-Extract. 2025.",
    ],
    ["[1] A. Author. One. 2019.", "[2] B. Author. Two. Journal of Things, vol. 3. pp. 1–10, 2020.", "[3] C. Author. Three. 2021."],
    ["2. A. Author. One. In", "3. B. Author. Two. In 105. Proceedings of a meeting.", "4. C. Author. Three."],
  ]);
});

test("in the list's [n] style a label at the continuation indent is an entry whatever its number; a line near both edges takes the nearer", { skip }, () => {
  // assemble_pdf.join_split_refs and ref_side. A line of an entry can start with a number (a page, a year) but not
  // with a bracketed one, so "[6]" after "[4]" and a restarted "[1]", both set at the indent, are entries. In a list
  // whose indent is 2.5 pt from its edge, "5." at 1 pt from the edge and 1.5 pt from the indent starts an entry.
  // Mutants caught: the sequence test for bracketed labels too (the first list); the indent tested before the edge
  // (the second).
  const out = run({
    refs: [
      {
        numbered: true,
        refs: [
          blk("[3] C. Author. Three. Journal of Things,", 10, 76.5, 91.9),
          blk("[4] D. Author. Four. Journal of Things,", 10, 76.5, 91.9),
          blk("[6] F. Author. Six. 2021.", 10, 91.9),
          blk("[1] Z. Author. Appendix list. 2022.", 10, 91.9),
        ],
      },
      {
        numbered: true,
        refs: [
          blk("2. A. Author. One. In", 4, 72, 74.5, 74.5),
          blk("3. B. Author. Two. In", 4, 72, 74.5, 74.5),
          blk("5. E. Author. Five. 2020.", 4, 73),
        ],
      },
    ],
  });
  assert.deepEqual(out.refs, [
    ["[3] C. Author. Three. Journal of Things,", "[4] D. Author. Four. Journal of Things,", "[6] F. Author. Six. 2021.", "[1] Z. Author. Appendix list. 2022."],
    ["2. A. Author. One. In", "3. B. Author. Two. In", "5. E. Author. Five. 2020."],
  ]);
});

test("a page with too few blocks to measure its indent takes the edges measured on the list's nearest page", { skip }, () => {
  // assemble_pdf.borrowed_indents. The list's last page often holds one or two short entries, too few to agree on an
  // indent: there the text rules alone would join "de Souza, …" (lower case) to the entry before, and leave
  // "2025. doi: …" (a digit) as an entry. Set at page 12's edges (108, 118), they are an entry and the end of the last
  // one. A page whose blocks start at neither edge (another margin) borrows nothing and keeps the text rules.
  // Mutant caught: without borrowing, both blocks on page 13 go the other way.
  const out = run({
    refs: [
      {
        numbered: false,
        refs: [
          blk("Aryaman Arora, Dan Jurafsky, and Christopher Potts. CausalGym: Benchmarking causal interpretability", 12, 108, 118),
          blk("Solomon E. Asch. Effects of group pressure upon the modification and distortion", 12, 108, 118),
          blk("2025. doi: 10.1/abc.", 13, 118),
          blk("de Souza, A. and B. Author. A study. 2021.", 13, 108),
        ],
      },
      {
        numbered: false,
        refs: [
          blk("Aryaman Arora, Dan Jurafsky, and Christopher Potts. CausalGym: Benchmarking causal interpretability", 12, 108, 118),
          blk("Solomon E. Asch. Effects of group pressure upon the modification and distortion", 12, 108, 118),
          blk("de Souza, A. and B. Author. A study. 2021.", 13, 72),
        ],
      },
    ],
  });
  assert.deepEqual(out.refs, [
    [
      "Aryaman Arora, Dan Jurafsky, and Christopher Potts. CausalGym: Benchmarking causal interpretability",
      "Solomon E. Asch. Effects of group pressure upon the modification and distortion 2025. doi: 10.1/abc.",
      "de Souza, A. and B. Author. A study. 2021.",
    ],
    [
      "Aryaman Arora, Dan Jurafsky, and Christopher Potts. CausalGym: Benchmarking causal interpretability",
      "Solomon E. Asch. Effects of group pressure upon the modification and distortion de Souza, A. and B. Author. A study. 2021.",
    ],
  ]);
});

test("a footnote block in the reference list is an entry unless it starts with a footnote mark", { skip }, () => {
  // assemble_pdf.FOOTNOTE_START, read in the reference list: 2611.33896v1's first entry is labelled footnote by the
  // layout model. Mutants caught: with no mark test every footnote-class block in the list would be an entry (the
  // last four), or none would be (the first); without § the last is no footnote.
  const out = run({ footnote: ["Zachary Ankner, Rishab Parthasarathy. Hydra. 2024.", "[^3]: Code at https://x.org.", "*Equal contribution.", "†Work done at a lab.", "§Work done at a lab."] });
  assert.deepEqual(out.footnote, [false, true, true, true, true]);
});

test("an unmarked footnote block in the reference list is an entry at the list's edge or when it starts like an entry", { skip }, () => {
  // assemble_pdf.footnote_entry. 2611.33896v1's first reference is labelled footnote and starts with an author list;
  // a running line ("Preprint. Under review.") set away from the list's edge stays a note, and one set at the edge
  // counts as an entry (the edge test cannot tell them apart). Edges are where the list's heading and its leftmost
  // block so far start on the page. Mutants caught: no edge test (the third); no start test (the first, seventh and
  // eighth); every unmarked block an entry (the second and the last).
  const out = run({
    fnentry: [
      ["Zachary Ankner, Rishab Parthasarathy. Hydra. 2024.", 300, []],
      ["Preprint. Under review.", 280, [108, 108]],
      ["Preprint. Under review.", 108.4, [108]],
      ["[^3]: Code at https://x.org.", 108, [108]],
      ["*Equal contribution.", 108, [108]],
      ["§Work done at a lab.", 108, [108]],
      ["J. Smith and K. Lee. A study. 2020.", 300, []],
      ["Smith, J. A study of things. 2020.", 300, []],
      ["Under review as a conference paper at ICLR 2026", 300, [108]],
    ],
  });
  assert.deepEqual(out.fnentry, [true, false, true, false, false, false, true, true, false]);
});

test("a run of [N] items is the headless reference list only after the last numbered body section, and only when it reads like references", { skip }, () => {
  // assemble_pdf.headless_references. revtex letters print their list with no heading, after the last section (and
  // 2611.31334 before its appendices, whose own numbered sections do not count). A numbered list in the body stays
  // a list: before the last numbered section, or after it with items that read like no reference (no author list,
  // no year). Mutants caught: no position test (the second and third); no shape test (the fourth); the appendix's
  // numbered headings counted (the fifth); no minimum share (the fourth).
  const refsList = ["- [1] B. P. Abbott et al., Phys. Rev. Lett. 116, 061102 (2016).", "- [2] J. Aasi et al., Class. Quantum Grav. 32, 074001 (2015).",
    "- [3] F. Acernese et al., Class. Quantum Grav. 32, 024001 (2015).", "- [4] A. Einstein, Sitzungsber. K. Preuss. Akad. Wiss. 1, 688 (1916).",
    "- [5] R. A. Hulse and J. H. Taylor, Astrophys. J. 195, L51 (1975)."];
  const steps = ["- [1] Collect the data", "- [2] Clean it", "- [3] Train the model", "- [4] Evaluate it", "- [5] Report the results"];
  const out = run({
    headless: [
      ["## I. INTRODUCTION", "Text.", "## II. CONCLUSION", "Text.", ...refsList],
      ["## 1 Introduction", ...steps, "## 2 Method", "Text."],
      ["## 1 Introduction", ...refsList, "## 2 Conclusion", "Text."],
      ["## 1 Introduction", "## 2 Conclusion", "Text.", ...steps],
      ["## I. INTRODUCTION", "## V. CONCLUSIONS", "Text.", ...refsList, "## Appendix A: Data", "## 1. Transmission Model", "Text."],
    ],
  });
  assert.deepEqual(out.headless.map((h) => h.keyed), [5, 0, 0, 0, 5]);
  assert.equal(out.headless[0]?.out[4], "- **[1]** B. P. Abbott et al., Phys. Rev. Lett. 116, 061102 (2016).");
  assert.deepEqual(out.headless[1]?.out.slice(1, 6), steps);
});

test("a numbered list's printed [n] is written as the reference key; other entries as printed", { skip }, () => {
  // assemble_pdf.reference_line: 2611.26897v1 and 2611.33791v1 print "[n]" before each entry, written "- **[n]** …"
  // as the TeX route writes it. An author-year entry and an "n." entry print no bracketed key and keep their text.
  // Each key written is recorded as a bibliography entry: validate.py counts the "- **[" lines against the manifest's
  // bibliography and fails the run when they differ. Mutants caught: writing every entry as printed leaves
  // "- [12] …"; a key form for any leading number writes "12." as a key; dropping the space after the key glues it to
  // the entry; recording no entry, or one for every entry, breaks the count. An alpha key ("[Smi20]") is written as
  // printed: the key slot reads digits. A label with no space after it is no label to the list's other rules
  // (REF_LABEL, REF_NUMBER: join_split_refs joins such a block to the entry before), so it is no key either.
  // Mutants caught: a key of letters (\w) keys "[Smi20]"; no space required keys "[12]A.".
  const out = run({ refline: ["[12] A. Author. A study. 2020.", "Ann Author. Hydra. 2024.", "12. A. Author. A study. 2020.", "[Smi20] J. Smith. A study. 2020.", "[12]A. Author. A study. 2020."] });
  assert.deepEqual(out.refline, ["- **[12]** A. Author. A study. 2020.", "- Ann Author. Hydra. 2024.", "- 12. A. Author. A study. 2020.",
    "- [Smi20] J. Smith. A study. 2020.", "- [12]A. Author. A study. 2020."]);
  assert.deepEqual(out.keyed, [{ label: "12", printed: ["A. Author. A study. 2020."] }]);
});

test("the layout model's text and a raw span compare without their accents", { skip }, () => {
  // assemble_pdf.fold_accents: a raw span with the accents merged (ě) against the layout model's line with the
  // accent as its own glyph (ˇe), on a dotless i (Lo¨ıc) and after its letter (Grali´nski)
  const out = run({ fold: ["Matěj", "Matˇej", "Lo¨ıc", "Grali´nski", "ȷ"] });
  assert.deepEqual(out.fold, ["Matej", "Matej", "Loic", "Gralinski", "j"]);
});

test("a line of text comes out in NFC, from the text layer and from the layout model", { skip }, () => {
  // a font can map an accent to a combining mark (U+0301) after its letter; clip_lines and box_lines compose it
  const acute = String.fromCodePoint(0x301);
  const out = run({
    clip: [[["C", 0, 6], ["a", 6, 11], ["f", 11, 14], ["e", 14, 19], [acute, 14.5, 18.5]]],
    box: [[`Cafe${acute}`, "au lait"]],
  });
  assert.deepEqual(out.clip, [["Caf\u00e9"]]);
  assert.deepEqual(out.box, [["Caf\u00e9 au lait"]]);
});
