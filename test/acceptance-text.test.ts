import { deepEqual, equal, ok } from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { mdBlocks } from "../lib/acceptance-blocks.ts";
import { hyphenTokens, type HyphenTruth } from "../lib/acceptance-hyphens.ts";
import { loadRegistry } from "../lib/acceptance-registry.ts";
import { align, blockWords, foldForText, type Marks, NO_MARKS, pieces, textTokens, type TextTruth, truthWords } from "../lib/acceptance-text.ts";

const reg = loadRegistry();
const truthDir = join(dirname(fileURLToPath(import.meta.url)), "fixtures", "ground-truth");
const IDS = ["2611.26897v1", "2611.27106v1", "2611.27139v1", "2611.33402v1", "2611.33791v1", "2611.33896v1"];

describe("the text truth", () => {
  for (const id of IDS) {
    const t = JSON.parse(readFileSync(join(truthDir, "text", `${id}.json`), "utf8")) as TextTruth;
    const hy = JSON.parse(readFileSync(join(truthDir, "hyphens", `${id}.json`), "utf8")) as HyphenTruth;
    it(`${id}: hold check tokens the checker's tokenizer reads back unchanged`, () => {
      for (const r of t.runs) for (const w of r.t.split(" ")) deepEqual(hyphenTokens(w), [w], `p${r.p} ${JSON.stringify(w)}`);
    });
    it(`${id}: mark joins and hyphen sites inside their runs, the sites the hyphen truth's entries[]`, () => {
      const sites: string[] = [];
      for (const r of t.runs) {
        const ws = r.t.split(" ");
        for (const j of r.j ?? []) ok(j > 0 && j < ws.length, `p${r.p} join ${j}`);
        for (const [k, a, b] of r.h ?? []) {
          ok(k >= 0 && k < ws.length, `p${r.p} site ${k}`);
          ok(ws[k] === a + b || ws[k] === `${a}-${b}`, `p${r.p} site ${ws[k]} from ${a}|${b}`);
          sites.push(`p${r.p} ${a}|${b} ${ws[k]}`);
        }
      }
      // the token that holds the break: the last token before it and the first after, joined as the entry's kind joins
      const want = hy.entries.map((e) => {
        const [before, after] = e.printed.split("-/") as [string, string];
        const a = hyphenTokens(before).at(-1) as string;
        const b = hyphenTokens(after)[0] as string;
        return `p${e.page} ${a}|${b} ${e.kind === "split" ? a + b : `${a}-${b}`}`;
      });
      deepEqual(sites.slice().sort(), want.sort());
    });
  }
});

describe("text readers", () => {
  const md = [
    "Some paper text with $x$ in it.",
    "",
    "**Figure 2.** A caption.",
    "",
    "Text printed inside the figure, machine-extracted from the PDF text layer in block order (positions and meaning not interpreted):",
    "",
    "- axis label",
    "- legend",
    "",
    "**Eq. (3).**",
    "",
    "```text",
    "a = b + c",
    "```",
    "",
    "| a | b |",
    "|---|---|",
    "| 1 | 2 |",
    "",
    "- **[4]** A. Author. A title, 2026.",
  ].join("\n");
  const ps = pieces(reg, md).pieces;
  const by = (r: string): string[] => ps.filter((p) => p.reader === r).map((p) => p.tokens.join(" "));

  it("give every block one reader", () => {
    // a numbered list's key reads as the "[4]" the PDF prints before the entry, as well as a slot
    deepEqual(by("running"), ["some paper text with x in it", "figure 2", "a caption", "4", "a author a title 2026"]);
    deepEqual(by("figure"), ["axis label", "legend"]);
    deepEqual(ps.filter((p) => p.reader === "figure").map((p) => p.figure), ["Figure 2", "Figure 2"]);
    deepEqual(by("display"), ["a b c"]);
    deepEqual(ps.find((p) => p.reader === "display")?.equations, { first: "3" });
    equal(ps.filter((p) => p.reader === "table").length, 1);
    deepEqual(ps.filter((p) => p.reader === "slot").map((p) => `${p.slot?.name}=${p.slot?.value}`), ["number=2", "first=3", "key=4"]);
  });
  it("read figure text with no numbered figure above it as running text", () => {
    const loose = pieces(reg, "**Figure (unnumbered).** Shown.\n\nText printed inside the figure, machine-extracted from the PDF text layer in block order (positions and meaning not interpreted):\n\n- a label").pieces;
    deepEqual(loose.filter((p) => p.reader === "running").map((p) => p.tokens.join(" ")), ["shown", "a label"]);
    equal(loose.filter((p) => p.reader === "figure").length, 0);
  });
});

