import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { hasPython, runPython } from "./support/python";

/**
 * The PDF route's caption pairing (harness/pairing.py): which caption owns which picture or table block. The
 * fixture holds layout items recorded from main-branch runs of the test papers (work/layout_items.json, the pairing
 * fields left out) and two synthetic pages; test/support/caption-pairing.py runs the vendored pairing on them with
 * a stand-in rect. Each case on a paper was wrong before this change: a table caption printed below its grid lost the
 * grid to the caption below it, and a figure the layout model read as a table had no image. The synthetic pages hold
 * the cases each rule must not fire on.
 */
const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const HARNESS = join(ROOT, "agent/subagents/extractor/sandbox/workspace/paper_extract/harness");

type Paper = {
  captions: Record<string, (number | string)[]>;
  legends: Record<string, number[]>;
  unowned: (number | string)[];
  owned: (number | string)[];
  front: string[];
  /** a table block cut at a caption inside it: each part ("113.0", "113.1") with its rows as [row, y0, y1] */
  cut: Record<string, number[][]>;
  front_skipped: string[];
};

type Cut = [number, number, number[][]];
type Box = [number, number, number, number];
type Output = Record<string, Paper> & {
  grow: Record<string, number[]>;
  cuts: Record<string, Cut[]>;
  wraps: Record<string, [Box, Box] | null>;
  /** pairing.wrap_tables, and pairing.wrap_part for each of the case's words */
  wrap_tables: Record<string, { tables: [Box, Box][]; parts: (["caption" | "grid", number] | null)[] }>;
  grids: Record<string, Box[][]>;
  /** pairing.table_rows and pairing.part_table on a layout model's table dict */
  part_tables: Record<string, { rows: ([number, number] | null)[] | null; part: { cells: (Box | null)[][]; extract: string[][]; row_count: number; bbox: Box; markdown: null } }>;
};

let cached: Output | undefined;
function run(): Output {
  if (cached) return cached;
  const r = runPython([join(ROOT, "test/support/caption-pairing.py"), HARNESS, join(ROOT, "test/fixtures/caption-pairing.json")]);
  assert.equal(r.status, 0, r.stderr);
  cached = JSON.parse(r.stdout) as Output;
  return cached;
}

const skip = !hasPython && "no python3 on this machine";

test("table captions printed below their grids keep their own grids (2611.33791v1 Tables 3/4 and 6/7)", { skip }, () => {
  const p = run()["2611.33791v1"]!;
  // page 7: grid 87, then "Table 3: Overall results" under it; page 8: grid 90, then "Table 4" under it
  assert.deepEqual(p.captions["Table 3"], [87], "Table 3 keeps only its own grid, not Table 4's on the next page");
  assert.deepEqual(p.captions["Table 4"], [90]);
  // page 27: grid 236, "Table 6", grid 238, "Table 7": the caption between two grids takes the one above it
  assert.deepEqual(p.captions["Table 6"], [236]);
  assert.deepEqual(p.captions["Table 7"], [238]);
  assert.deepEqual(p.captions["Table 5"], [232]);
  assert.deepEqual(p.captions["Table 8"], [242]);
  assert.deepEqual(p.captions["Figure 4"], [80]);
  assert.deepEqual(p.unowned, []);
});

test("the same holds on 2611.27106v1 and 2611.33402v1, which also print table captions below", { skip }, () => {
  const a = run()["2611.27106v1"]!;
  assert.deepEqual([a.captions["Table 3"], a.captions["Table 4"]], [[54], [56]]);
  // page 12: one box round two grids with "Table 9" printed inside it is cut there; each caption gets its own grid
  assert.deepEqual([a.captions["Table 9"], a.captions["Table 10"]], [["113.0"], ["113.1"]]);
  const b = run()["2611.33402v1"]!;
  // page 5: two columns, each a grid over its caption; Table 2 no longer takes the grid of Table 3 beside it
  assert.deepEqual([b.captions["Table 2"], b.captions["Table 3"]], [[56], [63]]);
});

