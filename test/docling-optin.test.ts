import assert from "node:assert/strict";
import { dirname, join, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { hasPython, runPython } from "./support/python";

/**
 * The PDF route asks Docling for equation LaTeX only when PAPER_EXTRACT_DOCLING is on. The sandbox has no Docling and
 * Paper Desk never sets the variable, so a local run whose PATH happens to reach a docling gives the same equations
 * as production. test/support/docling-optin.py runs assemble_pdf.docling_formulas with a docling "found" on PATH
 * that is never started.
 */
const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const HARNESS = join(ROOT, "agent/subagents/extractor/sandbox/workspace/paper_extract/harness");

type Case = { used: boolean; engine: string; calls: string[][] };

function run(): Record<string, Case> {
  const r = runPython([join(ROOT, "test/support/docling-optin.py"), HARNESS]);
  assert.equal(r.status, 0, r.stderr);
  return JSON.parse(r.stdout) as Record<string, Case>;
}

const skip = !hasPython && "no python3 on this machine";

test("a docling on PATH is not looked up or started without PAPER_EXTRACT_DOCLING, nor its cached output read", { skip }, () => {
  const out = run();
  for (const k of ["unset_on_path", "unset_cached", "off_on_path"]) {
    assert.deepEqual(out[k], { used: false, engine: "Docling not enabled", calls: [] }, k);
  }
});

test("with PAPER_EXTRACT_DOCLING=1 the harness looks for docling, and uses its cached formulas", { skip }, () => {
  const out = run();
  assert.equal(out.on_missing?.used, false);
  assert.deepEqual(out.on_missing?.calls, [["which", "docling"]]);
  assert.equal(out.on_cached?.used, true);
});
