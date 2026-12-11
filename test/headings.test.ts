import assert from "node:assert/strict";
import { dirname, join, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { hasPython, runPython } from "./support/python";

/**
 * Section headings the layout model labels list-item (harness/assemble_pdf.py, numbered_headings). A one-line block
 * that starts with a section number becomes a heading when the number fills a gap in the paper's own numbered
 * headings and the block is printed in exactly the style of a heading of the same depth; the blocks between two
 * numbered headings are taken only together. And section-header blocks that are lines of an indented passage, such as
 * a quoted prompt, inside a column that has a numbered heading (indented_headings), become text.
 * test/support/heading-cases.py runs both functions on the blocks below.
 */
const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const HARNESS = join(ROOT, "agent/subagents/extractor/sandbox/workspace/paper_extract/harness");
const skip = !hasPython && "no python3 on this machine";

/** [text, font, size], or with the span's left and right edges: [text, font, size, x0, x1]. */
type Span = [string, string, number] | [string, string, number, number, number];
type Block = { cls: string; text: string; page?: number; x?: number; x1?: number; lines?: string[]; spans: Span[]; owned?: boolean };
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

test("a numbered heading labelled list-item or text that fills a gap in the heading numbers, in their style, is a heading", { skip }, () => {
  // Must fire, one case per paper:
  // - 2611.27139v1's headings: "2" is the first child's parent (2 before 2.1), "4.2" and "4.3" are judged together
  //   between 4.1 and 4.4, and "5" follows 4.4 a level up; the reference list's "6. …" is never taken, whatever its
  //   style (mutants: no first-child rule, no level-up rule, reference list read);
  // - a heading the layout model labelled text (mutant: only list-item read);
  // - the headings' font with one subset prefix and the block's with another (mutant: subset prefix kept);
  // - "5 LLAMA 2", whose trailing number is a span of its own one word space after the text (mutant: any trailing
  //   number makes a contents line);
  // - "A.2" in an appendix after the reference list, whose heading "A.1" ends the list (mutant: the list never ends).
  const SUB = (cls: string, prefix: string, num: string, words: string): Block =>
    ({ cls, text: `${num} ${words}`, spans: [[num, `${prefix}+${R}`, 12], [" " + words, `${prefix}+${R}`, 9.6]] });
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
    [h1("section-header", "1", "INTRODUCTION"), BODY, h1("text", "2", "METHOD"), BODY, h1("section-header", "3", "RESULTS"), BODY],
    [SUB("section-header", "ABCDEF", "1", "INTRODUCTION"), BODY, SUB("list-item", "GHIJKL", "2", "METHOD"), BODY, SUB("section-header", "ABCDEF", "3", "RESULTS"), BODY],
    [
      h1("section-header", "4", "MODELS"),
      BODY,
      { cls: "list-item", text: "5 LLAMA 2", spans: [["5", R, 12], [" LLAMA", R, 9.6], [" 2", R, 12]] },
      BODY,
      h1("section-header", "6", "RESULTS"),
      BODY,
    ],
    [
      h1("section-header", "1", "INTRODUCTION"),
      BODY,
      plain("section-header", "References", 12),
      plain("list-item", "Ann Author. Hydra. 2024."),
      h2("section-header", "A.1", "SETUP"),
      h2("list-item", "A.2", "PROMPTS"),
      h2("section-header", "A.3", "COSTS"),
      BODY,
    ],
  ]);
  assert.deepEqual(out, [
    [
      "2 ROLE INTEGRITY AND THE RI-BENCH SCENARIOS",
      "4.2 COURT: THE PLANTED ERROR RARELY REACHES THE RULING",
      "4.3 PARLIAMENT: OBJECTIONS ARE RAISED AND DROPPED",
      "5 CONCLUSION",
    ],
    ["2 METHOD"],
    ["2 METHOD"],
    ["5 LLAMA 2"],
    ["A.2 PROMPTS"],
  ]);
});

