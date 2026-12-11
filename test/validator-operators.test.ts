import assert from "node:assert/strict";
import { dirname, join, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { hasPython, runPython } from "./support/python";

/**
 * The bundle writes a sum as ∑ and a product as ∏ (the letters Σ and Π stay for themselves). TeX's cmex font prints
 * a sign at text size as "P" or "Q" with the upper limit glued on, and at display size as "X" or "Y" between its
 * limits, the upper one first; a PDF set in an OpenType math font prints ∑ and ∏ themselves. The validator's text
 * accounting reads each sign all three ways (validate.signs_as_printed) and keeps the reading the PDF's words bear
 * out, so one line may hold several kinds; a sign left as it is maps to the text-size code (validate.strip_md). The
 * letters print as themselves and stay. The TeX route's meaning check folds ∑ into Σ and ∏ into Π (meaning.CANON), so
 * an agent's equation block may use the letter or the operator.
 * test/support/validator-operators.py runs both on the vendored harness.
 */
const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const HARNESS = join(ROOT, "agent/subagents/extractor/sandbox/workspace/paper_extract/harness");

type Pairs = [string[], string[]][];
type Bound = [changed: number, ratio: number, left: number | null];
type Out = {
  text: Pairs;
  printed: Pairs;
  display: Pairs;
  meaning: string[];
  bound: { many: Bound; unbalanced: Bound; budget: Bound };
  cap: [signs: number, length: number];
};

let cached: Out | undefined;
function run(): Out {
  if (cached) return cached;
  const r = runPython([join(ROOT, "test/support/validator-operators.py"), HARNESS]);
  assert.equal(r.status, 0, r.stderr);
  cached = JSON.parse(r.stdout) as Out;
  return cached;
}

const skip = !hasPython && "no python3 on this machine";

test("text accounting reads a sum or product in paper.md as the cmex code the PDF prints", { skip }, () => {
  const { text } = run();
  // 2611.33896v1 p5 prints π_{b,j} = ∏_{i=1}^{j} α_{b,i} as "πb,j = Qj i=1 αb,i": two spellings of it, a letter Π
  // in prose (2611.34234 p40 prints "rents Π" and τ_Π, which read as "rents q" before), sums, a letter Σ
  for (const [md, pdf] of text) assert.deepEqual(md, pdf);
  assert.equal(text.length, 6);
});

test("a sign the PDF prints as itself stays a sign, one sign at a time", { skip }, () => {
  // an OpenType math font prints ∑ or ∏, not cmex's P or Q, so mapping it would add a word; the last case is one page
  // that prints a cmex sum and a real ∑, and each of its two signs is read as printed
  const { printed } = run();
  for (const [md, pdf] of printed) assert.deepEqual(md, pdf);
  assert.equal(printed.length, 3);
});

test("a sign printed at display size reads as X or Y between its limits, one sign at a time", { skip }, () => {
  // 2305.18290 p17 prints a display product ("K Y k=1") over a fraction whose text-size sum prints "PK j=k"; the
  // others are display sums in CMEX (2611.34722) and Latin Modern (2611.27106v1), one with a lower limit only
  const { display } = run();
  for (const [md, pdf] of display) assert.deepEqual(md, pdf);
  assert.equal(display.length, 3);
});

test("the sign search is bounded: a hostile line, or many lines, keep the text-size reading", { skip }, () => {
  // The search scores the whole line once for each reading it tries, so 2,000 signs on one line took 6.4 s and 6,000
  // took 59 s, and 5,000 unbalanced "∑_{" took 11 s. Each ratio is the time over one norm(strip_md()) pass on the same
  // text, the fastest of three runs of each, so the bound holds whatever the machine's load.
  const { bound, cap } = run();
  const [manyChanged, manyRatio] = bound.many;
  assert.equal(manyChanged, 0, "10,000 signs on one line keep the text-size reading");
  assert.ok(manyRatio < 5, `10,000 signs: ${manyRatio.toFixed(2)} scoring passes`);
  const [openChanged, openRatio] = bound.unbalanced;
  assert.equal(openChanged, 0);
  assert.ok(openRatio < 5, `5,000 unbalanced groups: ${openRatio.toFixed(2)} scoring passes`);
  // 400 lines of 50 signs (the cap) under a budget of 300,000 characters: each line's search scores 150 times its
  // length, so the budget pays for two lines and the other 398 are read at text size. With no budget the same lines
  // took about 150 scoring passes.
  const [signs, length] = cap;
  const [changed, ratio, left] = bound.budget;
  assert.equal(signs, 50);
  assert.ok(changed <= Math.floor(300_000 / (3 * signs * length)), `${changed} lines searched`);
  assert.ok(left !== null && left >= 0 && left < 300_000, `budget left: ${left}`);
  assert.ok(ratio < 20, `400 lines at the cap: ${ratio.toFixed(2)} scoring passes`);
});

test("the TeX route's meaning check takes a product written as Π or ∏, and a sum as Σ or ∑", { skip }, () => {
  assert.deepEqual(run().meaning, [
    "OK", // \prod vs Π
    "OK", // \prod vs ∏
    "OK", // \sum vs Σ
    "OK", // \sum vs ∑
    "FAIL", // \prod vs ∑: a sum is not a product
  ]);
});