test("a paper with table captions above its grids pairs as before (2611.27139v1)", { skip }, () => {
  const p = run()["2611.27139v1"]!;
  // page 7: "Table 2", grid 43, "Table 3" 28 pt below that grid, grid 45
  assert.deepEqual([p.captions["Table 2"], p.captions["Table 3"]], [[43], [45]]);
});

test("a figure caption claims the uncaptioned 'table' block right above it, with its panel titles", { skip }, () => {
  const p = run()["2611.26897v1"]!;
  // page 9: bar charts with printed values, read by the layout model as tables
  assert.deepEqual(p.captions["Figure 3"], [81, 77, 79, 78, 80], "the grid, then '(a) Category breakdown' and the rest");
  assert.deepEqual(p.captions["Figure 5"], [91, 89, 90]);
  assert.deepEqual(p.captions["Figure 4"], [], "Figure 4's bars have no block; the crop comes from the drawings");
  for (const k of [77, 78, 79, 80, 81, 89, 90, 91]) assert.ok(p.owned.includes(k), `block ${k} belongs to a figure`);
  assert.deepEqual(run()["2611.27106v1"]!.captions["Figure 1"], [16]);
  assert.deepEqual(run()["2611.33402v1"]!.captions["Figure 1"], [41]);
});

test("a figure caption never takes a grid that has a table caption next to it", { skip }, () => {
  for (const id of ["synthetic-above", "synthetic-below"]) {
    const p = run()[id]!;
    assert.deepEqual(p.captions["Table 1"], [id === "synthetic-above" ? 3 : 2], id);
    assert.deepEqual(p.captions["Figure 2"], [], id);
  }
});

test("a figure's pictures are the ones joined to the caption; a logo further up is not one (2611.26897v1)", { skip }, () => {
  const p = run()["2611.26897v1"]!;
  assert.deepEqual(p.captions["Figure 1"], [1], "picture 1, not the 10 pt icon (block 0) in the author block");
  assert.deepEqual(p.unowned, [0]);
  // page 13: two pictures with panel labels between them stay one figure
  assert.deepEqual(p.captions["Figure 9"], [124, 128]);
});

test("a figure caption printed before the Abstract leaves the author block (2611.26897v1 Figure 1)", { skip }, () => {
  const p = run()["2611.26897v1"]!;
  assert.ok("Figure 1" in p.captions, "found as a caption");
  assert.deepEqual(p.front, ["Code Docs"], "the caption line is no longer part of the author block");
});

test("a figure caption over a chart drawn as paths, with no picture block, is a caption (2611.33896v1 Figure 1)", { skip }, () => {
  const p = run()["2611.33896v1"]!;
  // page 1 and the paper's caption-class figure captions ("Figure 2 Floodgates …", no punctuation after the number)
  assert.deepEqual(p.captions["Figure 1"], [], "accepted on the drawings above it");
  assert.deepEqual(Object.keys(p.captions).filter((k) => k.startsWith("Table")), [], "'Table 2 summarizes…' rules unchanged");
  assert.deepEqual(run()["synthetic-drawn"]!.captions["Figure 1"], [], "the synthetic page the cases below vary");
});

test("the drawings rule does not take a sentence or a caption without its drawings right above it", { skip }, () => {
  const cases: Record<string, string> = {
    "synthetic-drawn-few": "9 drawings above it, not 10",
    "synthetic-drawn-gap": "the lowest drawing 30 pt above it, more than 24",
    "synthetic-drawn-comma": "'Figure 1, left, shows …'",
    "synthetic-drawn-paren": "'Figure 1 (right) shows …'",
    "synthetic-drawn-style": "'Figure 1 Results are …' in a paper whose captions read 'Figure 2. …'",
  };
  for (const [id, why] of Object.entries(cases)) {
    assert.equal("Figure 1" in run()[id]!.captions, false, `${id}: ${why}`);
    assert.deepEqual(run()[id]!.captions["Figure 2"], [4], id);
  }
});

