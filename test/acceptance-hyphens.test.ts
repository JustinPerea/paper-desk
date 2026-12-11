import { deepEqual, equal, ok } from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import {
  checkHyphenTruth, hyphenItems, hyphenTokens, hyphenTruthProblem, hyphenWord, REACH_EXTRA, renderedText,
  type HyphenEntry, type HyphenKind, type HyphenTruth,
} from "../lib/acceptance-hyphens.ts";
import { coverageVerdicts, expectedCounts, loadTruth, truthProblems, type GroundTruth } from "../lib/acceptance.ts";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const truthDir = join(root, "test", "fixtures", "ground-truth");

const entry = (kind: HyphenKind, printed: string, context: string, more: Partial<HyphenEntry> = {}): HyphenEntry => ({
  page: 1, printed, word: hyphenWord(kind, printed), kind, tier: "html", context, repeats: 1,
  elsewhere: { joined: 0, hyphenated: 0 }, evidence: "HTML: the words there", ...more,
});
const truthOf = (entries: HyphenEntry[], excluded: HyphenTruth["excluded"] = []): HyphenTruth => ({
  id: "x", found: entries.length + excluded.length, entries, excluded,
});
const verdict = (e: HyphenEntry, paper: string) => checkHyphenTruth(truthOf([e]), paper, null)[0]!;
const passes = (e: HyphenEntry, paper: string): void => {
  const v = verdict(e, paper);
  ok(v.pass, v.reason);
};
const fails = (e: HyphenEntry, paper: string, reason: RegExp): void => {
  const v = verdict(e, paper);
  ok(!v.pass, `should fail: ${paper}`);
  ok(reason.test(v.reason), v.reason);
};

describe("hyphen tokens", () => {
  it("keep a hyphen before a space or the end, and join letters around one", () => {
    deepEqual(hyphenTokens("human re- view"), ["human", "re-", "view"]);
    deepEqual(hyphenTokens("human re-view"), ["human", "re-view"]);
    deepEqual(hyphenTokens("ends with re-"), ["ends", "with", "re-"]);
    deepEqual(hyphenTokens("re-\n\nview"), ["re-", "view"]);
    deepEqual(hyphenTokens("re-. next"), ["re", "next"]);
  });
  it("read U+2010 and U+2011 as hyphens, drop soft hyphens, fold compatibility forms and case", () => {
    deepEqual(hyphenTokens("multi\u2010hop multi\u2011hop"), ["multi-hop", "multi-hop"]);
    deepEqual(hyphenTokens("re\u00ADview"), ["review"]);
    deepEqual(hyphenTokens("ﬁnal Review"), ["final", "review"]);
    // a combining mark stays with its letter: "q̄" is one printed letter; a mark after a space has no letter
    deepEqual(hyphenTokens("q\u0304 c\u0304m g\u0304"), ["q\u0304", "c\u0304m", "\u1e21"]);
    deepEqual(hyphenTokens("\u00afq \u00afc"), ["q", "c"]);
    deepEqual(hyphenTokens("x \u0304y re-q\u0304 pre- and"), ["x", "y", "re-q\u0304", "pre-", "and"]);
  });
  it("read paper.md as it renders: link destinations dropped, escapes undone", () => {
    equal(renderedText("[2611.33791v1](https://arxiv.org/abs/2611.33791v1) re\\-view"), "[2611.33791v1] re-view");
    deepEqual(hyphenTokens(renderedText("see [the review](https://x.org/re-view_(a)) and")), ["see", "the", "review", "and"]);
  });
  it("read emphasis as CommonMark pairs it: inside a word, never across paragraphs, headings or table cells", () => {
    equal(renderedText("the **eval**uation of MATH-*500*"), "the evaluation of MATH-500");
    equal(renderedText("a *b\n\nc* d"), "a *b\n\nc* d");
    equal(renderedText("# A *b\nc* d"), "# A *b\nc* d");
    equal(renderedText("| a*b | c*d |\n| - | - |"), "| a*b | c*d |\n| - | - |");
    equal(renderedText("| *a* | b |\n|---|---|"), "| a | b |\n|---|---|");
    equal(renderedText("5.1*–6.2* and 419\\*"), "5.1*–6.2* and 419*");
    equal(renderedText("```py\nx**2 + y**2\n```\nthe **eval**uation"), "```py\nx**2 + y**2\n```\nthe evaluation");
    equal(renderedText("~~~~\na *b* c\n~~~\nd *e* f\n~~~~\ng *h* i"), "~~~~\na *b* c\n~~~\nd *e* f\n~~~~\ng h i");
  });
  it("leave an indented code block as written, and unwrap an indented line that continues a paragraph", () => {
    equal(renderedText("Run it:\n\n    the **eval**uation\n\nthe **eval**uation"), "Run it:\n\n    the **eval**uation\n\nthe evaluation");
    equal(renderedText("the **eval**\n    uation and **b**"), "the eval\n    uation and b");
  });
  it("leave code alone inside list items and quotes, the fence indented to the item's content", () => {
    equal(renderedText("- item\n\n    ```\n    x **a**b\n    ```\n\n- the **eval**uation"), "- item\n\n    ```\n    x **a**b\n    ```\n\n- the evaluation");
    equal(renderedText("1.  item\n    ```\n    **a**b\n    ```"), "1.  item\n    ```\n    **a**b\n    ```");
    equal(renderedText("> ```\n> **a**b\n> ```\n\n> the **eval**uation"), "> ```\n> **a**b\n> ```\n\n> the evaluation");
    equal(renderedText("- a\n\n          **a**b\n\n- **c**d"), "- a\n\n          **a**b\n\n- cd");
  });
});

