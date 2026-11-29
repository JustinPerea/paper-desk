import { strict as assert } from "node:assert";
import { readFileSync } from "node:fs";
import { test } from "node:test";

/**
 * Source checks for the wiring the evals can't see. The evals drive copies (the bench's tools, the gate harness's
 * channel), so these pin the production files to the same shared pieces.
 */
const read = (p: string) => readFileSync(new URL(`../${p}`, import.meta.url), "utf8");

test("read_night takes the picker schema, repair rounds and repair message from prompts.ts", () => {
  const src = read("agent/tools/read_night.ts");
  assert.match(src, /import \{[^}]*\bPick\b[^}]*\bSCRIPT_REPAIRS\b[^}]*\bscriptRepairPrompt\b[^}]*\} from "\.\.\/lib\/prompts"/);
  assert.doesNotMatch(src, /const SCRIPT_REPAIRS|const Pick\b|Problems found:/);
});

test("read_night checks the caller before anything else", () => {
  const src = read("agent/tools/read_night.ts");
  const body = src.slice(src.indexOf('"use workflow";') + '"use workflow";'.length);
  assert.match(body, /^\s*await checkRunner\(ctx\.session\.auth\.current\);/);
});

test("the production GitHub channel uses the shared comment gate and opts into no other events", () => {
  const src = read("agent/channels/github.ts");
  assert.match(src, /onComment:\s*justinOnlyComments\b/);
  assert.doesNotMatch(src, /\bon(Issue|PullRequest|CheckSuite|CheckRun|WorkflowRun)\s*[:(]/);
});

test("the schedule sends the message the root evals use", () => {
  assert.match(read("agent/schedules/night.ts"), /send\(\s*nightMessage\(date\)/);
});

test("read_night reads the paper through the shared flow with production's steps, and returns only counts from the critic", () => {
  const src = read("agent/tools/read_night.ts");
  assert.match(src, /import \{ readPaper \} from "\.\.\/lib\/read-flow"/);
  assert.match(src, /readPaper\(ctx, paper, \{\s*check: checkOutput,\s*finalize: \(ref, output\) => finalizeRecord\(ref, output, pickReasons\),\s*notes: reviewNotes,\s*choose: chooseRecord,\s*\}\)/);
  // the workflow body sends no reader or critic message of its own, and never reads the critic's notes
  assert.doesNotMatch(src, /ctx\.agent\("(reader|critic)"\)|readerPrompt|criticPrompt|criticNotes|\.message\b|review\b/);
  const summary = src.slice(src.indexOf("summary:"));
  for (const m of summary.matchAll(/critic\.(\w+)/g)) assert.ok(["status", "error", "missing_listed", "overstated_listed", "revised_used"].includes(m[1]!), m[0]);
});

test("the shared flow takes the reader and critic prompts and the critic's schema from prompts.ts", () => {
  const src = read("agent/lib/read-flow.ts");
  assert.match(src, /import \{[^}]*\bCriticOutput\b[^}]*\bcriticPrompt\b[^}]*\breaderPrompt\b[^}]*\} from "\.\/prompts"/);
  assert.match(src, /ctx\.agent\("critic"\)\.send\(criticPrompt\(paper, before\.recordJson\), \{ outputSchema: CriticOutput/);
  // steps are called as plain functions: called as methods, the workflow runtime tries to serialize `this`
  assert.doesNotMatch(src, /\bsteps\.\w+\(/);
  // the revise message goes to the reader session that wrote the draft
  assert.match(src, /const revised = await turn\(reader, notes\.message\)/);
  // only type imports besides the schemas and prompts: the workflow bundle can't reach Node built-ins
  for (const m of src.matchAll(/^import (?!type )[^;]* from "([^"]+)";$/gm)) assert.ok(["../../lib/reader-schema", "./prompts"].includes(m[1]!), m[1]);
});

test("the production notes step builds the reader's message with criticNotes from prompts.ts", () => {
  const src = read("agent/lib/night-steps.ts");
  assert.match(src, /import \{ type CriticNotes, criticNotes \} from "\.\/prompts"/);
  assert.match(src, /return criticNotes\(critic, core\.blockIds\(await parsedFor\(ref\)\)\);/);
});

test("the bench reads papers through the same shared flow", () => {
  const src = read("harness/bench/agent/tools/eval_read.ts");
  assert.match(src, /import \{ readPaper \} from "\.\.\/\.\.\/\.\.\/\.\.\/agent\/lib\/read-flow"/);
  assert.match(src, /await readPaper\(ctx, paper, \{/);
  assert.match(read("harness/bench/agent/lib/steps.ts"), /const notes = criticNotes\(critic, core\.blockIds\(/);
});

test("the root's usage cap is the owner's per-night limit: 400k new input or 60k output tokens", async () => {
  type Limits = { limits: { sessionUsage: (u: { window: { inputTokens: number; cacheReadTokens: number; outputTokens: number } }) => boolean } };
  const root = ((await import("../agent/agent.ts")) as unknown as { default: Limits }).default;
  const trips = (inputTokens: number, cacheReadTokens: number, outputTokens: number) => root.limits.sessionUsage({ window: { inputTokens, cacheReadTokens, outputTokens } });
  assert.equal(trips(399_999, 0, 0), false);
  assert.equal(trips(400_000, 0, 0), true);
  // cache reads don't count as new input
  assert.equal(trips(900_000, 600_000, 0), false);
  assert.equal(trips(0, 0, 59_999), false);
  assert.equal(trips(0, 0, 60_000), true);
});
