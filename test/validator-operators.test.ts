import assert from "node:assert/strict";
import { dirname, join, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { hasPython, runPython } from "./support/python";

/**
 * The bundle writes a sum as ∑ and a product as ∏ (the letters Σ and Π stay for themselves). The validator compares
 * either form: its text accounting maps both to the code TeX's cmex font prints in the text layer ("P" for the sum,
 * "Q" for the product, validate.strip_md), and the TeX route's meaning check folds ∑ into Σ and ∏ into Π
 * (meaning.CANON), so an agent's equation block may use the letter or the operator.
 * test/support/validator-operators.py runs both on the vendored harness.
 */
const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const HARNESS = join(ROOT, "agent/subagents/extractor/sandbox/workspace/paper_extract/harness");

type Out = { text: [string[], string[]][]; meaning: string[] };

function run(): Out {
  const r = runPython([join(ROOT, "test/support/validator-operators.py"), HARNESS]);
  assert.equal(r.status, 0, r.stderr);
  return JSON.parse(r.stdout) as Out;
}

const skip = !hasPython && "no python3 on this machine";

test("text accounting reads a sum or product in paper.md as the cmex code the PDF prints", { skip }, () => {
  const { text } = run();
  // 2611.33896v1 p5 prints π_{b,j} = ∏_{i=1}^{j} α_{b,i} as "πb,j = Qj i=1 αb,i": three spellings of it, then sums
  for (const [md, pdf] of text) assert.deepEqual(md, pdf);
  assert.equal(text.length, 6);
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
