import assert from "node:assert/strict";
import { dirname, join, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { hasPython, runPython } from "./support/python";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const HARNESS = join(ROOT, "agent/subagents/extractor/sandbox/workspace/paper_extract/harness");

type Out = { readings: Record<string, string[]>; times: Record<string, [number, number]> };
let cached: Out | undefined;
const run = (): Out => {
  if (!cached) {
    const r = runPython([join(ROOT, "test/support/block_breaks_cases.py"), HARNESS], { timeout: 300_000 });
    assert.equal(r.status, 0, r.stderr);
    cached = JSON.parse(r.stdout) as Out;
  }
  return cached;
};

const JOINED = (a: string, b: string, gap = "") => [a, `${a}⏎${gap}${b}`, b];
const APART = (a: string, b: string) => [a, b];

/**
 * The number rule reads digits split by one line end both ways (4, 368 and 4368), because a viewer joins the lines of
 * a paragraph with a space. prose_rules.block_breaks adds a blank line where a viewer starts a new block, so no
 * reading crosses it. Each kind has near misses that a viewer shows as one paragraph, or that the scan cannot be sure
 * of; those keep the joined reading, which is the stricter one. Lines of one quoted paragraph join: before this, the
 * > markers kept them apart.
 */
test("Markdown line ends that start a new block are never read across; those inside one paragraph still are", { skip: !hasPython }, () => {
  assert.deepEqual(run().readings, {
    "bare lines are one paragraph": ["100", "100⏎200⏎300", "200", "300"],
    "* list items": ["100", "200", "300"],
    "a * item indented four spaces continues the paragraph": JOINED("4", "368", "      "),
    "an escaped * continues the paragraph": JOINED("4", "368", "  "),
    "*368 with no space is no list item": JOINED("4", "368", " "),
    "an ATX heading": APART("3", "128"),
    "##Table with no space is no heading": JOINED("3", "128"),
    "an escaped # is no heading": JOINED("3", "128"),
    "a line end written as an entity stays in the heading": JOINED("3", "128"),
    "a fenced code block": APART("100", "200"),
    "a tilde fence": APART("100", "200"),
    "a backtick fence with a backtick after it is inline code": JOINED("100", "200"),
    "a fence that closed before": JOINED("4", "368"),
    "a fence inside an HTML comment": JOINED("4", "368"),
    "a fence inside a block quote ends with the quote": JOINED("4", "368"),
    "an indented fence (maybe in a list item) counts as unsure": JOINED("100", "200"),
    "a fence that never closes runs to the end": APART("100", "200"),
    "a fence with CRLF line ends": APART("100", "200"),
    "a table": APART("100", "200"),
    "a table with no outer pipes": APART("100", "200"),
    "a header with fewer cells than the delimiter is no table": JOINED("100", "200"),
    "a table right after a paragraph line counts as unsure": JOINED("100", "200"),
    "an ordered item ends a table": ["1", ...JOINED("4", "368")],
    "a line with no pipe ends a table": JOINED("4", "368"),
    "an escaped pipe in the header counts as unsure": JOINED("100", "200"),
    "a code span in the header counts as unsure": JOINED("100", "200"),
    "lines of one quoted paragraph": JOINED("4", "368", "  "),
    "a blank quote line": APART("4", "368"),
    "a block quote after a paragraph": APART("4", "368"),
    "a deeper block quote": APART("4", "368"),
    "a lazy line continues the quote": JOINED("4", "368"),
    "* items inside a quote": APART("4", "368"),
    "raw HTML until a blank line": JOINED("4", "368", "  "),
    "a blank line after raw HTML": APART("4", "368"),
    "an HTML comment lasts until a blank line after its end": JOINED("4", "368", "  "),
  });
});

/**
 * Agent files are the agent's to write, so the scan must stay linear on hostile input: one call on 200k characters
 * costs at most 2 x 8 x one call on 25k (assertScales' rule, timed the same way in Python), plus 2 ms. A quadratic
 * step, such as slicing the rest of the line for each > marker, is 64 times.
 */
test("block_breaks takes time linear in its input on hostile Markdown", { skip: !hasPython }, () => {
  const times = run().times;
  assert.equal(Object.keys(times).length, 7);
  for (const [name, [small, big]] of Object.entries(times)) {
    assert.ok(big <= 2 * 8 * small + 2, `${name}: ${big.toFixed(2)} ms on 200k characters, ${small.toFixed(2)} ms on 25k`);
  }
});
