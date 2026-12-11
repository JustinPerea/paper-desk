import assert from "node:assert/strict";
import { dirname, join, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { hasPython, runPython } from "./support/python";

/**
 * A box the layout model labels page-header or page-footer goes back to the body when furniture.py doesn't call it
 * page furniture (a page number, a running head or a piece of one, the arXiv stamp). test/support/furniture-writer.py
 * loads what assemble_pdf.py then does with it: the class its text gives it (returned_class) and a footnote put back
 * together across the two columns (join_footnote_pieces). The cases are the boxes the six papers and the corpus
 * return.
 */
const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const HARNESS = join(ROOT, "agent/subagents/extractor/sandbox/workspace/paper_extract/harness");
const skip = !hasPython && "no python3 on this machine";

type Out = { classes: string[]; pieces: [string, string[]][] };
function run(req: object): Out {
  const r = runPython([join(ROOT, "test/support/furniture-writer.py"), HARNESS], { input: JSON.stringify(req) });
  assert.equal(r.status, 0, r.stderr);
  return JSON.parse(r.stdout) as Out;
}

test("a returned box takes the class its text gives it", { skip }, () => {
  const out = run({
    classes: [
      // 2611.27106v1 page 9, labelled page-header: a numbered display
      ["6 conditions × 3 replicates × (100 + 50 + 50 + 50 + 50) task rows = 5,400. (3)", "page-header"],
      // 2611.33791v1 page 13, labelled page-header: a numbered heading
      ["A.2.1 Interpretation rules", "page-header"],
      ["3.2 Results", "page-header"],
      // 1512.03385 page 11, a footnote by its mark
      ["[^6]: http://host.robots.ox.ac.uk:8080/anonymous/3OJ4OJ.html, submitted on 2015-11-26.", "page-footer"],
      // 2611.34722 page 8 prints footnote 5 with a mark the text layer doesn't raise: at the page foot, a footnote
      ["5 https://fred.stlouisfed.org/.", "page-footer"],
      // a sentence that starts with a number is no heading; a reference to an equation is no display
      ["2 of the 5 runs failed.", "page-header"],
      ["as in Eq. (3) above", "page-header"],
    ],
  });
  assert.deepEqual(out.classes, ["formula", "section-header", "section-header", "footnote", "footnote", "text", "text"]);
});

test("a footnote split over the two columns' feet is put back together in column order", { skip }, () => {
  // 2611.31334 page 3: the layout model lists the right column's piece first
  const out = run({
    pieces: [
      [3, 50, 100, "text", null, ["Body text of the page."]],
      [3, 325, 712.5, "footnote", "page-footer", ["weighted averages in fluid dynamics."]],
      [3, 56.5, 710.7, "footnote", "page-footer", ["[^1]: We use this term for population-weighted averages in loose analogy to mass-"]],
      // a note that ends a sentence takes nothing after it
      [4, 56.5, 700, "footnote", "page-footer", ["[^2]: A complete note."]],
      [4, 325, 700, "footnote", "page-footer", ["5 https://fred.stlouisfed.org/."]],
    ],
  });
  assert.deepEqual(out.pieces, [
    ["text", ["Body text of the page."]],
    ["footnote", ["[^1]: We use this term for population-weighted averages in loose analogy to mass-",
      "weighted averages in fluid dynamics."]],
    ["footnote", ["[^2]: A complete note."]],
    ["footnote", ["5 https://fred.stlouisfed.org/."]],
  ]);
});
