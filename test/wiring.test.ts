import { strict as assert } from "node:assert";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

/**
 * Source checks for the wiring the evals can't see. The evals drive copies (the bench's tools, the gate harness's
 * channel), so these pin the production files to the same shared pieces.
 */
const read = (p: string) => readFileSync(new URL(`../${p}`, import.meta.url), "utf8");
const ROOT = fileURLToPath(new URL("..", import.meta.url));

type Limits = { limits: { sessionUsage: (u: { window: { inputTokens: number; cacheReadTokens: number; outputTokens: number } }) => boolean } };
const load = async (p: string) => ((await import(`../${p}`)) as unknown as { default: Limits }).default;
const trips = (a: Limits, inputTokens: number, cacheReadTokens: number, outputTokens: number) => a.limits.sessionUsage({ window: { inputTokens, cacheReadTokens, outputTokens } });
/** The smallest count that trips a cap, found by bisection, for new input (no output) and for output (no input). */
const cap = (a: Limits, kind: "input" | "output") => {
  let lo = 0;
  let hi = 10_000_000;
  const at = (n: number) => (kind === "input" ? trips(a, n, 0, 0) : trips(a, 0, 0, n));
  assert.ok(at(hi), `${kind} cap above ${hi}`);
  while (hi - lo > 1) {
    const mid = Math.floor((lo + hi) / 2);
    if (at(mid)) hi = mid;
    else lo = mid;
  }
  return hi;
};

/**
 * The subagents each path's workflow reaches. Every subagent has tool: false and the root has no default tools, so
 * the root model can't start one itself: a session's subagent usage is the sum over the path its workflow calls.
 */
const NIGHT_PATH = ["critic", "picker", "reader", "renderer", "scriptwriter"];
const EXTRACT_PATH = ["extractor"];
const WORKFLOW_PATHS: Record<string, string[]> = {
  "agent/tools/read_night.ts": NIGHT_PATH,
  "agent/tools/extract_paper.ts": EXTRACT_PATH,
  "agent/subagents/extractor/tools/extract_pdf.ts": [],
  "agent/subagents/renderer/tools/render_video.ts": [],
};
/** The root's own turns around one workflow call: the margin both paths leave it. */
const ROOT_TURNS = { input: 50_000, output: 10_000 };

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

test("the root's usage cap is the owner's per-night limit of $8: 1,000k new input or 125k output tokens", async () => {
  const root = await load("agent/agent.ts");
  assert.equal(trips(root, 999_999, 0, 0), false);
  assert.equal(trips(root, 1_000_000, 0, 0), true);
  // cache reads don't count as new input
  assert.equal(trips(root, 1_500_000, 600_000, 0), false);
  assert.equal(trips(root, 0, 0, 124_999), false);
  assert.equal(trips(root, 0, 0, 125_000), true);

  // The dollar bound: every token priced as Opus 5.5 at list prices, input as a 5-minute cache write ($5 per million)
  // and output at $20 per million. A number that takes a night past $8 fails here, so it needs the owner's say first.
  // The prices are the dearest model's under either provider (lib/models.ts), so the bound holds through OpenRouter.
  const { PRICES } = await import("../agent/lib/models");
  const all = Object.values(PRICES).flatMap((p) => Object.values(p));
  const inputPrice = Math.max(...all.map((p) => Math.max(p.input, p.cacheWrite)));
  const outputPrice = Math.max(...all.map((p) => p.output));
  assert.deepEqual([inputPrice, outputPrice], [5, 20]);
  const worstCaseUsd = (cap(root, "input") * inputPrice + cap(root, "output") * outputPrice) / 1_000_000;
  assert.ok(worstCaseUsd <= 8, `the cap allows $${worstCaseUsd.toFixed(2)} a night, over the $8 limit`);
});

