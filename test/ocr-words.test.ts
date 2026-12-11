import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { hasPython, runPython } from "./support/python";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const HARNESS = join(ROOT, "agent/subagents/extractor/sandbox/workspace/paper_extract/harness");

/**
 * A vector figure's OCR check fails on a word OCR reads in the render, at high confidence, that the paper prints
 * somewhere but neither the figure's text layer nor its transcription holds: text drawn as outlines. OCR can split one
 * printed word in two, so a word counts as in the text layer when it is a whole part of a printed word (a run of 4+
 * letters, split at a camelCase boundary as well as at non-letters), and only then. Each camelCase case fails when its
 * boundary is not split; the hyphen and digit cases pass without any boundary rule, through the lowercased text.
 */
test("an OCR word is in a figure's text layer when it is a whole part of a printed word, not any substring", { skip: !hasPython }, () => {
  const r = runPython([join(ROOT, "test/support/ocr_words_cases.py"), HARNESS]);
  assert.equal(r.status, 0, r.stderr);
  const out = JSON.parse(r.stdout) as Record<string, Record<string, number>>;
  assert.deepEqual(out, {
    "a camelCase word read as two words": {},
    "the same split with capitals": {},
    "the parts of a hyphenated word": {},
    "a part after a digit": {},
    "a substring that is not a part": { tract: 96 },
    "the start of a longer lowercase word": { extract: 96 },
    "a word the figure doesn't print at all": { extract: 96 },
    "a word the paper prints nowhere": {},
    "the whole word, as before": {},
  });
});

/**
 * agent/ocr_misreads.json excuses nothing: a word OCR reads at high confidence that the transcription lacks fails
 * whatever the file lists, since the agent that wrote the transcription would be vouching for it. The report gives a
 * count of the entries, never the words. A file of another shape reads as nothing and fails, as a measure disputes
 * file does.
 */
test("agent/ocr_misreads.json excuses nothing, the report counts it, and a file of another shape fails", { skip: !hasPython }, () => {
  const dir = mkdtempSync(join(tmpdir(), "paper-desk-ocr-verdict-"));
  try {
    const r = runPython([join(ROOT, "test/support/ocr_verdict_cases.py"), HARNESS, dir]);
    assert.equal(r.status, 0, r.stderr);
    const out = JSON.parse(r.stdout);
    assert.deepEqual(out.verdict, [["accuracy"], ["noise"]]);
    assert.deepEqual(out.listed, { fig1: ["<!-- hidden -->", "acc\nuracy", "accuracy", "noise"] });
    assert.deepEqual(out.listed_counts, [["### Agent excuse files (counts only)", "",
      "- `agent/ocr_misreads.json`: 4 entries, 4 under a figure of this paper"], []]);
    assert.equal(out.note, "; 4 words listed in agent/ocr_misreads.json (excuses nothing)");
    for (const name of ["missing", "empty"]) assert.deepEqual(out[name], { read: {}, fails: [] }, name);
    for (const name of ["list", "not_a_list", "not_json", "duplicate_key"])
      assert.deepEqual(out[name], { read: {}, fails: ["ocr_misreads.json shape"] }, name);
    for (const name of ["number", "nested"]) assert.deepEqual(out[name], { read: { fig1: [] }, fails: ["ocr_misreads.json shape"] }, name);
    // and in check_figure_text, at both places it asks for a figure's missing words: a listed word still fails
    // (accuracy, high confidence) and still warns (noise, low), for a raster figure and for a vector figure's render
    assert.deepEqual(out["call sites"], {
      raster: { fails: ["figure 1 OCR words"], warned: true },
      vector: { fails: ["figure 1 OCR words"], warned: true },
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