test("the drawings rule accepts real captions whose first words are not a plain sentence", { skip }, () => {
  // a paper whose captions read "Figure 2. …"; each start below is a caption on the drawings above it
  const cases: Record<string, string> = {
    "synthetic-drawn-ok-panel": "Figure 1",
    "synthetic-drawn-ok-digit": "Figure 1",
    "synthetic-drawn-ok-bare-colon": "Figure 1",
    "synthetic-drawn-ok-bare-fig": "Fig. 1",
    "synthetic-drawn-ok-quoted": "Figure 1",
    "synthetic-drawn-ok-math": "Figure 1",
  };
  for (const [id, label] of Object.entries(cases)) {
    assert.deepEqual(run()[id]!.captions[label], [], `${id}: accepted as a caption`);
  }
});

test("a figure caption does not take a grid that is next to a table caption, owned or not", { skip }, () => {
  // grid, "Table 1:", grid, then "Figure 2:" under the lower grid; the first has a paper whose table captions sit above
  // their grids, the second one whose captions sit below ("Table 2:" on page 2), so Table 1 takes the upper grid first
  for (const id of ["synthetic-table-between", "synthetic-table-between-below"]) {
    const p = run()[id]!;
    assert.deepEqual(p.captions["Figure 2"], [], id);
    assert.ok(p.captions["Table 1"]!.includes(id.endsWith("below") ? 1 : 3), id);
  }
});

test("a figure caption does not take a grid that a table caption away from it claims", { skip }, () => {
  // the grid's caption 70 pt above it with a paragraph between, or in the other column; a figure caption right under it
  for (const id of ["synthetic-table-far", "synthetic-table-column"]) {
    const p = run()[id]!;
    assert.deepEqual(p.captions["Table 1"], [3], id);
    assert.deepEqual(p.captions["Figure 2"], [], id);
  }
});

test("a table caption far from its grid keeps that grid, and a chart lower on the page still goes to its figure", { skip }, () => {
  // Table 1, a paragraph, its grid 3, body text, then grid 5 right above "Figure 2:"
  const p = run()["synthetic-table-far-chart"]!;
  assert.deepEqual([p.captions["Table 1"], p.captions["Figure 2"]], [[3], [5]]);
});

test("a picture in the next column at the same height is not joined to a figure; panels side by side are", { skip }, () => {
  const p = run()["synthetic-two-columns"]!;
  assert.deepEqual([p.captions["Figure 1"], p.captions["Figure 2"]], [[1], [3]]);
  // three panels over a short centred caption that lies under the middle one only
  assert.deepEqual(run()["synthetic-three-panels"]!.captions["Figure 1"], [1, 2, 3]);
});

test("caption-like lines in the author block that are not under the right block stay there", { skip }, () => {
  const p = run()["synthetic-front"]!;
  // "Figure 1. …" 150 pt below the picture, and "Table 1. …" right under a picture rather than a table
  assert.deepEqual(p.front, ["Figure 1. An overview of the system, printed far below the logo.", "Table 1. Notation used in the paper."]);
  assert.deepEqual(p.captions, {});
});

test("a chart's crop grows to the frame lines its box cuts through, whatever their order, within its column and above its caption", { skip }, () => {
  const g = run().grow;
  // box (100, 100, 300, 200); a line runs out of it to x 400, where a frame line is reached only through that line
  assert.deepEqual(g["order-ab"], [100, 100, 400, 205], "grown to both, and stopped at the caption's top edge (205)");
  assert.deepEqual(g["order-ba"], g["order-ab"], "the same with the drawings in the other order");
  assert.deepEqual(g["touching"], [100, 100, 300, 200], "drawings that only touch the box's edge do not count");
  assert.deepEqual(g["column"], [100, 100, 315, 200], "a one-column caption keeps the crop in its column");
  assert.deepEqual(g["caption"], [100, 100, 300, 205], "a line running into the caption stops at its top edge");
  assert.deepEqual(g["too-big"], [100, 100, 300, 200], "a drawing much larger than the box is not one of its frames");
});