test("numbered list items, contents lines and blocks in other styles stay as they are", { skip }, () => {
  // Must not fire, one case per paper:
  // - headings set in the body's own style: the block can't be told from a numbered paragraph (mutant: no body test);
  // - "3.2 …" fills the gap but is printed in a list's style (mutant: no style test);
  // - "3.3" again after the heading 3.3 (mutant: no test against the heading before);
  // - "3.5" just before the heading 3.5 (mutant: no test against the heading after);
  // - a contents line with dot leaders (mutant: no contents test), one with an ellipsis (mutant: dots only), and one
  //   whose page number is a span of its own far to the right (mutant: leaders only);
  // - a block of two lines (mutant: no one-line test);
  // - a block inside a figure (mutant: owned blocks read);
  // - a contributions list set in the heading style between the headings 1 and 4: its first item doesn't follow the
  //   heading 1, so none of it is taken (mutant: each block judged alone, which took items 2 and 3);
  // - a list in the heading style numbered 2, 2, 3 between the headings 1 and 4 (mutant: no test inside the run);
  // - "4.2" between 4.1 and 4.3, printed in the style of the depth-1 headings (mutant: style looked up across depths).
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
    [h2("section-header", "3.5", "COSTS"), h1("list-item", "4", "DISCUSSION … 7"), h1("section-header", "5", "CONCLUSION"), BODY],
    [
      h2("section-header", "3.5", "COSTS"),
      { cls: "list-item", text: "4 DISCUSSION 7", spans: [["4", R, 12], [" DISCUSSION", R, 9.6], ["7", R, 12, 500, 506]] },
      h1("section-header", "5", "CONCLUSION"),
      BODY,
    ],
    [
      h2("section-header", "3.5", "COSTS"),
      { ...h1("list-item", "4", "DISCUSSION OF THE RESULTS"), lines: ["4 DISCUSSION OF", "THE RESULTS"] },
      h1("section-header", "5", "CONCLUSION"),
      BODY,
    ],
    [h2("section-header", "3.5", "COSTS"), { ...h1("list-item", "4", "DISCUSSION"), owned: true }, h1("section-header", "5", "CONCLUSION"), BODY],
    [
      h1("section-header", "1", "INTRODUCTION"),
      BODY,
      h1("list-item", "1", "A BENCHMARK OF ROLE INTEGRITY"),
      h1("list-item", "2", "A MEASURE OF DROPPED OBJECTIONS"),
      h1("list-item", "3", "AN ANALYSIS ACROSS SCENARIOS"),
      BODY,
      h1("section-header", "4", "RESULTS"),
      BODY,
    ],
    [
      h1("section-header", "1", "INTRODUCTION"),
      h1("list-item", "2", "A BENCHMARK"),
      h1("list-item", "2", "A MEASURE"),
      h1("list-item", "3", "AN ANALYSIS"),
      h1("section-header", "4", "RESULTS"),
      BODY,
    ],
    [
      h1("section-header", "4", "RESULTS"),
      h2("section-header", "4.1", "PEER REVIEW"),
      h1("list-item", "4.2", "COURT"),
      h2("section-header", "4.3", "PARLIAMENT"),
      BODY,
    ],
  ]);
  assert.deepEqual(out, [[], [], [], [], [], [], [], [], [], []]);
});

/**
 * A two-column paper: its numbered headings start at 70.9 (left column) and 306.1 (right), its justified paragraphs end
 * at 290.4–290.9 and 525.6–526.0, and its body text is 10.9 pt. A passage line is a ragged block ending at 504.2.
 */
const para = (x: number, x1: number, page = 11, cls = "text"): Block =>
  ({ ...plain(cls, "The worker scored 7.2 of 10 on these tasks. ".repeat(4), 10.9), lines: ["The worker scored 7.2 of 10 on", "these tasks."], x, x1, page });
const at = (b: Block, x: number, page = 11): Block => ({ ...b, x, page });
const COLUMNS: Block[] = [para(70.9, 290.9, 2), para(70.9, 290.4, 2), para(306.1, 526.0, 2), para(306.1, 525.6, 2)];
const LEFT_EDGE = at(h1("section-header", "1", "INTRODUCTION"), 70.9, 1);
const EDGES: Block[] = [...COLUMNS, LEFT_EDGE, at(h1("section-header", "3.3", "COMPILING"), 306.1, 3)];
const TEXT = (x: number, page = 11): Block => para(x, 504.2, page);
const HEAD = (text: string, x: number, page = 11): Block => at(plain("section-header", text, 9.1), x, page);
const demoted = (papers: Block[][]) => run(papers).demoted;