describe("a word the PDF breaks at a line end", () => {
  const e = entry("split", "re-/view", "additional human re-/view and correction");
  it("passes joined at its anchor", () => {
    passes(e, "costly additional human review and correction");
    equal(verdict(e, "human review and").reason, 'split: "human review and"');
  });
  it("fails with the hyphen kept, a hyphen and a space, or a space", () => {
    fails(e, "human re-view and", /^the hyphen kept: paper\.md reads "human re-view and", where the PDF reads "human review and"$/);
    fails(e, "human re- view and", /^left broken before a space: paper\.md reads "human re- view and"/);
    fails(e, "human re\nview and", /^a space where the PDF breaks the line: paper\.md reads "human re view and"/);
  });
  it("fails when the first half ends the text before a figure and the rest comes after it", () => {
    fails(e, "human re-\n\n**Figure 3.** Fixed categories.\n\nview and correction", /^left broken: paper\.md reads "human re-" with the rest of the word elsewhere/);
  });
  it("fails a broken form at its anchor though the joined form is there too", () => {
    fails(e, "human review and, then human re-view and", /^the hyphen kept/);
  });
  it("fails when the word isn't at its anchor, and says where it is", () => {
    fails(e, "a review of human error and", /^"human review and" is not in paper\.md; "review" is, once, not between these words$/);
    fails(e, "human and", /^"human review and" is not in paper\.md$/);
  });
  it("fails every entry when paper.md can't be read", () => {
    const vs = checkHyphenTruth(truthOf([e, e]), null, "paper.md missing");
    deepEqual(vs.map((v) => [v.item, v.pass, v.reason]), [["p1 re-/view", false, "paper.md missing"], ["p1 re-/view #2", false, "paper.md missing"]]);
  });
});

describe("a compound whose own hyphen falls at the line end", () => {
  const e = entry("compound", "multi-/hop", "into larger multi-/hop reasoning chains");
  it("passes with its hyphen", () => passes(e, "into larger multi-hop reasoning chains"));
  it("fails with the hyphen dropped, a space after it, a space for it, or its first half left alone", () => {
    fails(e, "larger multihop reasoning", /^the hyphen dropped/);
    fails(e, "larger multi- hop reasoning", /^left broken before a space/);
    fails(e, "larger multi hop reasoning", /^a space where the PDF has a hyphen/);
    fails(e, "larger multi-\n\nTable 4.\n\nhop reasoning", /^left broken: paper\.md reads "larger multi-"/);
  });
  it("keeps its hyphens when it has more than one", () => {
    const d = entry("compound", "2026-/09-10", "Accessed 2026-/09-10.", { anchor: [1, 0] });
    passes(d, "Accessed 2026-09-10.");
    fails(d, "Accessed 202609-10.", /^the hyphen dropped/);
  });
});

