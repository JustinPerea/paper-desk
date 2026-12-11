import assert from "node:assert/strict";
import { dirname, join, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { hasPython, runPython } from "./support/python";

/**
 * The PDF route's table grid (harness/table_grid.py): which printed words go in which cell. The fixture
 * (test/fixtures/table-grid.json, written by test/support/table-grid-gen.py) holds two kinds of case, each a layout
 * table and the words, line fonts and rules around it:
 *
 * - pages of test/fixtures/table-grid-synthetic.pdf, one per cause, set with PyMuPDF the way TeX sets the table
 *   that showed it. Each cause case gives main's grid (63f151d) a wrong cell; the guard cases ("guard:" in the
 *   fixture) are tables a rule must leave alone, and main gets them right too.
 * - tables of the six test papers (CC BY, see test/fixtures/README.md), recorded from their PDFs.
 *
 * test/support/table-grid.py runs the vendored grid on them, joining each cell's lines with the harness's own
 * join_lines, and prints the rows as table_block writes them.
 */
const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const HARNESS = join(ROOT, "agent/subagents/extractor/sandbox/workspace/paper_extract/harness");

type Case = { rows: string[][]; starts: number[]; joined?: string[] };

let cached: Record<string, Case> | undefined;
function run(): Record<string, Case> {
  if (cached) return cached;
  const r = runPython([join(ROOT, "test/support/table-grid.py"), HARNESS, join(ROOT, "test/fixtures/table-grid.json")]);
  assert.equal(r.status, 0, r.stderr);
  cached = JSON.parse(r.stdout) as Record<string, Case>;
  return cached;
}

function rows(name: string): string[][] {
  const c = run()[name];
  assert.ok(c, `no case ${name} in the fixture`);
  return c.rows;
}

/** A recorded table's shape, and the cells given as [row, column, printed text]. */
function cells(name: string, shape: [number, number], want: [number, number, string][]): void {
  const got = rows(name);
  assert.deepEqual([got.length, got[0]?.length], shape, `${name}: rows x columns`);
  for (const [r, c, text] of want) assert.equal(got[r]?.[c], text, `${name}: row ${r}, column ${c}`);
}

const skip = !hasPython && "no python3 on this machine";

test("columns: a layout boundary through words, or a missing one, is fitted again from the words", { skip }, () => {
  const blank = [
    ["Model", "Score", "Rank", "Notes", "Total"],
    ["Alpha", "0.71", "2", "", "13.4"],
    ["Beta", "0.64", "3", "", "11.9"],
    ["Gamma", "0.80", "1", "", "15.2"],
    ["Delta", "0.52", "4", "", "9.8"],
  ];
  assert.deepEqual(rows("blank-column"), blank, "guard: an empty column keeps its header and gutter");
  assert.deepEqual(rows("blank-column-refit"), blank, "a refit keeps the empty column");
  const twoLevel = [
    ["", "Quality", "", "Cost", ""],
    ["Subtask", "q_L", "q_W", "Lead", "Worker"],
    ["Planning", "8.2", "6.4", ".038", ".005"],
    ["Scaffold", "7.6", "6.0", ".041", ".007"],
    ["Backend", "7.1", "5.2", ".052", ".009"],
    ["Styling", "7.2", "7.2", ".030", ".004"],
  ];
  assert.deepEqual(rows("two-level"), twoLevel, "guard: a group header does not erase its sub-columns' gutter");
  assert.deepEqual(rows("two-level-refit"), twoLevel);
  // 2611.26897v1 Table 1: three columns the layout model read as two
  cells("2611.26897v1 Table 1", [5, 3], [
    [0, 1, "|𝑅|"],
    [1, 1, "11"],
    [1, 2, "Sonnet 4.5, GPT‑5.4‑nano"],
  ]);
  // 2611.33402v1 Table 5: "q_{L} q_{W}" and "¯g g^{max}" were one column each
  cells("2611.33402v1 Table 5", [11, 16], [
    [2, 5, "8.2"],
    [2, 6, "6.4"],
    [2, 7, ".18"],
    [2, 8, ".50"],
  ]);
  // 2611.33896v1 Table 9: gutters no wider than a word space, so only the header shows which gaps are columns
  cells("2611.33896v1 Table 9", [11, 7], [
    [1, 1, "LoopSpec"],
    [1, 2, "2.77 [2.73, 2.80]"],
    [1, 3, "2.81 [2.78, 2.84]"],
  ]);
  cells("2611.33791v1 Table 4", [22, 13], [
    [0, 1, "Interpretation rules"],
    [1, 1, "Perfect"],
    [1, 2, "F1"],
  ]);
});

test("cells: a header set with word spaces runs on across column boundaries; a row of numbers does not", { skip }, () => {
  assert.deepEqual(rows("header-run-on"), [
    ["", "Quality", "", "Saving", "Tier at q =", "", ""],
    ["Subtask", "q_L", "q_W", "(%)", ".10", ".40", ".75"],
    ["Planning", "8.2", "6.4", "87", "K", "K", "K"],
    ["Scaffold", "7.6", "6.0", "84", "c", "D", "D"],
    ["Backend", "7.1", "5.2", "77", "K", "c", "D"],
  ]);
  assert.deepEqual(rows("label-row-span"), [
    ["Model", "E", "Task A", "Task B", "Task C"],
    ["Sampling at temperature 1 and top-p 0.7", "", "", "", ""],
    ["Model X", "0", "5.0", "4.7", "4.8"],
    ["", "1", "3.8", "2.9", "3.4"],
  ]);
  cells("2611.27106v1 Table 6", [6, 5], [
    [0, 2, "Approx. MDE (quality)"],
    [1, 2, "0.024"],
    [1, 3, "0.999"],
  ]);
  cells("2611.33402v1 Table 1", [9, 5], [
    [0, 0, "Approach"],
    [0, 1, "Dynamic"],
    [0, 2, "Informed/tuned"],
  ]);
  cells("2611.33402v1 Table 2", [11, 7], [
    [0, 4, "Tier at δ ="],
    [0, 6, ""],
  ]);
  cells("2611.33791v1 Table 3", [21, 5], [
    [0, 1, "Perfect Value F1"],
    [0, 2, "Value F1"],
    [0, 3, "Grounding F1"],
  ]);
  cells("2611.33896v1 Table 8", [31, 7], [[16, 0, "Sampling at temperature 1 and top-p 0.7"]]);
  // "Floodgates" 3.3 pt before "6.73 (22.2)", in a row whose word space is 2.5 pt
  cells("2611.33896v1 Table 1", [40, 12], [
    [39, 1, "Floodgates"],
    [39, 2, "6.73 (22.2)"],
    [39, 3, "4.01 (8.1)"],
  ]);
  // "Rec." / "TinyLlama" and "LoopSpec": one PDF text line over two baselines
  cells("2611.33896v1 Table 9", [11, 7], [
    [9, 0, "Rec. TinyLlama"],
    [9, 1, "LoopSpec"],
  ]);
});

test("rows: printed rows are read from content order where the PDF writes row by row", { skip }, () => {
  const sections = [
    ["Method", "Easy", "Medium", "Hard"],
    ["Baselines", "", "", ""],
    ["Greedy search", "61.2", "44.0", "20.3"],
    ["Beam search", "63.5", "45.1", "22.8"],
    ["Ours", "", "", ""],
    ["Guided search", "70.4", "52.6", "31.0"],
    ["Guided search + replay", "72.9", "55.3", "33.4"],
  ];
  assert.deepEqual(rows("section-label"), sections, "guard: a section label row stays a row of its own");
  assert.deepEqual(rows("label-row-font"), sections, "a label line in its own font leaves the data row under it");
  assert.deepEqual(rows("wrapped-label"), [
    ["Document", "Challenge", "A", "B", "Mean"],
    ["Water loss audit 02", "Diagrams", "50", "20", "33"],
    ["Time location chart 02", "Long pages", "57", "78", "37"],
    ["Wireline log 01", "Long pages", "98", "7", "42"],
  ]);
  const calls = [
    ["Setting", "Planner", "Executor"],
    ["Calls per task", "12", "40"],
    ["Calls per step", "3", "9"],
    ["Retries", "2", "2"],
  ];
  assert.deepEqual(rows("row-split"), calls, "one layout row holding two printed rows");
  assert.deepEqual(rows("column-major"), calls, "guard: a table written column by column keeps the layout's rows");
  assert.deepEqual(rows("wrapped-cells"), [
    ["Check", "What it verifies", "Typical gap"],
    ["Schema", "Every call returns an object that matches the declared schema", "Provider enforcement differs between SDKs"],
    ["Latency", "Each response arrives within the stated budget", "Cold starts"],
  ]);
  cells("2611.27106v1 Table 1", [6, 3], [[3, 1, "Tools, trajectories, path or state success"]]);
  cells("2611.33402v1 Table 8", [8, 3], [
    [0, 2, "Terminal-Bench"],
    [1, 1, "300"],
    [2, 0, "Worker, steps per hand-off"],
    [2, 1, "35"],
  ]);
  cells("2611.33791v1 Table 9", [12, 21], [[2, 0, "Water loss audit 02"]]);
});

test("rows: a cell set across several rows goes to the first row of its span", { skip }, () => {
  assert.deepEqual(rows("multirow-label"), [
    ["Model", "Method", "A1", "A2", "B1", "B2"],
    ["Model A 7B", "Draft", "2.51 (3.1)", "2.10 (2.8)", "2.60 (3.2)", "2.34 (3.0)"],
    ["", "Tree", "2.77 (3.5)", "2.40 (3.3)", "2.81 (3.5)", "2.53 (3.4)"],
    ["", "Wave", "2.34 (3.1)", "1.85 (2.4)", "2.47 (3.2)", "2.10 (2.7)"],
    ["", "Floodgates", "5.04 (7.5)", "4.16 (6.3)", "4.69 (7.0)", "4.41 (6.7)"],
    ["Model B 13B", "Draft", "3.92 (7.7)", "3.47 (7.2)", "context too long", ""],
    ["", "Tree", "5.79 (12.6)", "4.95 (12.4)", "", ""],
    ["", "Wave", "4.20 (7.6)", "3.06 (5.5)", "", ""],
    ["", "Floodgates", "6.73 (22.2)", "4.01 (8.1)", "", ""],
    ["Model C 1B", "Draft", "5.38", "5.03", "5.68", "5.41"],
    ["", "Floodgates", "5.04 (20.4)", "3.28 (7.6)", "6.97 (28.5)", "4.66 (11.0)"],
  ]);
  cells("2611.33896v1 Table 1", [40, 12], [
    [2, 0, "Ouro 1.4B"],
    [5, 0, ""],
    [6, 0, ""],
  ]);
  cells("2611.33896v1 Table 2", [16, 6], [
    [1, 1, "Method"],
    [1, 2, "Greedy"],
    [2, 0, "Ouro 1.4B Thinking"],
    [2, 1, "LoopSpec"],
    [2, 2, "2.72 (3.3)"],
  ]);
  cells("2611.33896v1 Table 12", [8, 12], [
    [2, 0, "Recurrent Llama 3.2"],
    [6, 0, "Recurrent TinyLlama"],
    [6, 10, "prompts exceed max context length"],
  ]);
});

test("guard: content order written in another order, or out of place, moves nothing", { skip }, () => {
  // the multirow page written in a shuffled order: each label line stays in the row it is level with, as the layout
  // model reads it, and each cell reads left to right
  assert.deepEqual(rows("shuffled-order"), [
    ["Model", "Method", "A1", "A2", "B1", "B2"],
    ["", "Draft", "2.51 (3.1)", "2.10 (2.8)", "2.60 (3.2)", "2.34 (3.0)"],
    ["Model A", "Tree", "2.77 (3.5)", "2.40 (3.3)", "2.81 (3.5)", "2.53 (3.4)"],
    ["7B", "Wave", "2.34 (3.1)", "1.85 (2.4)", "2.47 (3.2)", "2.10 (2.7)"],
    ["", "Floodgates", "5.04 (7.5)", "4.16 (6.3)", "4.69 (7.0)", "4.41 (6.7)"],
    ["", "Draft", "3.92 (7.7)", "3.47 (7.2)", "", ""],
    ["Model B", "Tree", "5.79 (12.6)", "4.95 (12.4)", "context", ""],
    ["13B", "Wave", "4.20 (7.6)", "3.06 (5.5)", "too long", ""],
    ["", "Floodgates", "6.73 (22.2)", "4.01 (8.1)", "", ""],
    ["Model C", "Draft", "5.38", "5.03", "5.68", "5.41"],
    ["1B", "Floodgates", "5.04 (20.4)", "3.28 (7.6)", "6.97 (28.5)", "4.66 (11.0)"],
  ]);
  // written row by row, except that the last row's "Mean", its value and two column names come out of place, as an
  // OCR text layer can write them: a piece moves only up over an empty span, as one run of words, and never into a
  // cell when either is a number
  assert.deepEqual(rows("misplaced-order"), [
    ["LOTS WHOSE RATES ARE MEASURED", "", "", "", ""],
    ["Lot", "t", "Rate", "k", "g"],
    ["112", "+340", "-48", "0.86", "14.2"],
    ["357", "-12", "-31", "0.27", "13.5"],
    ["731", "+960", "+52", "2.18", "12.9"],
    ["Mean", "", "", "", "13.1"],
  ]);
});

test("cells: a group header goes to the leftmost column of its span", { skip }, () => {
  const groups = [
    ["", "Accuracy", "", "", "Cost", "", "", "Final"],
    ["Model", "Easy", "Mid", "Hard", "Easy", "Mid", "Hard", "Rank"],
    ["Alpha", "61", "44", "20", "1.2", "2.4", "3.9", "2"],
    ["Beta", "70", "52", "31", "1.5", "2.8", "4.4", "1"],
  ];
  assert.deepEqual(rows("group-span-rule"), groups, "the span read from the \\cmidrule under the label");
  assert.deepEqual(rows("group-span-centre"), groups, "no rule: the label centred over its three columns");
  cells("2611.27139v1 Table 1", [11, 8], [
    [0, 1, "Vanilla"],
    [0, 2, ""],
    [0, 4, "Obligation"],
  ]);
  cells("2611.27139v1 Table 3", [11, 7], [
    [0, 1, "Vanilla"],
    [0, 4, "Obligation"],
    [1, 1, "Cited a / o"],
    [1, 2, "QL [95% CI]"],
  ]);
  cells("2611.27139v1 Table 13", [10, 9], [
    [0, 1, "Vanilla"],
    [0, 5, "Obligation"],
    [1, 3, "Excess"],
  ]);
  cells("2611.33791v1 Table 1", [10, 8], [
    [0, 1, "Extraction challenges"],
    [0, 6, "Evaluation"],
  ]);
  cells("2611.33791v1 Table 5", [23, 8], [[0, 1, "Grounding F1"]]);
});

test("cells: rotated column names are one cell each, under their group header's first column", { skip }, () => {
  assert.deepEqual(rows("rotated"), [
    ["", "", "Extraction tools", "", "", "Agents", "", ""],
    ["Document", "Kind", "Tool One Fast", "Tool One Deep", "Tool Two", "Agent A Max", "Agent A", "Agent B"],
    ["Audit report", "Diagrams", "50", "20", "25", "76", "100", "15"],
    ["Rate sheet", "Tables", "57", "78", "2", "99", "96", "0"],
  ]);
  cells("2611.33791v1 Table 9", [12, 21], [
    [0, 2, "Extraction APIs"],
    [0, 10, "Coding agents"],
  ]);
});

test("cells: a cell's lines join as the paper's paragraphs do", { skip }, () => {
  // each cell holds what the harness's join_lines makes of its lines, whatever that rule decides for a hyphen
  const c = run()["cell-joins"]!;
  assert.deepEqual(c.rows[0], ["Approach", "Routing", "Notes"]);
  assert.deepEqual([c.rows[1]![0], c.rows[1]![2], c.rows[2]![0], c.rows[2]![2]], c.joined);
  assert.deepEqual([c.rows[1]![0], c.rows[1]![2], c.rows[2]![0]], ["Model-card-based", "descriptions only", "Terminal-Bench"]);
  assert.deepEqual([c.rows[1]![1], c.rows[2]![1]], ["Static", "Dynamic"]);
  cells("2611.33791v1 Table 1", [10, 8], [[1, 3, "Cross-references"]]);
});
