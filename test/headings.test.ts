import assert from "node:assert/strict";
import { dirname, join, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { hasPython, runPython } from "./support/python";

/**
 * Section headings the layout model labels list-item (harness/assemble_pdf.py, numbered_headings). A one-line block
 * that starts with a section number becomes a heading when the number fills a gap in the paper's own numbered
 * headings and the block is printed in exactly the style of a heading of the same depth. test/support/heading-cases.py
 * runs the function on the blocks below; each block's spans are [text, font, size].
 */
const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const HARNESS = join(ROOT, "agent/subagents/extractor/sandbox/workspace/paper_extract/harness");
const skip = !hasPython && "no python3 on this machine";

type Span = [string, string, number];
type Block = { cls: string; text: string; lines?: string[]; spans: Span[]; owned?: boolean };

function promoted(papers: Block[][]): string[][] {
  const r = runPython([join(ROOT, "test/support/heading-cases.py"), HARNESS], { input: JSON.stringify({ papers }) });
  assert.equal(r.status, 0, r.stderr);
  return (JSON.parse(r.stdout) as { promoted: string[][] }).promoted;
}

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
