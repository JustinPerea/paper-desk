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
 * and each half are printed inside a line. test/support/hyphenation-cases.py runs the harness modules on them.
 */
const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const HARNESS = join(ROOT, "agent/subagents/extractor/sandbox/workspace/paper_extract/harness");

type Counts = { joined?: number; hyphenated?: number; first?: number; second?: number };
type Decide = { token: string; next: string; counts?: Counts };
type Request = {
  decide?: Decide[];
  url?: [string, string][];
  join?: { lines: string[]; counts?: Record<string, number> }[];
  accents?: [string, number, number][][];
  long?: number[];
};
type Result = { decide: [string, string][]; url: boolean[]; join: string[]; accents: string[]; long: [number, boolean][] };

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
  ];
  const out = run({ url: cases.map(([t, l]) => [t, l]) });
  assert.deepEqual(out.url, cases.map(([, , e]) => e));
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
  // a backtracking search for the line-end word took about 0.3 s on a 600-letter run and grew with its cube
  const [[secs, kept]] = run({ long: [20000] }).long as [[number, boolean]];
  assert.ok(kept, "every character kept, and the broken word joined");
  assert.ok(secs < 1, `took ${secs.toFixed(3)} s`);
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