test("the night path's subagents fit inside the root's cap, with room for the root's own turns", async () => {
  // eve counts a child's usage in the parent's, so the root's cap has to cover every subagent read_night can call plus
  // its own turns; a smaller one could trip at the model call that should call publish_night.
  const root = await load("agent/agent.ts");
  const subs = await Promise.all(NIGHT_PATH.map((s) => load(`agent/subagents/${s}/agent.ts`)));
  const sum = (kind: "input" | "output") => subs.reduce((n, s) => n + cap(s, kind), 0);
  assert.ok(cap(root, "input") >= sum("input") + ROOT_TURNS.input, `root input cap ${cap(root, "input")} vs night subagents ${sum("input")}`);
  assert.ok(cap(root, "output") >= sum("output") + ROOT_TURNS.output, `root output cap ${cap(root, "output")} vs night subagents ${sum("output")}`);
});

test("one extract_paper call costs at most $3: its subagents' caps and the root's own turns, at each model's dearest prices", async () => {
  const { PRICES } = await import("../agent/lib/models");
  // Each agent's model as its source names it, priced at the dearer provider, with input as a cache write when that costs more.
  const priced = (src: string) => {
    const m = /model: model\("(\w+)"\)/.exec(src);
    assert.ok(m, 'an agent names its model with model("...")');
    const rates = Object.values(PRICES).map((p) => p[m[1] as keyof (typeof PRICES)["openrouter"]]);
    return { input: Math.max(...rates.map((r) => Math.max(r.input, r.cacheWrite))), output: Math.max(...rates.map((r) => r.output)) };
  };
  let usd = 0;
  for (const s of EXTRACT_PATH) {
    const price = priced(read(`agent/subagents/${s}/agent.ts`));
    const a = await load(`agent/subagents/${s}/agent.ts`);
    usd += (cap(a, "input") * price.input + cap(a, "output") * price.output) / 1_000_000;
  }
  const rootPrice = priced(read("agent/agent.ts"));
  usd += (ROOT_TURNS.input * rootPrice.input + ROOT_TURNS.output * rootPrice.output) / 1_000_000;
  assert.ok(usd <= 3, `one extraction can cost $${usd.toFixed(2)}, over the $3 limit`);
  // The root's cap still covers the extraction path, so a hand-started session reaches the PR before the cap.
  const root = await load("agent/agent.ts");
  const subs = await Promise.all(EXTRACT_PATH.map((s) => load(`agent/subagents/${s}/agent.ts`)));
  assert.ok(cap(root, "input") >= subs.reduce((n, s) => n + cap(s, "input"), 0) + ROOT_TURNS.input);
  assert.ok(cap(root, "output") >= subs.reduce((n, s) => n + cap(s, "output"), 0) + ROOT_TURNS.output);
});

/** A source file and every file it imports by relative path, transitively, leaving out type-only imports. */
function reachable(entry: string): string[] {
  const seen = new Set<string>();
  const walk = (file: string) => {
    if (seen.has(file)) return;
    seen.add(file);
    // type-only imports are left out: they are erased before anything runs
    for (const m of readFileSync(join(ROOT, file), "utf8").matchAll(/^(?:import|export)\s+(?!type\b)[^;]*?from "(\.{1,2}\/[^"]+)"/gm)) {
      const base = join(dirname(join(ROOT, file)), m[1]!);
      const hit = [`${base}.ts`, `${base}.tsx`, join(base, "index.ts")].find((c) => existsSync(c));
      if (hit) walk(relative(ROOT, hit));
    }
  };
  walk(entry);
  return [...seen];
}