describe("a suspended hyphen at the line end", () => {
  const e = entry("suspended", "pre-/and", "both pre-/and post-training runs");
  it("keeps its hyphen and the space after it", () => {
    equal(e.word, "pre-");
    passes(e, "both pre- and post-training runs");
  });
  it("fails joined to the next word, closed up, or without its hyphen", () => {
    fails(e, "both pre-and post-training", /^joined to the next word/);
    fails(e, "both preand post-training", /^the hyphen and the space after it dropped/);
    fails(e, "both pre and post-training", /^the hyphen dropped/);
  });
});

describe("emphasis inside a word", () => {
  it("reads as the word", () => {
    passes(entry("split", "evalua-/tion", "the evalua-/tion of"), "the **eval**uation of");
    passes(entry("compound", "MATH-/500", "on MATH-/500 and"), "on MATH-*500* and");
  });
});

describe("a word lost at its break, the same words printed elsewhere", () => {
  // the review's repro: the PDF prints "run evaluation of" twice, once broken at a line end
  const e = entry("split", "evalua-/tion", "each run evalua-/tion of the model", { repeats: 2 });
  it("fails when paper.md prints the anchored form fewer times than the PDF", () => {
    fails(e, "each run of the model. Later, a second run evaluation of the data.", /^"run evaluation of" is in paper\.md once, where the PDF prints it 2 times$/);
  });
  it("passes when paper.md prints it as often", () => {
    equal(verdict(e, "each run evaluation of the model; a run evaluation of the data").reason, 'split: "run evaluation of", 2 times for the PDF\'s 2');
  });
  it("leaves out the occurrences the truth marks uncounted", () => {
    const u = { ...e, repeats: 3, uncounted: [{ page: 2, why: "in Figure 2's legend" }] };
    passes(u, "each run evaluation of the model; a run evaluation of the data");
    fails(u, "each run of the model; a run evaluation of the data", /where the PDF prints it 2 times \(and 1 more in a figure or across table cells\)$/);
  });
});