test("an unnumbered heading inside an indented passage, between its lines, is text", { skip }, () => {
  // Must fire, one case per paper:
  // - 2611.33402v1 page 11: the prompt excerpt's lines start at 327.6 and 327.7, its title "Prose guidance, …" at the
  //   column's edge 306.1, and "Work the worker handles well — hand these off by default" at 327.5 between two of its
  //   lines (mutant: indented_headings finding nothing; column ends only where paragraphs end at exactly the same x);
  // - the passage line after the heading labelled list-item (mutant: only text neighbours read);
  // - a paper with one two-line block at the right column's edge that ends at 318.0, short of the heading: one
  //   paragraph's right edge is not a column end (mutant: a column end from a single paragraph).
  const out = demoted([
    [
      ...EDGES,
      at(plain("section-header", "Prose guidance, δ = 0.75 (excerpt).", 10.9), 306.1),
      TEXT(327.7),
      HEAD("Work the worker handles well — hand these off by default", 327.5),
      TEXT(327.6),
    ],
    [...EDGES, TEXT(327.7), HEAD("Work the worker handles well", 327.5), para(327.6, 504.2, 11, "list-item")],
    [...EDGES, para(306.1, 318.0, 4), TEXT(327.7), HEAD("Work the worker handles well", 327.5), TEXT(327.6)],
  ]);
  assert.deepEqual(out, [
    ["Work the worker handles well — hand these off by default"],
    ["Work the worker handles well"],
    ["Work the worker handles well"],
  ]);
});

test("headings at the column's edge, centred, numbered, in a column with no numbered heading, or with only one indented neighbour stay headings", { skip }, () => {
  // Must not fire, one case per paper:
  // - a heading at the column's edge between paragraphs at the edge, the commonest case (mutant: no em test);
  // - a centred "Abstract" with body text at the edge around it (mutant: no test of the block after it);
  // - an indented heading whose block before it is at the edge (mutant: no test of the block before it);
  // - an indented numbered heading between indented lines: a numbered heading's start is a column edge itself;
  // - an indented heading whose neighbours are on other pages (mutant: no page test);
  // - "Limitations" at the right column's edge in a paper whose numbered headings are all in the left column: the
  //   left edge is in another column (mutant: edges counted across columns);
  // - the same in a paper whose paragraphs share no right edge, so its columns are unknown (mutant: no column ends
  //   needed);
  // - a heading 5 pt right of the edge, less than an em, between lines that start where it does (mutant: 1 pt for
  //   the em);
  // - an indented heading whose neighbours start 3 pt from it (mutant: 5 pt for the 1.5 pt tolerance);
  // - an indented heading that is the last block, after one passage line (mutant: no test that both neighbours
  //   exist);
  // - an indented heading followed by a table at its start (mutant: neighbours of any class);
  // - an indented heading whose block before it, a figure's text at its start, belongs to the figure: the block
  //   before it that counts is the paragraph at the edge (mutant: owned blocks read);
  // - a heading 1 pt left of an edge, in a paper whose numbered subsection headings start at 92.5 and its sections at
  //   70.9: it starts at the 92.5 edge, within the 1.5 pt tolerance (mutant: an edge counts only at or left of the
  //   heading, which measures it from 70.9).
  const RAGGED = [para(70.9, 280.2, 2), para(70.9, 284.9, 2), para(306.1, 497.3, 2), para(306.1, 519.3, 2)];
  const out = demoted([
    [...EDGES, TEXT(306.1), HEAD("Ethics Statement", 306.1), TEXT(306.1)],
    [...EDGES, TEXT(157.8, 1), at(plain("section-header", "Abstract", 12), 157.8, 1), para(70.9, 290.9, 1)],
    [...EDGES, para(306.1, 526.0), HEAD("Indented title", 327.5), TEXT(327.6)],
    [...EDGES, TEXT(327.7), at(h2("section-header", "3.4", "INDENTED NUMBERED"), 327.5), TEXT(327.6)],
    [...EDGES, TEXT(327.7, 10), HEAD("A heading", 327.5, 11), TEXT(327.6, 12)],
    [...COLUMNS, LEFT_EDGE, para(306.1, 526.0), HEAD("Limitations", 306.1), para(306.1, 526.0)],
    [...RAGGED, LEFT_EDGE, para(306.1, 503.6), HEAD("Limitations", 306.1), para(306.1, 512.4)],
    [...EDGES, TEXT(311.1), HEAD("A heading", 311.1), TEXT(311.1)],
    [...EDGES, TEXT(330.5), HEAD("A heading", 327.5), TEXT(330.5)],
    [...EDGES, TEXT(327.7), HEAD("A heading", 327.5)],
    [...EDGES, TEXT(327.7), HEAD("A heading", 327.5), at(plain("table", "Tier Cost"), 327.6)],
    [...EDGES, para(306.1, 526.0), { ...TEXT(327.6), owned: true }, HEAD("A heading", 327.5), TEXT(327.6)],
    [...EDGES, at(h2("section-header", "1.1", "SETUP"), 92.5, 1), TEXT(91.5), HEAD("A heading", 91.5), TEXT(91.5)],
  ]);
  assert.deepEqual(out, [[], [], [], [], [], [], [], [], [], [], [], [], []]);
});
