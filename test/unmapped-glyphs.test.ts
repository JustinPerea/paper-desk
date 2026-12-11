import assert from "node:assert/strict";
import { dirname, join, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { hasPython, runPython } from "./support/python";

/**
 * A glyph the PDF gives no character is shown as ⍰ (glyphs.py writes it so into work/text.pdf). A display may print
 * only ⍰ there. Before, the glyph check let a rendering hold one unchecked character per such glyph, so an agent
 * block or an engine proposal could write ∑ where the PDF prints an unidentified glyph and pass. The engine's glyph
 * vote, which reads what a proposal puts at each one, keeps that allowance as its own test (meaning.vote_fits), and
 * what it reads goes only to work/glyphs/engine_labels.json. test/support/unmapped-glyphs.py runs the vendored code.
 */
const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const HARNESS = join(ROOT, "agent/subagents/extractor/sandbox/workspace/paper_extract/harness");

type Check = [boolean, Record<string, number>, Record<string, number>];
type Out = {
  check: Record<string, Check>;
  vote: Record<string, boolean | null>;
  no_unmapped: Check;
  agent_block: Record<string, [string, boolean]>;
  flow: {
    vote_fits_calls: number;
    glyph_votes_uses: string[];
    labels_block_writes: string[];
    labels_block_stores_into: string[];
  };
};

function run(): Out {
  const r = runPython([join(ROOT, "test/support/unmapped-glyphs.py"), HARNESS]);
  assert.equal(r.status, 0, r.stderr);
  return JSON.parse(r.stdout) as Out;
}

const skip = !hasPython && "no python3 on this machine";

test("a display may print only ⍰ where the PDF gives a glyph no character", { skip }, () => {
  const { check, no_unmapped } = run();
  assert.deepEqual(check.rebuild, [true, {}, {}], "the writer's rebuild, ⍰ where the glyph is, passes");
  assert.deepEqual(check.agent_sum, [false, { "⍰": 1 }, { "Σ": 1 }], "∑ written where ⍰ is printed fails");
  assert.deepEqual(check.proposal_sum, [false, { "⍰": 1 }, { "Σ": 1 }], "so does an engine proposal's \\sum");
  assert.deepEqual(check.dropped, [false, { "⍰": 1 }, {}], "leaving the glyph out fails");
  assert.deepEqual(check.doubled, [false, {}, { "⍰": 1 }]);
  assert.deepEqual(no_unmapped, [true, {}, {}], "a display whose glyphs all have characters is checked as before");
});

test("an agent block writing ∑ at a ⍰ fails the validator's equation check", { skip }, () => {
  const { agent_block } = run();
  assert.equal(agent_block.eq_rebuild?.[1], false, agent_block.eq_rebuild?.[0]);
  assert.equal(agent_block.eq_agent_sum?.[1], true, agent_block.eq_agent_sum?.[0]);
  assert.equal(agent_block.eq_dropped?.[1], true, agent_block.eq_dropped?.[0]);
});

test("the engine's glyph vote reads what a proposal puts at a ⍰, and the reading goes only to engine_labels.json", {
  skip,
}, () => {
  const { vote, flow } = run();
  // the same proposal the check fails is a reading for the vote
  assert.equal(vote.proposal_sum, true);
  assert.equal(flow.vote_fits_calls, 1, "vote_fits is the vote's test and nothing else's");
  // the votes are read in the vote and in the block that writes the readings out, nowhere else
  assert.deepEqual(flow.glyph_votes_uses, ["initialised", "labels", "vote"]);
  assert.deepEqual(flow.labels_block_writes, ["W / 'glyphs/engine_labels.json'"]);
  assert.deepEqual(flow.labels_block_stores_into, ["glyph_fix"], "and counts and warnings for the report");
});
