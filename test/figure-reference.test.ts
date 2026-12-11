import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { hasPython, runPython } from "./support/python";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const HARNESS = join(ROOT, "agent/subagents/extractor/sandbox/workspace/paper_extract/harness");

type Run = {
  refs: Record<string, { printed_lines: number; ocr_words: number | null }>;
  file: { version: number; figures: Record<string, { printed_lines: number; ocr_words: number | null }> } | null;
  ref_fails: string[];
  fails: string[];
  report: string[];
  unchecked: string[];
  missing: string[];
  worklist: string[];
};

function cases(python?: string): Record<string, unknown> & { real: boolean } {
  const dir = mkdtempSync(join(tmpdir(), "paper-desk-figure-reference-"));
  try {
    const r = runPython([join(ROOT, "test/support/figure_reference_cases.py"), HARNESS, dir], python ? { python } : {});
    assert.equal(r.status, 0, r.stderr);
    return JSON.parse(r.stdout);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const ICON_UNCHECKED = "figure unnumbered1 text unchecked";
const entry = (ocr_words: number | null) => ({ version: 1, figures: { unnumbered1: { printed_lines: 0, ocr_words } } });

/**
 * A figure that prints no line in its text layer is checked by OCR of its image. When OCR reads no word of the paper
 * there at fail confidence, or did not run, or there is no image, nothing in a transcription can be checked: one
 * fails, the worklist asks for none, and check/figure_reference.json says so for the figure step.
 */
test("a figure with no printed line and no OCR word to check by gets no transcription, and one fails", { skip: !hasPython }, () => {
  const out = cases();
  const run = (k: string) => out[k] as Run;
  // an icon-sized figure with no caption, no chart file and nothing OCR reads
  assert.deepEqual(run("icon").refs, { unnumbered1: { printed_lines: 0, ocr_words: 0 } });
  assert.deepEqual(run("icon").file, entry(0));
  assert.deepEqual(run("icon").fails, [ICON_UNCHECKED]);
  assert.match(run("icon").report[0]!, /^- Figure unnumbered1: FAIL: it prints no line in its text layer and OCR reads no word of the paper in its image at confidence 80\+, so nothing in its transcription can be checked; a figure like this gets no transcription \(remove `agent\/figures\/unnumbered1\.md`\)$/);
  for (const k of ["icon", "icon_none"]) {
    assert.deepEqual(run(k).unchecked, ["unnumbered1"], k);
    assert.deepEqual([run(k).missing, run(k).worklist], [[], []], k);
    assert.deepEqual(run(k).ref_fails, [], k);
  }
  assert.deepEqual(run("icon_none").fails, []);
  // a word of the paper at fail confidence: a reference, checked as before (a word the paper prints nowhere, or one
  // below fail confidence, does not count)
  assert.deepEqual(run("words").file, entry(1));
  assert.deepEqual([run("words").fails, run("words").unchecked], [[], []]);
  assert.deepEqual([run("words_none").missing, run("words_none").worklist], [["agent/figures/unnumbered1.md"], ["agent/figures/unnumbered1.md"]]);
  assert.deepEqual([run("weak").file, run("weak").fails], [entry(0), [ICON_UNCHECKED]]);
  // OCR not run: null, and the same failure
  assert.deepEqual([run("no_ocr").file, run("no_ocr").fails, run("no_ocr").unchecked], [entry(null), [ICON_UNCHECKED], ["unnumbered1"]]);
  assert.match(run("no_ocr").report[0]!, /and OCR did not run on its image/);
  // no image, or an image that can't be made: that figure fails closed, and the figure beside it is checked as before
  for (const k of ["no_image", "bad_page", "bad_box"]) {
    assert.deepEqual(run(k).file, entry(0), k);
    assert.deepEqual(run(k).refs.fig2, { printed_lines: 2, ocr_words: null }, k);
    assert.deepEqual(run(k).fails, [ICON_UNCHECKED], k);
    assert.match(run(k).report[0]!, /and no image of it was found/, k);
    assert.match(run(k).report[1]!, /^- Figure 2: 2 printed lines: .*0 missing/, k);
  }
  // figures with printed lines get no entry, an id two figures share gets none, and ids are the manifest id when it
  // is a non-empty string, else fig<number>
  assert.deepEqual(run("ids").file, { version: 1, figures: { fig5: { printed_lines: 0, ocr_words: 0 }, fig6: { printed_lines: 0, ocr_words: 0 } } });
  // a file already there is this run's after the run
  assert.deepEqual(run("stale").file, entry(1));
});

test("check/figure_reference.json is written only into a folder of the validator's own, and read only in its shape", { skip: !hasPython }, () => {
  const out = cases();
  const run = (k: string) => out[k] as Run;
  // a symlinked check/ or one others can write: nothing is written through it, the run fails, and the worklist
  // reads nothing there, so it asks as before
  for (const k of ["symlink", "shared"]) {
    assert.deepEqual([run(k).file, run(k).ref_fails], [null, ["figure reference not written"]], k);
    assert.deepEqual([run(k).unchecked, run(k).missing], [[], ["agent/figures/unnumbered1.md"]], k);
  }
  assert.deepEqual(out.symlink_target, []);
  assert.deepEqual(out.shapes, {
    "as written": ["a", "b"],
    "another version": [],
    "false for zero": [],
    "a float": [],
    "a key missing": [],
    "a key more": [],
    "printed lines": [],
  });
});

const PY = process.env.PAPER_EXTRACT_PYTHON;
test("with pymupdf: a page the PDF lacks and a box that is no box read as no image; an icon-sized box renders", { skip: !PY && "PAPER_EXTRACT_PYTHON is not set" }, () => {
  const out = cases(PY);
  assert.equal(out.real, true);
  const run = (k: string) => out[k] as Run;
  for (const k of ["real_page", "real_box"]) {
    assert.deepEqual([run(k).file, run(k).fails], [entry(0), [ICON_UNCHECKED]], k);
    assert.match(run(k).report[0]!, /and no image of it was found/, k);
  }
  assert.deepEqual([run("real_icon").file, run("real_icon").fails], [entry(0), [ICON_UNCHECKED]]);
  assert.match(run("real_icon").report[0]!, /and OCR reads no word of the paper in its image/);
});
