import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { hasPython, runPython } from "./support/python";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const HARNESS = join(ROOT, "agent/subagents/extractor/sandbox/workspace/paper_extract/harness");
const PY = process.env.PAPER_EXTRACT_PYTHON;

type Verdict = { ok: boolean; reasons: string[]; passes: string[]; asked: string[]; "greek asked": number; unchecked: number };

function cases(part: string, python?: string): Record<string, any> {
  const dir = mkdtempSync(join(tmpdir(), "paper-desk-image-text-"));
  try {
    const r = runPython([join(ROOT, "test/support/image_text_cases.py"), HARNESS, join(dir, "d"), part], python ? { python } : {});
    assert.equal(r.status, 0, r.stderr);
    return JSON.parse(r.stdout);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const ALL = ["as_is", "turned", "grey160", "grey96", "grey128", "upscaled"];

/**
 * What a raster figure's transcription says it read off the image ("- Read:" lines) is checked against what OCR reads
 * there, over up to six passes, run only while something is unread. Nothing in the transcription vouches for itself.
 */
test("image text: words, listed short words, numbers and Greek letters must be read; other short words are capped", { skip: !hasPython && "no python3" }, () => {
  const out = cases("rules");
  const v = (k: string) => out[k] as Verdict;
  const verdict = (k: string) => [v(k).ok, v(k).reasons];
  assert.deepEqual(out["the passes, in order"], ALL);
  // a pass runs only while a word, a listed short word or a number is unread
  assert.deepEqual([v("all read in the first pass").ok, v("all read in the first pass").asked], [true, ["as_is"]]);
  assert.deepEqual([v("a word read only once turned").ok, v("a word read only once turned").asked], [true, ["as_is", "turned"]]);
  assert.deepEqual([v("a word read only upscaled").ok, v("a word read only upscaled").asked], [true, ALL]);
  assert.deepEqual([...verdict("a word no pass reads"), v("a word no pass reads").asked], [false, ["word"], ALL]);
  // a word is read as a word: two OCR fragments don't make it
  assert.deepEqual(verdict("a word read in two parts"), [false, ["word"]]);
  assert.deepEqual(verdict("a listed short word unread"), [false, ["short word"]]);
  assert.deepEqual(verdict("a listed short word read"), [true, []]);
  // a number is read as the same digit string, separators included
  assert.deepEqual(verdict("7.5 read as 75"), [false, ["number"]]);
  assert.deepEqual(verdict("75 read as 7.5"), [false, ["number"]]);
  assert.deepEqual(verdict("7.5 read"), [true, []]);
  assert.deepEqual(verdict("1,000 read as 1.000"), [false, ["number"]]);
  // a superscript is a number of its own: 10² holds 10 and 2, never 102
  assert.deepEqual(verdict("10 squared, read as 10 with a superscript 2"), [true, []]);
  assert.deepEqual(verdict("102, read as 10 with a superscript 2"), [false, ["number"]]);
  // accents fold, since the model's alphabet has none; a spelled form is read by its symbol, or else capped
  assert.deepEqual(verdict("Cramer, printed with an accent"), [true, []]);
  assert.deepEqual([...verdict("above, with its symbol read"), v("above, with its symbol read").unchecked], [true, [], 0]);
  assert.deepEqual([...verdict("above, unread"), v("above, unread").unchecked], [true, [], 1]);
  // a Greek letter's name: read as a word, or the Greek data reads one of its letters that has no Latin twin
  assert.deepEqual(verdict("sigma, read by the Greek data"), [true, []]);
  assert.deepEqual(verdict("Sigma, read as a capital"), [true, []]);
  assert.deepEqual(verdict("sigma, read as a final sigma"), [true, []]);
  assert.deepEqual(verdict("sigma, Greek data not installed"), [false, ["Greek letter"]]);
  assert.deepEqual(verdict("tau, where the Greek data reads sigma"), [false, ["Greek letter"]]);
  assert.deepEqual(verdict("alpha, where the Greek data reads alpha"), [false, ["Greek letter"]]);
  assert.deepEqual(verdict("eta, where the Greek data reads a capital eta (a Latin H)"), [false, ["Greek letter"]]);
  assert.deepEqual([...verdict("Beta, printed as a word"), v("Beta, printed as a word")["greek asked"]], [true, [], 0]);
  assert.equal(v("no Greek name, so no Greek read")["greek asked"], 0);
  assert.deepEqual(out["Greek names no letter vouches for"], ["alpha", "chi", "gamma", "iota", "kappa", "nu", "omicron", "rho", "upsilon"]);
  // other short words and unread spelled forms: at most 12
  assert.deepEqual([...verdict("12 short words unread"), v("12 short words unread").unchecked], [true, [], 12]);
  assert.deepEqual([...verdict("13 short words unread"), v("13 short words unread").unchecked], [false, ["short words"], 13]);
  assert.deepEqual(verdict("12 short words and a spelled form unread"), [false, ["short words"]]);
  assert.deepEqual(out["the listed short words"], ["all", "any", "don", "few", "hi", "isn", "lo", "low", "max", "min", "nil", "no", "non", "nor", "not", "off", "on", "one", "or", "out", "six", "ten", "two", "up", "won"]);
  // every "- Read:" line at a line start counts, with or without the block markers; nothing else does
  assert.deepEqual(out["Read lines"], ["Cost per page", "unmarked line"]);
});

test("image text in a figure file: a refused transcription fails the figure with its own reason code and counts only; once removed, nothing fails", { skip: !hasPython && "no python3" }, () => {
  const out = cases("figure");
  assert.deepEqual(out["image text read"].fails, []);
  assert.match(out["image text read"].report[0], /; image text: 1 word and 1 number, OCR read in 1 of 6 passes$/);
  for (const [k, what] of [["image text with an invented word", "word"], ["image text with an invented number", "number"]] as const) {
    assert.deepEqual(out[k].fails, ["figure 1 image text unread"], k);
    assert.match(out[k].report[0], new RegExp(`; FAIL: OCR does not read every ${what} of the image text, so the transcription is refused$`), k);
  }
  // the report names no word of the transcription: the model's words stay out of what is published
  assert.doesNotMatch(out["image text with an invented word"].report[0], /Validation|validation/);
  assert.doesNotMatch(out["image text with an invented number"].report[0], /0\.95/);
  // the refused figure's file removed: the recall check doesn't fail the paper over it
  assert.deepEqual(out["the refused figure's file removed"], { fails: [], report: ["- Figure 1: skipped (no agent transcription)"] });
  // image text where the figure has a text layer: nothing reads the image for it, so it is refused
  assert.deepEqual(out["Read lines in a figure with printed lines"].fails, ["figure 1 image text unread"]);
  assert.match(out["Read lines in a figure with printed lines"].report[0], /FAIL: 1 line says it was read off the image/);
});

test("image text passes: each its own cache entry, the first one the recall check's read, no image read twice", { skip: !PY && "PAPER_EXTRACT_PYTHON is not set" }, () => {
  const out = cases("passes", PY);
  // the recall check's Tesseract call is the first pass: no second call
  assert.deepEqual(out["as_is after the recall check"], { words: { cost: 96.3 }, ok: true, calls: 0, entries: 2 });
  // with no Greek data a Greek letter is never read: a warning, and the figure is refused
  assert.deepEqual(out["identity without the Greek data"], null);
  assert.deepEqual([out["Greek data not installed"].ok, out["Greek data not installed"].reasons], [false, ["Greek letter"]]);
  assert.deepEqual(out["Greek data not installed"].calls, ["turned.png eng", "grey160.png eng"]);
  assert.match(out["Greek data not installed"].warnings[0], /ell\.traineddata\) is not installed/);
  // the Greek data is part of the OCR identity: installing it misses every old entry, and it is read once, on the image
  assert.equal(out["identity with the Greek data"], true);
  assert.deepEqual([out["a cold cache"].ok, out["a cold cache"].passes], [true, ["as_is", "turned", "grey160"]]);
  assert.deepEqual(out["a cold cache"].calls, ["fig.png eng", "turned.png eng", "grey160.png eng", "fig.png ell"]);
  assert.deepEqual(out["a warm cache"], { ok: true, passes: ["as_is", "turned", "grey160"], calls: 0 });
  assert.deepEqual(out["what stops the chain"], { ok: true, passes: ["as_is", "turned"], calls: 0 });
  assert.equal(out["pass images removed"], true);
});

test("image text with the installed Tesseract: a changed number or word is refused, and a Latin a written alpha is refused", { skip: !PY && "PAPER_EXTRACT_PYTHON is not set" }, () => {
  const out = cases("real", PY);
  assert.deepEqual(out["Cost 7.5 written as printed"], { ok: true, reasons: [] });
  assert.deepEqual(out["Cost 7.5 written Cost 75"], { ok: false, reasons: ["number"] });
  assert.deepEqual(out["Cost 7.5 written Price 7.5"], { ok: false, reasons: ["word"] });
  // alpha has a Latin twin, so no reading vouches for it, with or without the Greek data installed
  assert.deepEqual(out["a Latin a written alpha"], { ok: false, reasons: ["Greek letter"] });
  assert.deepEqual(out["a Latin a written a"], { ok: true, reasons: [] });
});
