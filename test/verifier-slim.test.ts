import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";
import { runPython } from "./support/python";

/**
 * The slim view's pointer lines. The writers build each one with views.py's functions (views.pointer and the
 * descriptions and file names beside it), and validate.py accepts a pointer line only when it is the line those
 * functions give for its part (views.slim_part). The description and its counts come from the part file. The file
 * names are the part's own files, and the bundle must hold them. A TeX-route table's columns are its CSV's first line.
 * The line holds no control or format character and no HTML comment. A line that opens like a pointer and is not one
 * fails the run, and the report counts such lines without quoting them.
 *
 * test/support/verifier_slim.py writes a bundle with every kind of part, changes one line or file at a time and asks
 * views.slim_part. It also grades a one-page synthetic paper with the real validate.py. It needs the harness's Python
 * environment (pymupdf, tiktoken with o200k_base cached): PAPER_EXTRACT_PYTHON names its interpreter,
 * TIKTOKEN_CACHE_DIR the cache, and PAPER_EXTRACT_PATH the PATH it runs with (the default is the interpreter's
 * folder, /usr/bin and /bin).
 */
const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const HARNESS = join(ROOT, "agent/subagents/extractor/sandbox/workspace/paper_extract/harness");
const PY = process.env.PAPER_EXTRACT_PYTHON;
const temps: string[] = [];
after(() => {
  for (const d of temps) rmSync(d, { recursive: true, force: true });
});
type Graded = { rc: number; verdict: string | null; failures: string[]; pointer_line: string | null; stderr: string };
type Result = { lines: Record<string, boolean | string[]>; graded: Record<string, Graded> };
let result: Result | undefined;
function run(): Result {
  if (!result) {
    const dir = mkdtempSync(join(tmpdir(), "paper-desk-verifier-slim-"));
    temps.push(dir);
    mkdirSync(join(dir, "home"));
    const env: Record<string, string> = {
      PATH: process.env.PAPER_EXTRACT_PATH ?? `${dirname(PY!)}:/usr/bin:/bin`,
      HOME: join(dir, "home"),
      TMPDIR: join(dir, "home"),
      LANG: "en_US.UTF-8",
      ...(process.env.TIKTOKEN_CACHE_DIR ? { TIKTOKEN_CACHE_DIR: process.env.TIKTOKEN_CACHE_DIR } : {}),
    };
    const r = runPython([join(ROOT, "test/support/verifier_slim.py"), HARNESS, join(dir, "cases")], { python: PY!, env, timeout: 600_000 });
    assert.equal(r.status, 0, r.stderr);
    result = JSON.parse(r.stdout.trim().split("\n").at(-1)!) as Result;
  }
  return result;
}
const GATE = { skip: !PY && "PAPER_EXTRACT_PYTHON is not set" };

test("every pointer line the writers write is accepted, for each kind of part", GATE, () => {
  const { lines } = run();
  assert.equal(lines["base: every pointer line the writers wrote"], true);
  assert.deepEqual(lines["base: pointer kinds"], ["fig1", "fig2", "fig3", "fig4", "fig4_pgfplots", "prompt1", "references", "table01", "table02", "table03"]);
  // rows are the table's rows of cells: the header and the rule are not counted
  assert.deepEqual(lines["base: table01 description"], ["> **Slim view:** table (2 rows)"]);
  assert.deepEqual(lines["base: pgfplots data named"], [" · data: `figures/fig3.json`", ""]);
});

test("a pointer line is accepted only as the writers write it for its part, from the bundle's own files", GATE, () => {
  const { lines } = run();
  const refused = [
    "text appended after the part's path",
    "text appended after a table's columns",
    "text before the arrow",
    "a wrong row count",
    "a wrong token count",
    "a wrong entry count",
    "a wrong word count",
    "another table's CSV",
    "a part file that does not exist",
    "the table's CSV missing",
    "references.json missing",
    "a data file of the transcription missing",
    "the pgfplots data file missing",
    "another row as the columns",
    "a data file the transcription does not name",
    "another figure's data file",
    "a data file beside a transcription whose agent wrote it",
    "a transcription that is not the agent's file",
    "figure text where the agent wrote a transcription",
    "a format character in the line",
    "a format character in the CSV's first line",
    "an HTML comment in the CSV's first line",
  ];
  for (const name of refused) assert.equal(lines[name], false, name);
  const cases = Object.keys(lines).filter((k) => !k.startsWith("base:"));
  assert.deepEqual(cases.sort(), [...refused].sort());
});

test("validate.py fails a bundle with a pointer line the writers do not write, and counts it without quoting it", GATE, () => {
  const { graded } = run();
  const base = graded["base"];
  assert.ok(base, "base");
  assert.equal(base.stderr, "");
  assert.equal(base.verdict, "PASS", JSON.stringify(base));
  assert.equal(base.pointer_line, "- pointer lines in paper.slim.md that are not the line the writer writes for their part: 0");
  const g = graded["text appended to a pointer line"];
  assert.ok(g, "text appended to a pointer line");
  assert.equal(g.stderr, "");
  assert.equal(g.verdict, "FAIL", JSON.stringify(g));
  assert.deepEqual(g.failures, ["slim view pointers", "slim view expansion"]);
  assert.equal(g.pointer_line, "- pointer lines in paper.slim.md that are not the line the writer writes for their part: 1: FAIL");
});
