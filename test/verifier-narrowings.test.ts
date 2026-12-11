import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";
import { runPython } from "./support/python";

/**
 * What the verifier (validate.py) takes as a bundle's output when it accounts for the PDF's words and numbers.
 *
 * - The reference list's own words are the lines of parts/references.md where paper.md holds all of them as one
 *   block. With no such block the list has no words of its own.
 * - A figure's words are its part of paper.md, not its JSON file.
 * - A number the PDF prints that paper.md does not give counts as given only when a data file that paper.md names
 *   holds it, and that file is the CSV or JSON of a table or figure on a page that prints the number. The same holds
 *   for a number's minus sign.
 *
 * test/support/verifier_narrowings.py builds a synthetic three-page paper, writes a passing bundle for it, then grades
 * one change at a time with the real validate.py. It needs the harness's Python environment (pymupdf, tiktoken with
 * o200k_base cached): PAPER_EXTRACT_PYTHON names its interpreter, TIKTOKEN_CACHE_DIR the cache, and
 * PAPER_EXTRACT_PATH the PATH it runs with (the default is the interpreter's folder, /usr/bin and /bin).
 */
const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const HARNESS = join(ROOT, "agent/subagents/extractor/sandbox/workspace/paper_extract/harness");
const PY = process.env.PAPER_EXTRACT_PYTHON;
const temps: string[] = [];
after(() => {
  for (const d of temps) rmSync(d, { recursive: true, force: true });
});
type Graded = { rc: number; verdict: string | null; failures: string[]; stderr: string };
let graded: Record<string, Graded> | undefined;
function grade(): Record<string, Graded> {
  if (!graded) {
    const dir = mkdtempSync(join(tmpdir(), "paper-desk-verifier-narrowings-"));
    temps.push(dir);
    mkdirSync(join(dir, "home"));
    const env: Record<string, string> = {
      PATH: process.env.PAPER_EXTRACT_PATH ?? `${dirname(PY!)}:/usr/bin:/bin`,
      HOME: join(dir, "home"),
      TMPDIR: join(dir, "home"),
      LANG: "en_US.UTF-8",
      ...(process.env.TIKTOKEN_CACHE_DIR ? { TIKTOKEN_CACHE_DIR: process.env.TIKTOKEN_CACHE_DIR } : {}),
    };
    const r = runPython([join(ROOT, "test/support/verifier_narrowings.py"), HARNESS, join(dir, "cases")], { python: PY!, env, timeout: 600_000 });
    assert.equal(r.status, 0, r.stderr);
    graded = JSON.parse(r.stdout.trim().split("\n").at(-1)!) as Record<string, Graded>;
  }
  return graded;
}
const at = (name: string): Graded => {
  const g = grade()[name];
  assert.ok(g, `no case "${name}"`);
  assert.equal(g.stderr, "", name);
  return g;
};
const fails = (name: string, failures: string[]) => {
  const g = at(name);
  assert.equal(g.verdict, "FAIL", `${name}: ${JSON.stringify(g)}`);
  assert.deepEqual(g.failures, failures, name);
};
const GATE = { skip: !PY && "PAPER_EXTRACT_PYTHON is not set" };

test("the base bundle passes: its reference list, Table 1 with its named CSV, and Figure 1's labels in its section", GATE, () => {
  const g = at("base");
  assert.equal(g.verdict, "PASS", JSON.stringify(g));
});

test("the reference list's own words are the lines paper.md holds as one block with parts/references.md, and none without one", GATE, () => {
  fails("no parts/references.md, and one entry's words after the list in another order", ["unaccounted text"]);
  fails("a parts/references.md that paper.md holds only its first line of, and one entry's words after the list", ["unaccounted text"]);
});

test("a figure's words are its part of paper.md, not its JSON file", GATE, () => {
  fails("a figure label given only in the figure's JSON file", ["unaccounted text"]);
});

test("a number paper.md does not give counts only in a data file paper.md names, of a table or figure on a page that prints it", GATE, () => {
  const named = at("a decimal from Table 1 given in full by the table's named CSV");
  assert.equal(named.verdict, "PASS", JSON.stringify(named));
  fails("a decimal from Table 1 given in full by the table's CSV, which paper.md does not name", ["missing numbers"]);
  fails("a decimal from page 1 given in full only by a CSV that paper.md does not name", ["missing numbers"]);
  fails("a decimal from page 1 given in full only by the named CSV of the table on page 2", ["missing numbers"]);
  fails("a signed number from page 1 given with its sign only by a CSV that paper.md does not name", ["missing signed numbers"]);
  fails("a signed number from page 1 given with its sign only by the named CSV of the table on page 2", ["missing signed numbers"]);
});