test("a table block with a table caption printed inside it is cut there, one table per part", { skip }, () => {
  const a = run()["2611.27106v1"]!;
  // rows 0-5 are Table 9's grid; row 6 holds Table 9's caption (166.7-190.6) and, below it, Table 10's header, so it
  // is clipped to start at the caption's foot; the 8 pt above the caption holds no words and is dropped
  assert.deepEqual(a.cut["113.0"]!.map((r) => r[0]), [0, 1, 2, 3, 4, 5]);
  assert.deepEqual(a.cut["113.1"]![0], [6, 190.6, 228.4]);
  assert.deepEqual(a.cut["113.1"]!.map((r) => r[0]), [6, 7, 8, 9, 10, 11, 12]);

  const s = run()["synthetic-table-inside"]!;
  assert.deepEqual([s.captions["Table 2"], s.captions["Table 3"]], [["1.0"], ["1.1"]]);
  // the row the caption overlaps keeps its part above the caption (with words); the 5 pt below it holds none
  assert.deepEqual(s.cut, { "1.0": [[0, 100, 130], [1, 130, 160], [2, 160, 190]], "1.1": [[3, 205, 240], [4, 240, 270], [5, 270, 300]] });
});

test("a table block is not cut by text that is not a table caption inside it, or by a caption at its edge or beside it", { skip }, () => {
  const r = run()["synthetic-table-inside-ref"]!;
  assert.deepEqual([r.cut, r.captions["Table 3"]], [{}, [1]], "'Table 3 shows that …' inside the box is a sentence");
  const f = run()["synthetic-table-inside-figure"]!;
  assert.deepEqual([f.cut, f.captions["Table 3"]], [{}, [1]], "a figure caption inside the box cuts nothing");
  const c = run().cuts;
  assert.deepEqual(c["inside"], [
    [100, 150, [[0, 100, 120], [1, 120, 140], [2, 140, 150]]],
    [170, 230, [[2, 170, 190], [3, 190, 210], [4, 210, 230]]],
  ], "the synthetic box the cases below vary");
  for (const [name, why] of Object.entries({
    edge: "a caption reaching into the box's top edge, as one printed just above its grid: no rows above it",
    top: "a caption inside the box 2 pt under its top, the grid below it: the band above is thinner than a line",
    beside: "a caption in the next column, overlapping the box by less than half its width",
    "no-geometry": "a row the layout model gave no full geometry, which cannot be placed",
    below: "a caption below the box",
  })) {
    assert.deepEqual(c[name], [], `${name}: ${why}`);
  }
  // with a caption inside the box as well, one reaching into its top edge takes its band out of the first part
  assert.deepEqual(c["edge-and-inside"], [
    [120, 150, [[1, 120, 140], [2, 140, 150]]],
    [170, 230, [[2, 170, 190], [3, 190, 210], [4, 210, 230]]],
  ]);
});