describe("anchors", () => {
  it("read only the side the truth names", () => {
    // the word before is math (𝑘nn), which the routes write differently
    const e = entry("split", "near-/est", "rank by 𝑘 near-/est neighbours", { anchor: [0, 1] });
    passes(e, "rank by $k$ nearest neighbours");
    fails(e, "rank by $k$ near-est neighbours", /^the hyphen kept: paper\.md reads "near-est neighbours"/);
  });
  it("read two tokens when the truth says so", () => {
    const e = entry("split", "re-/view", "to the re-/view board", { anchor: [2, 1] });
    passes(e, "to the review board");
    fails(e, "of the review board", /not in paper\.md/);
  });
  it("with no tokens, fail the count when it falls short, and otherwise fail as unchecked, never pass", () => {
    const e = entry("split", "sub-/task", "W}, sub-/task 𝑠𝑘", { anchor: [0, 0], flags: ["anchor: math either side"], repeats: 2 });
    fails(e, "each subtask $s_k$ and the next subtask",
      /^unchecked: no words either side anchor "subtask" at this break; paper\.md prints it 2 times \(the PDF's 2\), but no count shows one of them here$/);
    fails(e, "each sub-task", /^the hyphen kept: paper\.md reads "sub-task"/);
    // the word dropped at the break, printed elsewhere: once where the PDF prints it twice
    fails(e, "each $s_k$ and the next subtask", /^"subtask" is in paper\.md once, where the PDF prints it 2 times$/);
  });
  describe("reach past math on both sides: the PDF's count, or one more, and never fewer", () => {
    // 2611.33402v1 p3 "For model m ∈{L, W}, sub-/task sk and task i": 3 math tokens before the word and 1 after it in
    // the PDF; the TeX route writes "s_k", one more after it
    const e = entry("split", "sub-/task", "model m ∈{L, W}, sub-/task sk and task i,", {
      anchor: [0, 0], flags: ["anchor: math either side, reached past"], reach: { before: "model", after: "and", between: [[3, 4], [1, 2]] },
    });
    it("passes each route's text", () => {
      passes(e, "For model m ∈{L, W}, subtask sk and task i, cost");
      passes(e, "For model m∈{L,W}, subtask s_k and task i, cost");
    });
    it("passes one more token and fails two more", () => {
      passes(e, "For model m n ∈{L, W}, subtask s_k and task i");
      fails(e, "For model m n o ∈{L, W}, subtask s_k and task i", /^"model … subtask … and" is not in paper\.md; "subtask" is, once, not between these words$/);
      fails(e, "For model m ∈{L, W}, subtask s_k j and task i", /is not in paper\.md/);
    });
    it("fails a dropped math token on either side", () => {
      fails(e, "For model ∈{L, W}, subtask sk and task i", /^"model … subtask … and" is not in paper\.md/);
      fails(e, "For model m ∈{L, W}, subtask and task i", /^"model … subtask … and" is not in paper\.md/);
      fails(e, "For model W, subtask and task i", /is not in paper\.md/);
    });
    it("fails a broken form at the place it reaches", () => {
      fails(e, "For model m ∈{L, W}, sub-task sk and task i", /^the hyphen kept: paper\.md reads "model … sub-task … and"/);
      fails(e, "For model m ∈{L, W}, sub- sk and task i, then task", /^left broken: paper\.md reads "model … sub-"/);
    });
    it("is refused unless each range is the context's tokens between, up to REACH_EXTRA more", () => {
      const truth = (between: unknown): string | null => hyphenTruthProblem("x", [], truthOf([{ ...e, reach: { ...e.reach!, between } } as HyphenEntry]));
      equal(truth([[3, 4], [1, 2]]), null);
      equal(truth([[3, 5], [1, 2]]), 'entry 1 (sub-/task): reach\'s before range is [3, 5], where the context has 3 tokens between "model" and the word, so [3, 4]');
      ok(/reach's after range is \[1, 3\]/.test(truth([[3, 4], [1, 3]]) ?? ""), "wider");
      ok(/reach's before range is \[2, 4\]/.test(truth([[2, 4], [1, 2]]) ?? ""), "lower");
      ok(/reach's after range is \[0, 2\]/.test(truth([[3, 4], [0, 2]]) ?? ""), "lower");
      ok(/reach's before range is \[4, 5\]/.test(truth([[4, 5], [1, 2]]) ?? ""), "shifted");
      ok(/reach's after range is \[1, 1\]/.test(truth([[3, 4], [1, 1]]) ?? ""), "none more");
    });
    it("holds REACH_EXTRA equal to the builder's", () => {
      const build = readFileSync(join(root, "test", "fixtures", "ground-truth", "hyphens", "build.py"), "utf8");
      deepEqual([...build.matchAll(/^REACH_EXTRA = (\d+)$/gm)].map((m) => Number(m[1])), [REACH_EXTRA]);
    });
  });
});

describe("entries that share an anchored form", () => {
  // 2611.33402v1 p8: three references end "… Ac-/cessed 2026-10-06."
  const one = entry("split", "Ac-/cessed", "//x.org/a. Ac-/cessed 2026-10-06.", { anchor: [0, 1], repeats: 3 });
  const two = { ...one, context: "//x.org/b. Ac-/cessed 2026-10-06." };
  const three = { ...one, context: "//x.org/c. Ac-/cessed 2026-10-06." };
  const run = (paper: string) => checkHyphenTruth(truthOf([one, two, three]), paper, null);
  it("pass when paper.md holds the form once for each", () => {
    const vs = run("x.org/a. Accessed 2026-10-06. x.org/b. Accessed 2026-10-06. x.org/c. Accessed 2026-10-06.");
    deepEqual(vs.map((v) => v.pass), [true, true, true]);
    equal(vs[0]!.reason, 'split: "accessed 2026-10-06", 3 times for the PDF\'s 3');
  });
  it("fail one for each occurrence missing", () => {
    const vs = run("x.org/a. Accessed 2026-10-06. x.org/c. Accessed 2026-10-06.");
    deepEqual(vs.map((v) => [v.item, v.pass]), [["p1 Ac-/cessed", true], ["p1 Ac-/cessed #2", true], ["p1 Ac-/cessed #3", false]]);
    equal(vs[2]!.reason, '"accessed 2026-10-06" is in paper.md 2 times, where the PDF prints it 3 times, 3 of them broken at a line end');
  });
  it("count the PDF's unbroken occurrences too", () => {
    const four = (e: HyphenEntry): HyphenEntry => ({ ...e, repeats: 4 });
    const vs = checkHyphenTruth(truthOf([four(one), four(two), four(three)]), "Accessed 2026-10-06. Accessed 2026-10-06. Accessed 2026-10-06.", null);
    deepEqual(vs.map((v) => v.pass), [true, true, false]);
  });
  it("need one each even where a truth counts fewer than its breaks", () => {
    const short = (e: HyphenEntry): HyphenEntry => ({ ...e, repeats: 1 });
    const vs = checkHyphenTruth(truthOf([short(one), short(two), short(three)]), "Accessed 2026-10-06.", null);
    deepEqual(vs.map((v) => v.pass), [true, false, false]);
  });
});

describe("items", () => {
  it("are page and printed form, numbered when a page prints one break twice", () => {
    deepEqual(hyphenItems([{ page: 8, printed: "Ac-/cessed" }, { page: 8, printed: "Ac-/cessed" }, { page: 9, printed: "Ac-/cessed" }]),
      ["p8 Ac-/cessed", "p8 Ac-/cessed #2", "p9 Ac-/cessed"]);
  });
});

describe("the hyphen truth", () => {
  const good = entry("split", "re-/view", "human re-/view and");
  const sample = [{ page: 1, printed: "re-/view", word: "review", context: "human re-/view and" }];
  const problem = (e: Partial<HyphenEntry> | Record<string, unknown>, t: Partial<HyphenTruth> = {}): string | null =>
    hyphenTruthProblem("x", sample, { ...truthOf([{ ...good, ...e } as HyphenEntry]), ...t });

  it("is required when the main truth samples hyphens, and may be absent when it samples none", () => {
    equal(hyphenTruthProblem("x", sample, undefined), "missing: ground-truth/hyphens/<id>.json lists every line-end hyphen");
    equal(hyphenTruthProblem("x", [], undefined), null);
    equal(hyphenTruthProblem("x", null, undefined), null);
    equal(problem({}), null);
  });
  it("counts every line-end hyphen: found is entries plus exclusions", () => {
    equal(problem({}, { found: 2 }), "found 2 line-end hyphens, but lists 1 entries and 0 exclusions");
    equal(hyphenTruthProblem("x", sample, truthOf([good], [{ page: 3, printed: "Agent-/Bench", why: "table grid: Table 1" }])), null);
    ok(/exclusion 1/.test(hyphenTruthProblem("x", sample, truthOf([good], [{ page: 3, printed: "AgentBench", why: "" }])) ?? ""));
  });
  it("names only pages the PDF has, for entries, exclusions and uncounted occurrences", () => {
    const at = (e: Partial<HyphenEntry>, x: HyphenTruth["excluded"] = []): string | null =>
      hyphenTruthProblem("x", [], truthOf([{ ...good, ...e } as HyphenEntry], x), 4);
    equal(at({ page: 4, repeats: 2, uncounted: [{ page: 4, why: "in Figure 1" }] }), null);
    ok(/entry 1 \(re-\/view\): page 5 is past the PDF's 4/.test(at({ page: 5 }) ?? ""));
    ok(/an uncounted occurrence on page 9 is past the PDF's 4/.test(at({ repeats: 2, uncounted: [{ page: 9, why: "in Figure 1" }] }) ?? ""));
    ok(/exclusion 1: page 7 is past the PDF's 4/.test(at({}, [{ page: 7, printed: "Agent-/Bench", why: "table grid: Table 1" }]) ?? ""));
  });
  it("belongs to its paper", () => {
    ok(/^id "y"/.test(hyphenTruthProblem("x", sample, { ...truthOf([good]), id: "y" }) ?? ""));
  });
  it("holds every hand-read entry as it is", () => {
    ok(/the hand-read entry p1 "re-\/view" \("review"\) is not an entry/.test(problem({ page: 2 }) ?? ""));
  });
  it("needs each entry's printed form once in its context, at word boundaries", () => {
    ok(/one line end/.test(problem({ printed: "review" }) ?? ""));
    ok(/one line end/.test(problem({ printed: "re-/vi-/ew" }) ?? ""));
    ok(/more than once/.test(problem({ context: "human re-/view and re-/view" }) ?? ""));
    ok(/nowhere/.test(problem({ context: "human review and" }) ?? ""));
    ok(/runs into/.test(problem({ context: "humanre-/view and" }) ?? ""));
  });
  it("needs a kind, and the word that kind makes", () => {
    ok(/kind "joined"/.test(problem({ kind: "joined" as HyphenKind }) ?? ""));
    ok(/word "re-view", its kind makes "review"/.test(problem({ word: "re-view" }) ?? ""));
  });
  it("needs a flag where a dictionary or a reader decided, and where the HTML and the PDF disagree", () => {
    ok(/the dictionary tier needs a flag/.test(problem({ tier: "dictionary" }) ?? ""));
    equal(problem({ tier: "dictionary", flags: ["dictionary: 'review' is a word"] }), null);
    ok(/the reader tier needs a flag/.test(problem({ tier: "reader" }) ?? ""));
    ok(/disagree, which needs a flag/.test(problem({ elsewhere: { joined: 0, hyphenated: 2 } }) ?? ""));
    equal(problem({ elsewhere: { joined: 0, hyphenated: 2 }, flags: ["the HTML reads split here"] }), null);
  });
  it("needs the html tier's evidence and the pdf tier's counts to back it", () => {
    ok(/needs evidence/.test(problem({ evidence: undefined }) ?? ""));
    ok(/the pdf tier needs the word printed only joined/.test(problem({ tier: "pdf", elsewhere: { joined: 0, hyphenated: 0 } }) ?? ""));
    equal(problem({ tier: "pdf", elsewhere: { joined: 3, hyphenated: 0 } }), null);
    ok(/the pdf tier needs the word printed only hyphenated/.test(problem({ kind: "compound", word: "re-view", tier: "pdf", elsewhere: { joined: 1, hyphenated: 1 } }) ?? ""));
  });
  it("needs uncounted occurrences listed with page and why, leaving the break itself counted", () => {
    equal(problem({ repeats: 2, uncounted: [{ page: 2, why: "in Figure 2's legend" }] }), null);
    ok(/uncounted, when present/.test(problem({ repeats: 2, uncounted: [{ page: 2, why: "" }] }) ?? ""));
    ok(/uncounted, when present/.test(problem({ repeats: 2, uncounted: [] }) ?? ""));
    ok(/uncounted leaves none of the 1 occurrences/.test(problem({ uncounted: [{ page: 2, why: "in Figure 2" }] }) ?? ""));
  });
  it("needs entries at one anchored form to agree on its count, and the count to cover each break", () => {
    const at2 = { ...good, page: 2 };
    equal(hyphenTruthProblem("x", sample, truthOf([{ ...good, repeats: 2 }, { ...at2, repeats: 2 }])), null);
    equal(hyphenTruthProblem("x", sample, truthOf([{ ...good, repeats: 2 }, { ...at2, repeats: 3 }])),
      'p1 re-/view, p2 re-/view share "human review and" but not its repeats and uncounted');
    equal(hyphenTruthProblem("x", sample, truthOf([good, at2])), 'p1 re-/view, p2 re-/view break "human review and" 2 times, but it counts 1');
  });
  it("needs an anchor the context can fill, a flag for an empty one, and a repeat count", () => {
    ok(/fewer tokens than the anchor \[2, 1\]/.test(problem({ anchor: [2, 1] }) ?? ""));
    ok(/an anchor of no tokens needs a flag/.test(problem({ anchor: [0, 0] }) ?? ""));
    ok(/anchor is \[before, after\]/.test(problem({ anchor: [1] as unknown as [number, number] }) ?? ""));
    ok(/repeats/.test(problem({ repeats: 0 }) ?? ""));
  });
});

describe("the truth check", () => {
  const t = loadTruth(join(truthDir, "2611.33896v1.json"));
  it("validates a hyphen file whatever the main truth samples", () => {
    const noSample: Record<string, unknown> = { ...t, hyphens: { ...t.hyphens, found: 99 } };
    delete noSample.line_end_hyphens;
    deepEqual(truthProblems(noSample as GroundTruth).map((v) => v.item), ["line_end_hyphens", "hyphens"]);
    deepEqual(truthProblems({ ...t, line_end_hyphens: null, hyphens: { ...t.hyphens!, found: 99 } }).map((v) => v.item), ["hyphens"]);
  });
  it("needs the PDF's page count, and checks the hyphen file's pages against it", () => {
    const t = loadTruth(join(truthDir, "2611.33402v1.json"));
    equal(t.pages, 16);
    // the text truth names its page count too, and must agree
    deepEqual(truthProblems({ ...t, pages: 0 }).map((v) => v.item), ["pages", "text"]);
    const { pages: _gone, ...none } = t;
    deepEqual(truthProblems(none as GroundTruth).map((v) => v.item), ["pages", "text"]);
    const [first, ...rest] = t.hyphens!.entries;
    const late = { ...t.hyphens!, entries: [{ ...first!, page: 17 }, ...rest] };
    deepEqual(truthProblems({ ...t, hyphens: late }).map((v) => v.item), ["hyphens"]);
  });
  it("fails a hyphen file that reads null, sampled or not", () => {
    for (const sample of [t.line_end_hyphens, [], null]) {
      deepEqual(truthProblems({ ...t, line_end_hyphens: sample, hyphens: null }).map((v) => [v.item, v.reason]), [["hyphens", "not an object"]]);
    }
  });
});

describe("the six papers' hyphen truth", () => {
  const files = readdirSync(truthDir).filter((n) => n.endsWith(".json"));
  it("lists every line-end hyphen of each text layer: entries plus table cells", () => {
    // found: the line-end hyphens PyMuPDF and pdftotext -raw both find, page by page
    const counts = Object.fromEntries(files.map((f) => {
      const t = loadTruth(join(truthDir, f));
      return [t.id, [t.hyphens?.found, t.hyphens?.entries.length, t.hyphens?.excluded.length]];
    }));
    deepEqual(counts, {
      "2611.26897v1": [113, 113, 0],
      "2611.27106v1": [79, 32, 47],
      "2611.27139v1": [95, 89, 6],
      "2611.33402v1": [159, 156, 3],
      "2611.33791v1": [201, 200, 1],
      "2611.33896v1": [10, 10, 0],
    });
  });
  it("excludes only hyphens inside tables the truth lists", () => {
    for (const f of files) {
      const t = loadTruth(join(truthDir, f));
      const labels = new Set((t.tables?.items ?? []).map((i) => i.label));
      for (const x of t.hyphens?.excluded ?? []) {
        const label = /^table grid: (Table \d+) cell /.exec(x.why)?.[1];
        ok(label !== undefined && labels.has(label), `${f} p${x.page} ${x.printed}: ${x.why}`);
      }
    }
  });
  it("counts what paper.md must print, leaving out figure pictures and table rows a bundle may lay out otherwise", () => {
    const un = files.flatMap((f) => (loadTruth(join(truthDir, f)).hyphens?.entries ?? [])
      .filter((e) => e.uncounted).map((e) => `${f.slice(0, 12)} p${e.page} ${e.printed}: ${e.repeats - e.uncounted!.length} of ${e.repeats}`));
    deepEqual(un, ["2611.27139v1 p4 GLM-/5.3: 1 of 2", "2611.33791v1 p1 ag-/gregation: 1 of 2"]);
  });
  it("gives the hyphen family one verdict per entry, and coverage fails one that goes missing", () => {
    const t = loadTruth(join(truthDir, "2611.33896v1.json")) as GroundTruth;
    equal(expectedCounts(t).hyphen, 10);
    const vs = checkHyphenTruth(t.hyphens, "nothing here", null);
    equal(vs.length, 10);
    deepEqual(coverageVerdicts(t, vs.slice(1)).filter((v) => v.item === "hyphen").map((v) => v.reason), ["9 verdicts, the truth calls for 10"]);
  });
});
