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
type Decide = { token: string; next: string; counts?: Counts };
type Request = {
  decide?: Decide[];
  url?: ([string, string] | [string, string, Record<string, number>])[];
  join?: { lines: string[]; counts?: Record<string, number> }[];
  accents?: [string, number, number][][];
  long?: number[];
  carry?: { para: string | null; text: string; counts?: Record<string, number> }[];
  refs?: { refs: string[]; numbered: boolean; counts?: Record<string, number> }[];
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

test("the layout model's text and a raw span compare without their accents", { skip }, () => {
  // assemble_pdf.fold_accents: a raw span with the accents merged (ě) against the layout model's line with the
  // accent as its own glyph (ˇe), on a dotless i (Lo¨ıc) and after its letter (Grali´nski); the text layer's
  // calligraphic capitals against the layout model's plain letters (2305.18290's "D = {x^(i), …}" fell back to the
  // layout model's spans, which print the cmex brace as U+FFFD and drop the raised (i))
  const out = run({ fold: ["Matěj", "Matˇej", "Lo¨ıc", "Grali´nski", "ȷ", "𝒟 = {", "ℒ𝒲"] });
  assert.deepEqual(out.fold, ["Matej", "Matej", "Loic", "Gralinski", "j", "D = {", "LW"]);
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