test("a caption's band is cut out only when nothing else is printed beside it, and overlapping captions take out one band", { skip }, () => {
  const c = run().cuts;
  // caption x 0-150 in a 300-wide block, y 100-120: a table word at x 200-260 in that band would land in no part
  assert.deepEqual(c["word-beside-caption"], [], "a word beside the caption, in its band");
  assert.deepEqual(c["caption-words-only"], [
    [50, 100, [[0, 50, 80], [1, 80, 100]]],
    [120, 200, [[3, 120, 150], [4, 150, 200]]],
  ], "the same block with only the caption's own words in the band");
  assert.deepEqual(c["caption-word-at-edge"], c["caption-words-only"], "a caption word whose centre lies within 1 pt of its box");
  // the band's top and bottom allow the same 1 pt: a word beside the caption 0.5 pt below it sits in a 3 pt sliver of
  // row 118-123 that the cut would drop; 1.5 pt below, in a row the cut leaves whole, it does not stop the cut
  assert.deepEqual(c["word-below-caption"], [], "a word beside the caption, its centre 0.5 pt below the band");
  assert.deepEqual(c["word-past-band"], c["caption-words-only"], "a word beside the caption, 1.5 pt below the band");
  // captions at y 100-200 and 120-130: one band, 100-200, so rows 130-190 stay out of both parts
  assert.deepEqual(c["overlapping-captions"], [[50, 100, [[0, 50, 100]]], [200, 300, [[5, 200, 250], [6, 250, 300]]]]);
  // min_band applies to a row the caption clips; a 3 pt row the cut leaves whole is kept
  assert.deepEqual(c["short-row"], [
    [100, 150, [[0, 100, 120], [1, 120, 123], [2, 123, 150]]],
    [170, 230, [[3, 170, 200], [4, 200, 230]]],
  ]);
  // captions listed bottom first are taken top to bottom
  assert.deepEqual(c["two-captions-bottom-first"], [
    [100, 150, [[0, 100, 120], [1, 120, 150]]],
    [170, 250, [[2, 170, 200], [3, 200, 250]]],
    [270, 330, [[4, 270, 300], [5, 300, 330]]],
  ]);
  // a row the cut leaves whole stays in its part without words; a clipped sliver without words is dropped
  assert.deepEqual(run()["synthetic-table-inside-empty-row"]!.cut["1.1"], [[3, 205, 240], [4, 240, 270], [5, 270, 300]]);
});

test("a cut part's table keeps its own rows, clipped, and empties the text of a row the caption clipped", { skip }, () => {
  const t = run().part_tables;
  const p = t["clipped-row"]!;
  assert.deepEqual(p.rows, [[100, 160], [160, 230], [230, 300]]);
  assert.deepEqual(p.part.cells, [[[80, 190.6, 300, 230], [300, 190.6, 530, 230]], [[80, 230, 300, 300], [300, 230, 530, 300]]]);
  // row 1 held the caption and the row below it: its layout text spans the caption, so it is read again from its words
  assert.deepEqual(p.part.extract, [["", ""], ["E", "F"]]);
  assert.deepEqual([p.part.row_count, p.part.bbox, p.part.markdown], [2, [80, 190.6, 530, 300], null]);
  assert.deepEqual(t["cell-without-box"]!.rows, [[0, 1], null], "a row with a cell the layout model gave no box");
  assert.equal(t["rows-without-text"]!.rows, null, "cells and text for a different number of rows: no grid");
});

test("a ruled table in the right-hand column of a text block, body text wrapped round it, is cut out of the block", { skip }, () => {
  // 2611.33896v1 page 8: Table 3's label at x 305.7, its booktabs rules at y 259.1, 273.7 and 316.8, and body text on
  // the left up to x 287.9; the caption runs from the label to the first rule, the grid from the first rule to the last
  const w = run().wraps;
  assert.deepEqual(w["2611.33896v1-p8"], [[304.7, 195.2, 549.0, 259.1], [304.7, 259.1, 549.0, 316.8]]);
  for (const [name, why] of Object.entries({
    reference: "the body's '(Table 3)', a reference inside a sentence",
    edge: "a label at the block's left edge, as a line starting 'Table 3 shows …' would be, even over rules across the block",
    "no-rules": "no rule at least 60% of the column's width below the label (only the grid's 15 pt underlines, words between them)",
    crossing: "a word that crosses the label's x between the label and the last rule",
    "double-rule": "two rules with no words between them",
    "left-words-only": "rules in the column with only the body text's words between them",
    "full-width-centred": "a full-width table under a centred caption whose label sits in a gap between its columns",
  })) {
    assert.equal(w[name], null, `${name}: ${why}`);
  }
  for (const [name, why] of Object.entries({
    "rule-above-label": "a rule in the column above the label",
    "text-above-label": "a line across the gutter above the label, where the block's text has not yet split",
    "rule-below-block": "a rule in the column 3.5 pt below the block's foot",
    "rule-past-block-edge": "a rule under the grid that runs past the block's right edge",
  })) {
    assert.deepEqual(w[name], w["2611.33896v1-p8"], `${name}: ${why}`);
  }
});