/** Every file under agent/ with a "use workflow" body. */
function workflowFiles(dir = "agent"): string[] {
  const out: string[] = [];
  for (const e of readdirSync(join(ROOT, dir), { withFileTypes: true })) {
    const rel = `${dir}/${e.name}`;
    if (e.isDirectory()) out.push(...workflowFiles(rel));
    else if (/\.tsx?$/.test(e.name) && /["']use workflow["']/.test(read(rel))) out.push(rel);
  }
  return out;
}

test("each workflow reaches only the subagents on its own path, and no subagent can be called by the root model", () => {
  // every workflow file in agent/ is listed, so a new one has to name its path here
  assert.deepEqual(workflowFiles().sort(), Object.keys(WORKFLOW_PATHS).sort());
  for (const [wf, path] of Object.entries(WORKFLOW_PATHS)) {
    const called = new Set<string>();
    for (const f of reachable(wf)) {
      const src = read(f);
      // a subagent is named only by a string literal, so this scan sees every one
      assert.doesNotMatch(src, /\.agent\((?!")/, `${f} names a subagent without a string literal`);
      for (const m of src.matchAll(/\.agent\("([^"]+)"\)/g)) called.add(m[1]!);
    }
    assert.deepEqual([...called].sort(), [...path].sort(), wf);
  }
  assert.match(read("agent/agent.ts"), /defaultTools: false,/);
  const subagents = readdirSync(join(ROOT, "agent/subagents"), { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => e.name);
  assert.deepEqual(subagents.sort(), [...NIGHT_PATH, ...EXTRACT_PATH].sort());
  for (const s of subagents) {
    const src = read(`agent/subagents/${s}/agent.ts`);
    assert.match(src, /tool: false,/, s);
    assert.match(src, /defaultTools: false,/, s);
  }
});

test("read_night renders the video only after the PR is open with a passing script, and returns the sha after it", () => {
  const src = read("agent/tools/read_night.ts");
  assert.match(src, /import \{ addNightVideo \} from "\.\.\/lib\/video-flow"/);
  const open = src.indexOf("await openNightPr(");
  const video = src.indexOf("addNightVideo(ctx, date, pr)");
  assert.ok(open > 0 && video > open);
  assert.match(src, /const video = script\.ok \? await addNightVideo\(ctx, date, pr\)/);
  assert.match(src, /head_sha: video\.head_sha,/);
  // the only renderer turn is in video-flow.ts, and nothing the renderer writes reaches the summary but codes
  assert.doesNotMatch(src, /ctx\.agent\("renderer"\)/);
  const flow = read("agent/lib/video-flow.ts");
  assert.match(flow, /error: z\.enum\(RENDER_ERRORS\)\.nullable\(\)/);
  for (const m of flow.matchAll(/^import (?!type )[^;]* from "([^"]+)";$/gm)) assert.ok(["zod", "./video-config", "./video-steps"].includes(m[1]!), m[1]);
});

test("the renderer has no default tools, can't be called by the root model, and opens its own sandbox with no network", () => {
  const agent = read("agent/subagents/renderer/agent.ts");
  assert.match(agent, /tool: false,/);
  assert.match(agent, /defaultTools: false,/);
  const sandbox = read("agent/subagents/renderer/sandbox/sandbox.ts");
  assert.match(sandbox, /environment\.open\(\{ networkPolicy: "deny-all"/);
  assert.doesNotMatch(sandbox, /defineParentSandbox|networkPolicy: \{/);
});

test("the instructions keep the wording the choose rule and the accuracy audit depend on", () => {
  const reader = read("agent/subagents/reader/instructions.md");
  // chooseFinal drops a revised record with fewer counter_evidence entries or overclaims, so the revise turn must
  // rewrite a questioned entry in place.
  assert.match(reader, /stays in its list as its own entry/);
  // A counter-evidence entry states what the paper reports; the reader's own conclusion goes in an inference claim.
  assert.match(reader, /A conclusion that is yours .* goes in a separate claim with `provenance: "inference"`/);
  assert.match(reader, /when it says the paper left something out, check the whole paper first/);
  const critic = read("agent/subagents/critic/instructions.md");
  assert.match(critic, /a counter-evidence entry whose sentence gives the record's own conclusion or explanation as something the paper reports/);
  assert.match(critic, /a likely overclaim that says the paper ran, compared or left out something when its results, tables or method description show otherwise/);
});
