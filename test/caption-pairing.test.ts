import assert from "node:assert/strict";
import { dirname, join, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { hasPython, runPython } from "./support/python";

/**
 * The PDF route's caption pairing (harness/pairing.py): which caption owns which picture or table block. The
 * fixture holds layout items recorded from main-branch runs of the test papers (work/layout_items.json, the pairing
 * fields left out) and two synthetic pages; test/support/caption-pairing.py runs the vendored pairing on them with
 * a stand-in rect. Each case was wrong before this change: a table caption printed below its grid lost the grid to
 * the caption below it, and a figure the layout model read as a table had no image.
 */
const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const HARNESS = join(ROOT, "agent/subagents/extractor/sandbox/workspace/paper_extract/harness");

type Paper = {
  captions: Record<string, number[]>;
  legends: Record<string, number[]>;
  unowned: number[];
  owned: number[];
  front: string[];
};

let cached: Record<string, Paper> | undefined;
function run(): Record<string, Paper> {
  if (cached) return cached;
  const r = runPython([join(ROOT, "test/support/caption-pairing.py"), HARNESS, join(ROOT, "test/fixtures/caption-pairing.json")]);
  assert.equal(r.status, 0, r.stderr);
  cached = JSON.parse(r.stdout) as Record<string, Paper>;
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
  // page 12: one box round two grids with "Table 9" printed inside it; it goes to Table 9, whose rows come first
  assert.deepEqual([a.captions["Table 9"], a.captions["Table 10"]], [[113], []]);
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
  assert.deepEqual(p.captions, { "Figure 1": [] }, "accepted on the drawings above it; 'Table 2 summarizes…' rules unchanged");
});