test("a wrapped table's grid ends at its own last rule when another table follows in the same column", { skip }, () => {
  // Table 3's caption (y 110-132), its rules at y 140, 154 and 200, rows 12 pt apart; a second ruled table below
  const w = run().wraps;
  const one: [Box, Box] = [[299, 110, 550, 140], [299, 140, 550, 200.4]];
  assert.deepEqual(w["one-table"], one);
  assert.deepEqual(w["reference-beside-grid"], one, "a caption label in the body text left of the gutter is not a stop");
  for (const [name, why] of Object.entries({
    "two-tables-caption": "Table 4's caption between the tables (its label passed as a stop); 25 pt of blank, under 2.5 lines",
    "two-tables-gap": "20 pt with no printed line between Table 3's last rule and the next table's first",
    "two-tables-note": "a note under Table 3, then 43 pt of blank (more than 2.5 lines) before the next table",
  })) {
    assert.deepEqual(w[name], one, `${name}: ${why}`);
  }
});

test("two wrapped tables in one column both come out, and every word of the block lands in exactly one part", { skip }, () => {
  const fixture = JSON.parse(readFileSync(join(ROOT, "test/fixtures/caption-pairing.json"), "utf8"));
  const wraps = fixture.wraps;
  const wordsOf = (name: string): Box[] => {
    const own = fixture.wrap_tables[name];
    const from = own.from ? wraps.cases[own.from] : {};
    const c = { ...wraps[{ ...from, ...own }.base ?? "base"], ...from, ...own };
    return [...c.words, ...(c.extra_words ?? [])];
  };
  const inside = (b: Box, [x, y]: [number, number]) => b[0] <= x && x <= b[2] && b[1] <= y && y <= b[3];
  // a word is given a kept table's grid when its centre lies in it, else that table's caption, else the body; the
  // part it is given is one whose box holds it, and no other box holds it except a grid's caption on their shared rule
  const onePart = (name: string) => {
    const { tables, parts } = run().wrap_tables[name]!;
    const words = wordsOf(name);
    assert.equal(parts.length, words.length);
    words.forEach((w, i) => {
      const c: [number, number] = [(w[0] + w[2]) / 2, (w[1] + w[3]) / 2];
      const hits = tables.flatMap(([cap, grid], k) => [
        ...(inside(grid, c) ? [["grid", k]] : []),
        ...(inside(cap, c) ? [["caption", k]] : []),
      ]);
      const sharedRule = hits.length === 2 && hits[0]![0] === "grid" && hits[1]![0] === "caption" && hits[0]![1] === hits[1]![1];
      assert.ok(hits.length <= 1 || sharedRule, `${name}: word ${i} lies in ${JSON.stringify(hits)}`);
      assert.deepEqual(parts[i], hits[0] ?? null, `${name}: word ${i}`);
    });
    const count = (p: string) => parts.filter((x) => (x ? `${x[0]} ${x[1]}` : "body") === p).length;
    return Object.fromEntries(["body", "caption 0", "grid 0", "caption 1", "grid 1"].map((p) => [p, count(p)]));
  };
  // Table 3 (caption y 110-132, rules 140-200) and Table 4 below it (caption y 220-242, rules 250-310), right of the
  // gutter, with body text on the left: each table is found from its own label, Table 4's no longer left as body text
  const both: [Box, Box][] = [
    [[299, 110, 550, 140], [299, 140, 550, 200.4]],
    [[299, 220, 550, 250], [299, 250, 550, 310.4]],
  ];
  assert.deepEqual(run().wrap_tables["two-tables"]!.tables, both);
  assert.deepEqual(onePart("two-tables"), { body: 3, "caption 0": 3, "grid 0": 8, "caption 1": 3, "grid 1": 8 });
  // at most one table: Table 4's caption and grid stay in the body
  assert.deepEqual(run().wrap_tables["two-tables-most-one"]!.tables, both.slice(0, 1));
  assert.deepEqual(onePart("two-tables-most-one"), { body: 14, "caption 0": 3, "grid 0": 8, "caption 1": 0, "grid 1": 0 });
  // a second label left of the first table's gutter, whose run of rules is the same: its boxes overlap the kept
  // table's, so it is skipped, and its label word stays in the body
  assert.deepEqual(run().wrap_tables["overlap"]!.tables, [[[109, 5, 400, 40], [109, 40, 400, 100.4]]]);
  assert.deepEqual(onePart("overlap"), { body: 3, "caption 0": 2, "grid 0": 2, "caption 1": 0, "grid 1": 0 });
  assert.deepEqual(run().wrap_tables["overlap"]!.parts.at(-1), ["grid", 0], "a word centred on the rule between caption and grid");
});

