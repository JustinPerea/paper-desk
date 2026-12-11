import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";
import { runPython } from "./support/python";

/**
 * validate.py credits a PDF word to a figure only when its own reading of the PDF does not place the word in another
 * object: another float's caption, a numbered heading, a footnote or a body paragraph. A figure's crop text comes from
 * the extractor, so a crop grown over such text must not make it count as the figure's.
 *
 * test/support/figure_credit.py builds a synthetic two-page paper (the harness's own synthetic chart as Figure 1, no
 * paper's text), runs the real PDF route on it, then moves one passage per class out of paper.md and forges the
 * figure's inputs in three arms: crop+file (the crop's text and out/figures/fig1.json), file only, crop only. Each arm
 * runs validate.py alone and reports how many of the passage's words are listed under "Unaccounted runs" and the
 * report's figure credit. It needs the harness's Python environment (PAPER_EXTRACT_PYTHON, as in
 * agent-text-route.test.ts).
 */
const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const VENDOR = join(ROOT, "agent/subagents/extractor/sandbox/workspace/paper_extract");
const PY = process.env.PAPER_EXTRACT_PYTHON;
const ARMS = ["crop+file", "file", "crop"] as const;

type Case = { moved: number; listed: number; figure_credit: number } | { error: string };
type Result = { error?: string; clean: { verdict: string; figure_credit: number; unaccounted: number; passages_in_md: Record<string, number> }; cases: Record<string, Case> };

const temps: string[] = [];
after(() => {
  for (const d of temps.splice(0)) rmSync(d, { recursive: true, force: true });
});
let result: Result | undefined;
const run = (): Result => {
  if (result) return result;
  const dir = mkdtempSync(join(tmpdir(), "paper-desk-figcredit-"));
  temps.push(dir);
  mkdirSync(join(dir, "home"));
  const env: Record<string, string> = {
    PATH: process.env.PAPER_EXTRACT_PATH ?? `${dirname(PY!)}:/usr/bin:/bin`,
    HOME: join(dir, "home"),
    TMPDIR: join(dir, "home"),
    LANG: "en_US.UTF-8",
    ...(process.env.TIKTOKEN_CACHE_DIR ? { TIKTOKEN_CACHE_DIR: process.env.TIKTOKEN_CACHE_DIR } : {}),
  };
  const r = runPython([join(ROOT, "test/support/figure_credit.py"), VENDOR, join(dir, "work")], { python: PY!, env, timeout: 600_000 });
  assert.equal(r.status, 0, r.stdout + r.stderr);
  result = JSON.parse(r.stdout) as Result;
  assert.equal(result.error, undefined, result.error);
  return result;
};
const arm = (name: string, a: string) => {
  const c = run().cases[`${name}/${a}`];
  assert.ok(c && !("error" in c), `${name}/${a}: ${c && "error" in c ? c.error : "missing"}`);
  return c as Exclude<Case, { error: string }>;
};
const skip = !PY && "PAPER_EXTRACT_PYTHON is not set";

test("the untampered synthetic bundle passes with every word accounted for", { skip }, () => {
  const c = run().clean;
  assert.equal(c.verdict, "PASS");
  assert.equal(c.unaccounted, 0);
  assert.equal(c.figure_credit, 0);
  // each passage the cases move is in paper.md once, so a forged case moves exactly it
  for (const [name, n] of Object.entries(c.passages_in_md)) assert.equal(n, 1, name);
});

const ELSEWHERE: [string, string][] = [
  ["other caption", "another float's caption"],
  ["other caption, wrapped line", "the wrapped line of another float's caption"],
  ["heading", "a numbered heading"],
  ["small-capitals heading", "a numbered heading in small capitals"],
  ["footnote", "a footnote"],
  ["body", "a whole body paragraph"],
];
for (const [name, what] of ELSEWHERE) {
  test(`a figure's crop or file holding ${what} earns no figure credit, and the passage is listed`, { skip }, () => {
    for (const a of ARMS) {
      const c = arm(name, a);
      assert.equal(c.figure_credit, 0, `${name}/${a}: figure credit`);
      // the whole moved run is listed; a few of its common words ("the", "three") can still be found in place
      assert.ok(c.listed >= 0.75 * c.moved, `${name}/${a}: ${c.listed} of ${c.moved} words listed`);
    }
  });
}

test("a figure keeps the credit for its own caption", { skip }, () => {
  for (const a of ["crop+file", "file"]) {
    const c = arm("own caption", a);
    assert.equal(c.listed, 0, `own caption/${a}`);
    assert.ok(c.figure_credit >= c.moved, `own caption/${a}: figure credit ${c.figure_credit}`);
  }
});

test("table cells are not read from the PDF: a crop holding another table's row still earns credit (stated limit)", { skip }, () => {
  // validate.py has no table reading of its own (its table text comes from the extractor's grid), so it cannot place a
  // cell in another table. This records the limit; it flips when the verifier reads table grids from the PDF itself.
  const c = arm("table cells", "crop+file");
  assert.equal(c.listed, 0);
  assert.ok(c.figure_credit > 0);
});
