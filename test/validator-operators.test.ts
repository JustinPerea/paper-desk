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
type Out = { text: Pairs; printed: Pairs; display: Pairs; meaning: string[] };

function run(): Out {
  const r = runPython([join(ROOT, "test/support/validator-operators.py"), HARNESS]);
  assert.equal(r.status, 0, r.stderr);
  return JSON.parse(r.stdout) as Out;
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

test("the TeX route's meaning check takes a product written as Π or ∏, and a sum as Σ or ∑", { skip }, () => {
  assert.deepEqual(run().meaning, [
    "OK", // \prod vs Π
    "OK", // \prod vs ∏
    "OK", // \sum vs Σ
    "OK", // \sum vs ∑
    "FAIL", // \prod vs ∑: a sum is not a product
  ]);
});