test("a grid the layout model missed gets one row per printed line and one column per gap no word crosses", { skip }, () => {
  const g = run().grids["2611.33896v1-p8"]!;
  // the header spans the space inside "2.55 (2.9)", so the printed 5 x 5 grid; the column edges fall where the
  // paper's shading of the last row changes cell (385.0, 420.1, 448.0, 488.8)
  assert.deepEqual([g.length, g[0]!.length], [5, 5]);
  assert.deepEqual(g[0]!.map((c) => c[0]).concat(g[0]!.at(-1)![2]), [304.7, 385.0, 420.1, 448.0, 488.8, 549.0]);
  assert.deepEqual(g.map((r) => r[0]![1]).concat(g.at(-1)![0]![3]), [259.1, 272.8, 284.8, 294.3, 303.9, 316.8]);
  // without the header the rows alone must not split at the space inside "2.55 (2.9)" (7 columns), nor merge
  const d = run().grids["no-header"]!;
  assert.deepEqual([d.length, d[0]!.length], [4, 5]);
  assert.deepEqual(d[0]!.map((c) => c[0]).concat(d[0]!.at(-1)![2]), [304.7, 389.8, 422.0, 446.1, 490.1, 549.0]);
});

test("a table on the next page continues the table before it, with nothing between; one two pages on does not", { skip }, () => {
  assert.deepEqual(run()["synthetic-continued"]!.captions["Table 1"], [2, 3]);
  const far = run()["synthetic-continued-far"]!;
  assert.deepEqual([far.captions["Table 1"], far.unowned], [[2], [3]]);
});

test("rows read as text blocks side by side, between two parts of one table, belong to that table", { skip }, () => {
  const p = run()["synthetic-absorbed"]!;
  assert.deepEqual(p.captions["Table 1"], [2, 5]);
  assert.deepEqual(p.owned, [2, 3, 4, 5], "the two row blocks (3 and 4) are the table's, not body text");
});

test("a table between a picture and its figure caption is the figure's legend, unless other text is printed there", { skip }, () => {
  assert.deepEqual(run()["synthetic-legend"]!.legends["Figure 1"], [2]);
  assert.equal(run()["synthetic-legend-text"]!.legends["Figure 1"], undefined, "a paragraph between the picture and the table");
});

test("a table caption keeps the grids on the paper's side and drops one it took by default from the other side", { skip }, () => {
  const p = run()["synthetic-side"]!;
  // Table 2 sets the side (captions above their grids); Table 1, 50 pt from a grid above and one below, keeps the one below
  assert.deepEqual([p.captions["Table 1"], p.unowned], [[3], [1]]);
});

test("a page-1 caption under its picture whose lines are not in the author block stays there and is reported", { skip }, () => {
  const p = run()["synthetic-front-skipped"]!;
  assert.deepEqual(p.front_skipped, ["Figure 1. An overview of the system, printed far below the logo."]);
  assert.deepEqual(p.captions, {});
});
