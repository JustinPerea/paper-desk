import assert from "node:assert/strict";
import { dirname, join, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { hasPython, runPython } from "./support/python";

/**
 * Section headings the layout model labels list-item (harness/assemble_pdf.py, numbered_headings). A one-line block
 * that starts with a section number becomes a heading when the number fills a gap in the paper's own numbered
 * headings and the block is printed in exactly the style of a heading of the same depth. And section-header blocks
 * that are lines of an indented passage, such as a quoted prompt (indented_headings), become text.
 * test/support/heading-cases.py runs both functions on the blocks below; each block's spans are [text, font, size].
 */
const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const HARNESS = join(ROOT, "agent/subagents/extractor/sandbox/workspace/paper_extract/harness");
const skip = !hasPython && "no python3 on this machine";

type Span = [string, string, number];
type Block = { cls: string; text: string; page?: number; x?: number; lines?: string[]; spans: Span[]; owned?: boolean };
type Result = { promoted: string[][]; demoted: string[][] };

function run(papers: Block[][]): Result {
  const r = runPython([join(ROOT, "test/support/heading-cases.py"), HARNESS], { input: JSON.stringify({ papers }) });
  assert.equal(r.status, 0, r.stderr);
  return JSON.parse(r.stdout) as Result;
}
const promoted = (papers: Block[][]) => run(papers).promoted;

const R = "NimbusRomNo9L-Regu";
/** A block printed like 2611.27139v1's headings: the number and capitals larger, the small capitals smaller. */
const styled = (cls: string, num: string, words: string, big: number, small: number): Block =>
  ({ cls, text: `${num} ${words}`, spans: [[num, R, big], [" " + words, R, small]] });
const h1 = (cls: string, num: string, words: string) => styled(cls, num, words, 12, 9.6);
const h2 = (cls: string, num: string, words: string) => styled(cls, num, words, 10, 8);
const plain = (cls: string, text: string, size = 10): Block => ({ cls, text, spans: [[text, R, size]] });
const BODY = plain("text", "The agent is asked to act within its role and the scenario checks whether it does so. ".repeat(3));

test("a numbered heading labelled list-item that fills a gap in the heading numbers, in their style, is a heading", { skip }, () => {
  // "2" is the first child's parent (2 before 2.1), "4.2" and "4.3" are judged together between 4.1 and 4.4, and "5"
  // follows 4.4 a level up. The reference list's "6. …" is never taken, whatever its style. Mutants caught: without
  // the first-child rule "2" stays a list item; without the level-up rule "5" does; reading the reference list
  // takes "6. Ann Author".
  const out = promoted([
    [
      h1("section-header", "1", "INTRODUCTION"),
      BODY,
      h1("list-item", "2", "ROLE INTEGRITY AND THE RI-BENCH SCENARIOS"),
      h2("section-header", "2.1", "OBLIGATIONS, INTERVENTIONS AND ENDPOINTS"),
      BODY,
      h1("section-header", "3", "METHOD"),
      h1("section-header", "4", "RESULTS"),
      h2("section-header", "4.1", "PEER REVIEW"),
      h2("list-item", "4.2", "COURT: THE PLANTED ERROR RARELY REACHES THE RULING"),
      BODY,
      h2("list-item", "4.3", "PARLIAMENT: OBJECTIONS ARE RAISED AND DROPPED"),
      h2("section-header", "4.4", "ACROSS SCENARIOS"),
      h1("list-item", "5", "CONCLUSION"),
      plain("section-header", "References", 12),
      h1("list-item", "6.", "Ann Author. Hydra. 2024."),
    ],
  ]);
  assert.deepEqual(out, [[
    "2 ROLE INTEGRITY AND THE RI-BENCH SCENARIOS",
    "4.2 COURT: THE PLANTED ERROR RARELY REACHES THE RULING",
    "4.3 PARLIAMENT: OBJECTIONS ARE RAISED AND DROPPED",
    "5 CONCLUSION",
  ]]);
});

test("numbered list items, contents lines and blocks in other styles stay as they are", { skip }, () => {
  // Must not fire, one case per paper:
  // - headings set in the body's own style: the block can't be told from a numbered paragraph (mutant: no body test);
  // - "3.2 …" fills the gap but is printed in a list's style (mutant: no style test);
  // - "3.3" again after the heading 3.3 (mutant: no test against the heading before);
  // - "3.5" just before the heading 3.5 (mutant: no test against the heading after);
  // - a contents line with dot leaders and a page number (mutant: no contents test);
  // - a block of two lines (mutant: no one-line test);
  // - a block inside a figure (mutant: owned blocks read).
  const out = promoted([
    [plain("section-header", "1 Introduction"), BODY, plain("list-item", "2 Method"), BODY, plain("section-header", "3 Results"), BODY],
    [
      h1("section-header", "1", "INTRODUCTION"),
      h2("section-header", "3.1", "SETUP"),
      plain("list-item", "3.2 Pick the strongest argument and say why.", 9),
      h2("section-header", "3.3", "RESULTS"),
      h2("list-item", "3.3", "RESULTS AGAIN"),
      h2("section-header", "3.4", "LIMITS"),
      h2("list-item", "3.5", "COSTS"),
      h2("section-header", "3.5", "COSTS AND RISKS"),
      BODY,
    ],
    [h2("section-header", "3.5", "COSTS"), h1("list-item", "4", "DISCUSSION . . . . . . . . 7"), h1("section-header", "5", "CONCLUSION"), BODY],
    [
      h2("section-header", "3.5", "COSTS"),
      { ...h1("list-item", "4", "DISCUSSION OF THE RESULTS"), lines: ["4 DISCUSSION OF", "THE RESULTS"] },
      h1("section-header", "5", "CONCLUSION"),
      BODY,
    ],
    [h2("section-header", "3.5", "COSTS"), { ...h1("list-item", "4", "DISCUSSION"), owned: true }, h1("section-header", "5", "CONCLUSION"), BODY],
  ]);
  assert.deepEqual(out, [[], [], [], [], []]);
});

/** A paper whose numbered headings start at 70.9 (left column) and 306.1 (right), set in 10.9 pt body text. */
const at = (b: Block, x: number, page = 11): Block => ({ ...b, x, page });
const EDGES: Block[] = [at(h1("section-header", "1", "INTRODUCTION"), 70.9, 1), at(h1("section-header", "3.3", "COMPILING"), 306.1, 3)];
const TEXT = (x: number, page = 11): Block => at({ ...plain("text", "The worker scored 7.2 of 10 on these tasks. ".repeat(4), 10.9) }, x, page);

test("an unnumbered heading inside an indented passage, between its lines, is text", { skip }, () => {
  // 2611.33402v1 page 11: the prompt excerpt's lines start at 327.6 and 327.7, its title "Prose guidance, …" at the
  // column's edge 306.1, and "Work the worker handles well — hand these off by default" at 327.5 between two of its
  // lines. Mutant caught: indented_headings finding nothing.
  const out = run([[
    ...EDGES,
    at(plain("section-header", "Prose guidance, δ = 0.75 (excerpt).", 10.9), 306.1),
    TEXT(327.7),
    at(plain("section-header", "Work the worker handles well — hand these off by default", 9.1), 327.5),
    TEXT(327.6),
  ]]);
  assert.deepEqual(out.demoted, [["Work the worker handles well — hand these off by default"]]);
});

test("headings at the column's edge, centred, numbered or with only one indented neighbour stay headings", { skip }, () => {
  // Must not fire, one case per paper:
  // - a heading at the column's edge between paragraphs at the edge, the commonest case (mutant: no em test);
  // - a centred "Abstract" with body text at the edge around it (mutant: no test of the block after it);
  // - an indented heading whose block before it is at the edge (mutant: no test of the block before it);
  // - an indented numbered heading between indented lines: a numbered heading's start is a column edge itself;
  // - an indented heading whose neighbours are on other pages (mutant: no page test).
  const out = run([
    [...EDGES, TEXT(306.1), at(plain("section-header", "Ethics Statement", 10.9), 306.1), TEXT(306.1)],
    [...EDGES, TEXT(157.8, 1), at(plain("section-header", "Abstract", 12), 157.8, 1), TEXT(70.9, 1)],
    [...EDGES, TEXT(306.1), at(plain("section-header", "Indented title", 10.9), 327.5), TEXT(327.6)],
    [...EDGES, TEXT(327.7), at(h2("section-header", "3.4", "INDENTED NUMBERED"), 327.5), TEXT(327.6)],
    [...EDGES, TEXT(327.7, 10), at(plain("section-header", "A heading", 10.9), 327.5, 11), TEXT(327.6, 12)],
  ]);
  assert.deepEqual(out.demoted, [[], [], [], [], []]);
});
