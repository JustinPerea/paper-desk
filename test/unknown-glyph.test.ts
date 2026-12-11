import assert from "node:assert/strict";
import { dirname, join, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { hasPython, runPython } from "./support/python";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const HARNESS = join(ROOT, "agent/subagents/extractor/sandbox/workspace/paper_extract/harness");

/**
 * A glyph the PDF maps to no character prints as ⍰ in paper.md and in the text validate.py reads. The text accounting
 * treats it as a word boundary on both sides. It used to take out the word pieces joined to ⍰ instead, and that lost a
 * letter on one side only: paper.md writes a barred r as 𝑟̅ (a combining overline, which NFKD drops), so "𝑟̅⍰" was one
 * piece, while the text layer sets the bar as a spacing overline ‾, which NFKD turns into a space, so r stayed a word
 * there (2611.34798 p17: two words counted as reordered). With the old rule, the first case gives [the, mean, of]
 * against [the, mean, r, of].
 */
test("⍰ is a word boundary on both sides of the text accounting, so a letter printed against it counts on both", { skip: !hasPython }, () => {
  const r = runPython([join(ROOT, "test/support/unknown_glyph_cases.py"), HARNESS]);
  assert.equal(r.status, 0, r.stderr);
  const out = JSON.parse(r.stdout) as Record<string, [string[], string[]] | boolean>;
  const words: Record<string, string[]> = {
    "a barred letter against ⍰": ["the", "mean", "r", "of"],
    "the same with the glyph read as $ in the text layer": ["the", "mean", "r", "of"],
    "a plain letter against ⍰": ["width", "w", "and"],
    "⍰ inside a word, as an unmapped ligature": ["the", "fi", "ld", "here"],
    "⍰ alone between words": ["a", "b"],
  };
  for (const [name, want] of Object.entries(words)) assert.deepEqual(out[name], [want, want], name);
  assert.equal(out["paper.md's side calls unknown_as_space"], true);
  assert.equal(out["the text layer's side calls unknown_as_space"], true);
  assert.equal(out["no pattern takes word pieces around ⍰"], true);
});
