import assert from "node:assert/strict";
import { dirname, join, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { hasPython, runPython } from "./support/python";

/**
 * The bundle writes a sum as ∑ and a product as ∏ (the letters Σ and Π stay for themselves). The validator's text
 * accounting maps each sign to the code TeX's cmex font prints in the text layer (validate.strip_md): "P" for ∑ and
 * "Q" for ∏. The letters print as themselves and stay. A PDF set in an OpenType math font prints ∑ and ∏ themselves,
 * and such a sign stays too: validate.signs_as_printed reads each sign both ways and keeps the reading the PDF's
 * words bear out, so one page may hold both kinds. The TeX route's meaning check folds ∑ into Σ and ∏ into Π (meaning.CANON), so an agent's equation block
 * may use the letter or the operator.
 * test/support/validator-operators.py runs both on the vendored harness.
 */
const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const HARNESS = join(ROOT, "agent/subagents/extractor/sandbox/workspace/paper_extract/harness");

type Out = { text: [string[], string[]][]; printed: [string[], string[]][]; meaning: string[] };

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

test("the TeX route's meaning check takes a product written as Π or ∏, and a sum as Σ or ∑", { skip }, () => {
  assert.deepEqual(run().meaning, [
    "OK", // \prod vs Π
    "OK", // \prod vs ∏
    "OK", // \sum vs Σ
    "OK", // \sum vs ∑
    "FAIL", // \prod vs ∑: a sum is not a product
  ]);
});