describe("paper text as it reads", () => {
  it("keep an ordered list's number and drop a bullet", () => {
    const [ol, ul] = mdBlocks("1. first\n\n- second");
    equal(blockWords(ol as never), "1 first");
    equal(blockWords(ul as never), "second");
  });
  it("keep a hyphen after raised or lowered text with the text before it, as the truth splits the printed word", () => {
    equal(foldForText(reg, "𝜏^{2}-Bench studies"), "𝜏 2- Bench studies");
    deepEqual(textTokens(reg, "𝜏^{2}-Bench"), ["τ", "2-", "bench"]);
    deepEqual(textTokens(reg, "a_{t}-th b"), ["a", "t-", "th", "b"]);
    deepEqual(textTokens(reg, "x^{2} y_{i}"), ["x", "2", "y", "i"]);
    // a hyphen with nothing after it is not a join
    deepEqual(textTokens(reg, "x^{2}-"), ["x", "2"]);
  });
});

describe("alignment", () => {
  const w = (s: string): string[] => s.split(" ");
  const read = (md: string[], pdf: string, marks: Marks = NO_MARKS) => align(md.flatMap(w), md.flatMap((b, k) => w(b).map(() => k)), w(pdf), marks);
  const joinsAt = (pdf: string, ...words: string[]): Marks => ({ joins: new Set(words.map((x) => w(pdf).indexOf(x))), sites: new Map() });

  it("read every word when paper.md and the PDF agree", () => {
    const a = read(["the cat sat on the mat"], "the cat sat on the mat");
    deepEqual(a.how, ["seed", "seed", "seed", "seed", "seed", "seed"]);
  });
  it("report a changed digit, a dropped word and an inserted pair", () => {
    const a = read(["we ran 12 trials on six models and kept the best one of them"], "we ran 13 trials on six models and kept the best one of all them");
    deepEqual(a.at.map((x, i) => (x === null ? w("we ran 12 trials on six models and kept the best one of them")[i] : null)).filter(Boolean), ["12"]);
    equal(a.used.filter((u) => !u).length, 2); // "13" and "all"
    const b = read(["we ran 13 trials on six blue green models and kept the best one"], "we ran 13 trials on six models and kept the best one");
    deepEqual(b.how.map((h, i) => (h === null ? i : -1)).filter((i) => i >= 0), [6, 7]);
  });
  it("seed only inside one block, so a seed can't run into the next block's first word", () => {
    // block 0 ends "it extracts less"; in the PDF, "less" is followed by another table's label
    const md = ["the system it extracts less", "table 3 overall results bold"];
    const pdf = "the system it extracts less table 4 perfect value f1 other words table 3 overall results bold";
    const a = read(md, pdf);
    equal(a.at[5], w(pdf).lastIndexOf("table"));
  });
  it("place repeated text at the copy that keeps order with the seeds around it", () => {
    const md = ["first page opens here", "your role obligations synthesize all reviewers", "second page opens here", "your role obligations synthesize all reviewers"];
    const pdf = "first page opens here your role obligations synthesize all reviewers second page opens here your role obligations synthesize all reviewers";
    const a = read(md, pdf);
    equal(a.how.filter((h) => h === null).length, 0);
    deepEqual(a.at.slice(4, 10), [4, 5, 6, 7, 8, 9]);
    deepEqual(a.at.slice(14, 20), [14, 15, 16, 17, 18, 19]);
  });
  it("read a short block between seeds in other blocks, near them and in order", () => {
    const a = read(["one two three four", "five six", "seven eight nine ten"], "one two three four five six seven eight nine ten");
    deepEqual(a.how.slice(4, 6), ["window", "window"]);
    const far = read(["one two three four", "the end", "seven eight nine ten"], `one two three four ${"x ".repeat(40)}the end seven eight nine ten`);
    deepEqual(far.how.slice(4, 6), ["window", "window"]);
    // a common word far from both seeds is not read
    const none = read(["one two three four", "the", "seven eight nine ten"], `one two three four ${"x ".repeat(20)}the ${"x ".repeat(20)}seven eight nine ten`);
    equal(none.how[4], null);
  });
  it("read a word written whole across the font switches the truth marks, and only there; never across a raised or lowered script", () => {
    const pdf = "we report scores on the τ- bench suite for all six models";
    const md = ["we report scores on the τ-bench suite for all six models"];
    const a = read(md, pdf, joinsAt(pdf, "bench"));
    equal(a.how[5], "glued");
    equal(a.used.every(Boolean), true);
    // the same split unmarked is a raised or lowered script, written without the registry's notation: not read
    const b = read(md, pdf);
    equal(b.how[5], null);
    deepEqual(b.used.map((u, j) => (u ? null : w(pdf)[j])).filter(Boolean), ["τ-", "bench"]);
    // the LaTeX logo: five letters set with shifts, every split marked from LaTeXML's ltx_LaTeX_logo
    const logo = "typeset in l a t e x with the usual class files";
    equal(read(["typeset in latex with the usual class files"], logo, joinsAt(logo, "a", "t", "e", "x")).how[2], "glued");
    // several md words never read as one PDF word
    const one = "we report scores on the qL value for all six models";
    deepEqual(read(["we report scores on the q L value for all six models"], one).how.slice(5, 7), [null, null]);
  });
  it("leave a listed line-end break to the hyphen family in each form it judges, and keep anything else", () => {
    const pdf = "the order is reversed in every second trial of the run";
    const sites: Marks = { joins: new Set(), sites: new Map([[3, ["re", "versed"] as const]]) };
    for (const form of ["reversed", "re-versed", "re- versed", "re versed"]) {
      const a = read([`the order is ${form} in every second trial of the run`], pdf, sites);
      equal(a.how.every((h) => h !== null), true, form);
      equal(a.used.every(Boolean), true, form);
      if (form !== "reversed") deepEqual(a.how.filter((h) => h === "hyphen").length, w(form).length, form);
    }
    // a wrong word at the listed site stays this family's: other letters, a word more, a word less
    const wrong = read(["the order is re- verse in every second trial of the run"], pdf, sites);
    deepEqual([wrong.how[3], wrong.how[4]], [null, null]);
    equal(wrong.used[3], false);
    const more = read(["the order is re- versed again in every second trial of the run"], pdf, sites);
    deepEqual(more.how.slice(3, 6), ["hyphen", "hyphen", null]);
    const less = read(["the order is in every second trial of the run"], pdf, sites);
    equal(less.used[3], false);
    // an unlisted break is not deferred: the same forms are this family's to report
    equal(read(["the order is re-versed in every second trial of the run"], pdf).how[3], null);
    // a compound's site: the joined form is the hyphen family's too
    const cpdf = "a well-cited answer can still be wrong in the end";
    const csite: Marks = { joins: new Set(), sites: new Map([[1, ["well", "cited"] as const]]) };
    equal(read(["a wellcited answer can still be wrong in the end"], cpdf, csite).how[1], "hyphen");
  });
  it("take the marks from the truth's runs, by index into the words read", () => {
    const t = truthWords(
      [
        { p: 1, c: "r", t: "see top- p here" , j: [2] },
        { p: 1, c: "f", t: "a label" },
        { p: 2, c: "r", t: "the order is reversed", h: [[3, "re", "versed"]] },
      ],
      (r) => r.c === "r",
    );
    deepEqual(t.words, ["see", "top-", "p", "here", "the", "order", "is", "reversed"]);
    deepEqual(t.page, [1, 1, 1, 1, 2, 2, 2, 2]);
    deepEqual([...t.marks.joins], [2]);
    deepEqual([...t.marks.sites], [[7, ["re", "versed"]]]);
  });
});
