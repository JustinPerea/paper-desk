import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";
import {
  FALLBACK_NEED_S,
  JAIL_EXIT,
  JAIL_START_S,
  keptRoute,
  nextStep,
  PDF_EXTRACT_WORST_S,
  PDF_VALIDATE_WORST_S,
  ROUTE_REASONS,
  type RouteInput,
  type RouteReason,
  STOP_S,
  type Verdict,
} from "../agent/lib/route-plan";
import { hasPython, runPython } from "./support/python";

/**
 * agent/lib/route-plan.ts decides what the extract step does after each `paper-jail run` when validate runs apart from
 * extraction. cli.py's `run --route auto` makes the same choices in one process, so a table of cases runs through both
 * and must end the same way.
 */
const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const VENDOR = join(ROOT, "agent/subagents/extractor/sandbox/workspace/paper_extract");
const HARNESS = join(VENDOR, "harness");
const CLI = readFileSync(join(HARNESS, "cli.py"), "utf8");

const base: RouteInput = { routeRequested: "auto", attempt: "first", exit: 0, timedOut: false, verdict: null, secondsLeft: 600 };
const v = (verdict: Verdict["verdict"], route_reason: RouteReason | null, route?: Verdict["route"]): Verdict => ({
  verdict,
  route: route === undefined ? (route_reason === "tex_built" || route_reason === "route_forced_tex" ? "tex" : "pdf") : route,
  route_reason,
});

test("route-plan.ts's numbers and reasons are cli.py's", () => {
  const num = (name: string) => Number(new RegExp(`^${name} = ([\\d.]+)$`, "m").exec(CLI)?.[1]);
  assert.equal(PDF_EXTRACT_WORST_S, num("PDF_EXTRACT_WORST_S"));
  assert.equal(PDF_VALIDATE_WORST_S, num("PDF_VALIDATE_WORST_S"));
  assert.equal(JAIL_START_S, num("JAIL_START_S"));
  assert.match(CLI, /^PDF_ROUTE_WORST_S = PDF_EXTRACT_WORST_S \+ PDF_VALIDATE_WORST_S$/m);
  const grace = Number(/^GRACE_S = ([\d.]+)$/m.exec(readFileSync(join(HARNESS, "safe_exec.py"), "utf8"))?.[1]);
  assert.match(CLI, /^STOP_S = 3 \* safe_exec\.GRACE_S$/m);
  assert.equal(STOP_S, 3 * grace);
  const tuple = (name: string) => [...(new RegExp(`^${name} = \\(([^)]*)\\)`, "m").exec(CLI)?.[1] ?? "").matchAll(/"(\w+)"/g)].map((m) => m[1]);
  assert.match(CLI, /^STOPPED_REASONS = \([^)]*\) \+ FALLBACK_REASONS$/m);
  assert.deepEqual([...ROUTE_REASONS], [...tuple("STOPPED_REASONS"), ...tuple("FALLBACK_REASONS")]);
  assert.deepEqual(tuple("CALLER_FALLBACK_REASONS"), ["tex_verdict"]);
  // a TeX bundle the extraction stage finished is "tex_built": validation happens elsewhere, and no reason says it failed
  assert.ok(ROUTE_REASONS.includes("tex_built") && !ROUTE_REASONS.some((r) => /valid/.test(r)));
  assert.equal(FALLBACK_NEED_S, 2 * JAIL_START_S + PDF_EXTRACT_WORST_S + STOP_S + PDF_VALIDATE_WORST_S);
  // the longest path, term by term, fits the server's limit with the margin cli.py keeps (implementation-notes.md,
  // "The time plan with validate apart")
  const texStages = num("HARNESS_LIMIT_S") - PDF_EXTRACT_WORST_S - PDF_VALIDATE_WORST_S - STOP_S - num("MARGIN_S")
    - num("TEX_VALIDATE_WORST_S") - num("JAIL_STARTS") * JAIL_START_S;
  assert.equal(texStages, 243);
  assert.equal(JAIL_START_S + texStages + JAIL_START_S + num("TEX_VALIDATE_WORST_S") + FALLBACK_NEED_S + num("MARGIN_S"), 600);
  assert.ok(num("MARGIN_S") >= 30);
  // a later call on a kept TeX route: no PDF route after it, and either a stop or validate after its stages, never both
  const keptTex = num("HARNESS_LIMIT_S") - num("MARGIN_S") - Math.max(STOP_S, num("KEPT_TEX_JAIL_STARTS") * JAIL_START_S + num("TEX_VALIDATE_WORST_S"));
  assert.equal(keptTex, 499);
});

test("nextStep: upload a PASS, rerun the PDF route once after a TeX bundle fails, stop on anything else", () => {
  const cases: [string, Partial<RouteInput>, ReturnType<typeof nextStep>][] = [
    ["TeX passed", { verdict: v("PASS", "tex_built") }, { next: "upload", record: {
      route_requested: "auto", rerun_reason: null, extraction_report: { route: "tex", route_reason: "tex_built" }, fallback_from_tex: false, tex_passed: true } }],
    ["PDF after a TeX stage failed", { verdict: v("PASS", "tex_stage_failed") }, { next: "upload", record: {
      route_requested: "auto", rerun_reason: null, extraction_report: { route: "pdf", route_reason: "tex_stage_failed" }, fallback_from_tex: true, tex_passed: false } }],
    ["no TeX source", { verdict: v("PASS", "no_tex_source") }, { next: "upload", record: {
      route_requested: "auto", rerun_reason: null, extraction_report: { route: "pdf", route_reason: "no_tex_source" }, fallback_from_tex: false, tex_passed: false } }],
    ["PDF asked for", { routeRequested: "pdf", verdict: v("PASS", "route_forced_pdf") }, { next: "upload", record: {
      route_requested: "pdf", rerun_reason: null, extraction_report: { route: "pdf", route_reason: "route_forced_pdf" }, fallback_from_tex: false, tex_passed: false } }],
    ["the rerun passed", { attempt: "fallback", verdict: v("PASS", "tex_verdict") }, { next: "upload", record: {
      route_requested: "auto", rerun_reason: "tex_verdict", extraction_report: { route: "pdf", route_reason: "tex_verdict" }, fallback_from_tex: true, tex_passed: false } }],
    ["TeX failed", { exit: 1, verdict: v("FAIL", "tex_built") }, { next: "rerun", route: "pdf", fallbackReason: "tex_verdict" }],
    ["TeX failed, just enough time", { exit: 1, verdict: v("FAIL", "tex_built"), secondsLeft: FALLBACK_NEED_S }, { next: "rerun", route: "pdf", fallbackReason: "tex_verdict" }],
    ["TeX failed, too little time", { exit: 1, verdict: v("FAIL", "tex_built"), secondsLeft: FALLBACK_NEED_S - 0.1 }, { next: "stop", reason: "no_time_for_fallback" }],
    ["TeX validate stopped without a verdict", { exit: 6 }, { next: "rerun", route: "pdf", fallbackReason: "tex_verdict" }],
    ["... with too little time", { exit: 6, secondsLeft: 10 }, { next: "stop", reason: "no_time_for_fallback" }],
    ["... on the rerun", { exit: 6, attempt: "fallback" }, { next: "stop", reason: "validate_failed" }],
    ["... when PDF was asked for", { exit: 6, routeRequested: "pdf" }, { next: "stop", reason: "validate_failed" }],
    ["a PDF bundle failed", { exit: 1, verdict: v("FAIL", "tex_stage_failed") }, { next: "stop", reason: "verdict_fail" }],
    ["the rerun failed", { exit: 1, attempt: "fallback", verdict: v("FAIL", "tex_verdict") }, { next: "stop", reason: "verdict_fail" }],
    ["timed out, whatever the rest", { timedOut: true, verdict: v("PASS", "tex_built") }, { next: "stop", reason: "timed_out" }],
    ["extraction failed", { exit: 4 }, { next: "stop", reason: "extraction_failed" }],
    ["refused", { exit: 2 }, { next: "stop", reason: "extraction_failed" }],
    ["an exit paper-jail never gives", { exit: 3, verdict: v("PASS", "tex_built") }, { next: "stop", reason: "extraction_failed" }],
    ["validate stopped without a verdict", { exit: 5 }, { next: "stop", reason: "validate_failed" }],
    ["exit 0 without a verdict", { exit: 0 }, { next: "stop", reason: "validate_failed" }],
    ["exit 0 with FAIL", { exit: 0, verdict: v("FAIL", "tex_built") }, { next: "stop", reason: "validate_failed" }],
    ["exit 1 with PASS", { exit: 1, verdict: v("PASS", "tex_built") }, { next: "stop", reason: "validate_failed" }],
    ["no route reason (validate found none it knows)", { verdict: v("PASS", null) }, { next: "stop", reason: "extraction_failed" }],
    ["a reason this call cannot give", { verdict: v("PASS", "tex_verdict") }, { next: "stop", reason: "extraction_failed" }],
    ["a TeX route that was never asked for", { verdict: v("PASS", "route_forced_tex") }, { next: "stop", reason: "extraction_failed" }],
    ["the route and reason disagree", { verdict: v("PASS", "tex_built", "pdf") }, { next: "stop", reason: "extraction_failed" }],
    ["auto's reason when PDF was asked for", { routeRequested: "pdf", verdict: v("PASS", "no_tex_source") }, { next: "stop", reason: "extraction_failed" }],
    ["the rerun reporting a TeX bundle", { attempt: "fallback", exit: 1, verdict: v("FAIL", "tex_built") }, { next: "stop", reason: "extraction_failed" }],
    // a later call of the extraction, on the route its first call kept: never a rerun
    ["kept TeX passed", { routeRequested: "tex", verdict: v("PASS", "route_forced_tex") }, { next: "upload", record: {
      route_requested: "tex", rerun_reason: null, extraction_report: { route: "tex", route_reason: "route_forced_tex" }, fallback_from_tex: false, tex_passed: true } }],
    ["kept TeX failed", { routeRequested: "tex", exit: 1, verdict: v("FAIL", "route_forced_tex") }, { next: "stop", reason: "verdict_fail" }],
    ["kept TeX failed, claiming auto's TeX bundle", { routeRequested: "tex", exit: 1, verdict: v("FAIL", "tex_built") }, { next: "stop", reason: "extraction_failed" }],
    ["kept TeX, no verdict", { routeRequested: "tex", exit: 6 }, { next: "stop", reason: "validate_failed" }],
    ["kept TeX, a stage failed or its deadline came", { routeRequested: "tex", exit: 4 }, { next: "stop", reason: "extraction_failed" }],
    ["kept TeX, reporting the PDF route", { routeRequested: "tex", verdict: v("PASS", "route_forced_pdf") }, { next: "stop", reason: "extraction_failed" }],
    ["kept TeX, reporting a fallback", { routeRequested: "tex", verdict: v("PASS", "tex_stage_failed") }, { next: "stop", reason: "extraction_failed" }],
    ["kept PDF failed", { routeRequested: "pdf", exit: 1, verdict: v("FAIL", "route_forced_pdf") }, { next: "stop", reason: "verdict_fail" }],
  ];
  for (const [name, input, want] of cases) assert.deepEqual(nextStep({ ...base, ...input }), want, name);
});

test("nextStep, over every input: an upload needs exit 0, PASS and no timeout; a rerun only follows a first call under auto", () => {
  const verdicts: (Verdict | null)[] = [null];
  for (const verdict of ["PASS", "FAIL"] as const)
    for (const route of ["tex", "pdf", null] as const) for (const reason of [...ROUTE_REASONS, null]) verdicts.push({ verdict, route, route_reason: reason });
  let uploads = 0;
  for (const routeRequested of ["auto", "pdf", "tex"] as const)
    for (const attempt of ["first", "fallback"] as const)
      for (const exit of [...Object.values(JAIL_EXIT), 3, 124, 137, -1])
        for (const timedOut of [false, true])
          for (const verdict of verdicts)
            for (const secondsLeft of [0, FALLBACK_NEED_S - 1, FALLBACK_NEED_S, 600]) {
              const input = { routeRequested, attempt, exit, timedOut, verdict, secondsLeft };
              const step = nextStep(input);
              const at = JSON.stringify(input);
              if (step.next === "upload") {
                uploads++;
                assert.ok(exit === 0 && verdict?.verdict === "PASS" && !timedOut, at);
                assert.equal(step.record.route_requested, routeRequested, at);
                assert.equal(step.record.rerun_reason, attempt === "fallback" ? "tex_verdict" : null, at);
                assert.equal(step.record.tex_passed, step.record.extraction_report.route === "tex", at);
                // a kept route uploads only its own route
                if (routeRequested !== "auto") assert.equal(step.record.extraction_report.route, routeRequested, at);
                assert.equal(keptRoute(step), step.record.extraction_report.route, at);
                // nothing in a published record reads as "not validated"
                assert.doesNotMatch(JSON.stringify(step.record), /unvalidated|not_validated/, at);
              }
              if (step.next === "rerun") {
                assert.ok(routeRequested === "auto" && attempt === "first" && !timedOut && secondsLeft >= FALLBACK_NEED_S, at);
                assert.ok(exit === 6 || (exit === 1 && verdict?.route_reason === "tex_built"), at);
              }
              if (timedOut) assert.deepEqual(step, { next: "stop", reason: "timed_out" }, at);
              if (step.next !== "upload") assert.equal(keptRoute(step), null, at);
            }
  assert.ok(uploads > 0);
});

/**
 * The drift table. Each case runs twice, in two copies of a paper folder, with test/support/tex-fallback.py's
 * stand-in stages: once as cli.py's `run --route auto` (validate inside), once as the caller runs it, with
 * `--stop-before-validate`, validate started on its own as paper-jail starts it in B's jail, and nextStep choosing what
 * follows. Both must reach the same outcome: upload with the same route record, or stop.
 */
const TF = join(ROOT, "test/support/tex-fallback.py");
const work = hasPython ? mkdtempSync(join(tmpdir(), "route-plan-")) : "";
after(() => work && rmSync(work, { recursive: true, force: true }));
const env = Object.fromEntries(Object.entries({ ...process.env, PYTHONDONTWRITEBYTECODE: "1" }).filter(([k]) => k !== "PAPER_ROUTE")) as Record<string, string>;
const STAGE = join(work, "stage.py");
const readJson = (path: string) => (existsSync(path) ? JSON.parse(readFileSync(path, "utf8")) : null);
const PASS = { "tex:6 validate": "report:PASS:0", "pdf:6 validate": "report:PASS:0" };

function paperFolder(name: string, spec: Record<string, string>, src: boolean): string {
  const P = join(work, name, "paper");
  mkdirSync(join(P, "raw"), { recursive: true });
  writeFileSync(join(P, "raw/paper.pdf"), "%PDF-1.7\n");
  if (src) {
    mkdirSync(join(P, "raw/src"));
    writeFileSync(join(P, "raw/src/main.tex"), "\\documentclass{article}\n");
  }
  writeFileSync(join(work, name, "spec.json"), JSON.stringify(spec));
  return P;
}

function extract(P: string, args: string[]): number {
  const r = runPython([TF, VENDOR, "drive", STAGE, "run", P, ...args], { env, timeout: 60_000 });
  assert.notEqual(r.status, null, r.stderr);
  return r.status!;
}

/** `paper-jail run` as the infra lane built it: the extraction stage, then validate in its own jail, then the exit. */
function jail(P: string, args: string[]): { exit: number; verdict: Verdict | null } {
  const x = extract(P, args);
  const marker = readJson(join(P, "work/stopped_before_validate.json"));
  if (x !== 3 || !marker) return { exit: JAIL_EXIT.extraction_failed, verdict: null };
  const reason: RouteReason | null = (ROUTE_REASONS as readonly string[]).includes(marker.route_reason) ? marker.route_reason : null;
  const route = marker.route === "tex" || marker.route === "pdf" ? marker.route : null;
  const val = runPython([STAGE, route ?? "pdf", "6 validate", P], { env, timeout: 60_000 });
  const report = join(P, "out/validation_report.md");
  const word = existsSync(report) ? /\*\*Verdict: (PASS|FAIL)\*\*/.exec(readFileSync(report, "utf8"))?.[1] : undefined;
  if (!word) return { exit: reason === "tex_built" ? JAIL_EXIT.no_verdict_tex : JAIL_EXIT.no_verdict, verdict: null };
  const passed = word === "PASS" && val.status === 0;
  return { exit: passed ? JAIL_EXIT.pass : JAIL_EXIT.fail, verdict: { verdict: passed ? "PASS" : "FAIL", route, route_reason: reason } };
}

function asCaller(P: string, budget: string[]) {
  let input: Pick<RouteInput, "attempt"> = { attempt: "first" };
  let args = ["--route", "auto", "--stop-before-validate", ...budget];
  for (let call = 0; call < 2; call++) {
    const j = jail(P, args);
    const step = nextStep({ ...base, ...input, ...j });
    if (step.next !== "rerun") return { step, calls: call + 1, marker: readJson(join(P, "work/stopped_before_validate.json")) };
    input = { attempt: "fallback" };
    args = ["--route", "pdf", "--stop-before-validate", "--fallback-reason", step.fallbackReason];
  }
  assert.fail("more than one rerun");
}

const DRIFT: { name: string; spec: Record<string, string>; src?: boolean; budget?: string[]; calls: number; outcome: string }[] = [
  { name: "tex_passes", spec: PASS, calls: 1, outcome: "upload" },
  { name: "tex_stage_fails", spec: { ...PASS, "tex:3 tables": "fail" }, calls: 1, outcome: "upload" },
  // 4 s: the hanging stage starts after four stand-in stages (see tex-fallback.py)
  { name: "tex_over_budget", spec: { ...PASS, "tex:4b raster charts": "hang" }, budget: ["--tex-budget", "4"], calls: 1, outcome: "upload" },
  { name: "tex_verdict_fail", spec: { ...PASS, "tex:6 validate": "report:FAIL:1" }, calls: 2, outcome: "upload" },
  { name: "tex_validate_no_verdict", spec: { ...PASS, "tex:6 validate": "report:none:2" }, calls: 2, outcome: "upload" },
  { name: "no_tex_source", spec: PASS, src: false, calls: 1, outcome: "upload" },
  { name: "pdf_stage_fails_after_tex_stage", spec: { ...PASS, "tex:3 tables": "fail", "pdf:2 PDF route": "fail" }, calls: 1, outcome: "extraction_failed" },
  { name: "pdf_fails_after_tex_verdict", spec: { ...PASS, "tex:6 validate": "report:FAIL:1", "pdf:6 validate": "report:FAIL:1" }, calls: 2, outcome: "verdict_fail" },
  { name: "pdf_stage_fails_after_tex_verdict", spec: { ...PASS, "tex:6 validate": "report:FAIL:1", "pdf:2 PDF route": "fail" }, calls: 2, outcome: "extraction_failed" },
];

test("one table of cases through cli.py's auto and through the caller: the same outcome and the same route record", { skip: !hasPython && "no python3 on this machine" }, () => {
  const w = runPython([TF, VENDOR, "stage", STAGE], { env });
  assert.equal(w.status, 0, w.stderr);
  for (const c of DRIFT) {
    const src = c.src ?? true;
    const autoP = paperFolder(`${c.name}-auto`, c.spec, src);
    const autoExit = extract(autoP, ["--route", "auto", ...(c.budget ?? [])]);
    const auto = readJson(join(autoP, "work/route.json"));
    const caller = asCaller(paperFolder(`${c.name}-caller`, c.spec, src), c.budget ?? []);
    const seen = caller.step.next === "upload" ? "upload" : caller.step.next === "stop" ? caller.step.reason : "rerun";
    assert.deepEqual([seen, caller.calls], [c.outcome, c.calls], c.name);
    assert.equal(autoExit === 0, seen === "upload", `${c.name}: auto exited ${autoExit}`);
    if (caller.step.next === "upload") {
      const r = caller.step.record;
      const reason = r.rerun_reason ?? (r.tex_passed ? "tex_passed" : r.extraction_report.route_reason);
      assert.deepEqual(
        { route: r.extraction_report.route, route_reason: reason, fallback_from_tex: r.fallback_from_tex },
        { route: auto.route, route_reason: auto.route_reason, fallback_from_tex: auto.fallback_from_tex },
        c.name,
      );
    } else if (auto) {
      // both stopped: the route the last bundle came from, and why, agree too
      assert.deepEqual([caller.marker?.route, caller.marker?.route_reason, caller.marker?.fallback_from_tex],
        [auto.route, auto.route_reason, auto.fallback_from_tex], c.name);
    } else assert.equal(caller.marker, null, c.name);
  }
});

/**
 * An extraction's later calls, after agent files are added, through both again. The first call (cli.py's auto, or the
 * caller's `auto` with its rerun) decides the route with no agent file; the second is given the route kept from it, as
 * `--route tex|pdf`, and must end the same way through both, on that route, never falling back.
 */
const AGENT_PASS = { "tex:6 validate": "agentcheck", "pdf:6 validate": "agentcheck" };
const KEPT: { name: string; spec: Record<string, string>; first: { calls: number; route: "tex" | "pdf" }; agent: string; then?: Record<string, string>; outcome: string }[] = [
  // TeX passes on its own; an agent file then fails the agent-text check
  { name: "kept_tex_agent_fails", spec: AGENT_PASS, first: { calls: 1, route: "tex" }, agent: "999.99", outcome: "verdict_fail" },
  { name: "kept_tex_agent_passes", spec: AGENT_PASS, first: { calls: 1, route: "tex" }, agent: "12", outcome: "upload" },
  // a stage that reads agent/ fails on the kept TeX route: no PDF route follows
  { name: "kept_tex_stage_fails", spec: { ...PASS, "tex:3 tables": "fail_if_agent" }, first: { calls: 1, route: "tex" }, agent: "12", outcome: "extraction_failed" },
  // TeX fails its own checks, so the PDF route is kept; an agent file then fails on it
  { name: "kept_pdf_agent_fails", spec: { ...AGENT_PASS, "tex:6 validate": "report:FAIL:1" }, first: { calls: 2, route: "pdf" }, agent: "999.99", outcome: "verdict_fail" },
  // ... and the PDF route stays kept when the TeX route would pass now
  { name: "kept_pdf_stays", spec: { ...AGENT_PASS, "tex:6 validate": "report:FAIL:1" }, first: { calls: 2, route: "pdf" }, agent: "12", then: AGENT_PASS, outcome: "upload" },
];

function addAgent(P: string, name: string, number: string, then?: Record<string, string>) {
  mkdirSync(join(P, "agent/figures"), { recursive: true });
  writeFileSync(join(P, "agent/figures/fig1.md"), `The figure shows ${number} points.\n`);
  if (then) writeFileSync(join(dirname(P), "spec.json"), JSON.stringify(then));
}

test("an extraction's later calls run the kept route through cli.py and through the caller, with the same outcome", { skip: !hasPython && "no python3 on this machine" }, () => {
  const w = runPython([TF, VENDOR, "stage", STAGE], { env });
  assert.equal(w.status, 0, w.stderr);
  for (const c of KEPT) {
    // cli.py: auto, then the route its record names
    const autoP = paperFolder(`${c.name}-auto`, c.spec, true);
    mkdirSync(join(autoP, "agent")); // empty, as the extraction jail stages it
    assert.equal(extract(autoP, ["--route", "auto"]), 0, c.name);
    const kept = readJson(join(autoP, "work/route.json")).route;
    assert.equal(kept, c.first.route, c.name);
    addAgent(autoP, c.name, c.agent, c.then);
    const autoExit = extract(autoP, ["--route", kept]);
    const auto = readJson(join(autoP, "work/route.json"));
    // the caller: its first calls decide, and keptRoute is what it passes from then on
    const callerP = paperFolder(`${c.name}-caller`, c.spec, true);
    mkdirSync(join(callerP, "agent"));
    const first = asCaller(callerP, []);
    assert.deepEqual([first.step.next, first.calls, keptRoute(first.step)], ["upload", c.first.calls, c.first.route], c.name);
    addAgent(callerP, c.name, c.agent, c.then);
    const route = keptRoute(first.step)!;
    const j = jail(callerP, ["--route", route, "--stop-before-validate"]);
    const step = nextStep({ ...base, routeRequested: route, ...j });
    const seen = step.next === "upload" ? "upload" : step.next === "stop" ? step.reason : "rerun";
    assert.equal(seen, c.outcome, c.name);
    assert.equal(autoExit === 0, seen === "upload", `${c.name}: cli.py exited ${autoExit}`);
    if (step.next === "upload") {
      assert.deepEqual([step.record.extraction_report.route, step.record.extraction_report.route_reason], [route, `route_forced_${route}`], c.name);
      assert.deepEqual([auto.route, auto.route_reason], [route, `route_forced_${route}`], c.name);
    }
    if (c.outcome === "verdict_fail") {
      assert.deepEqual([auto.route, auto.route_reason, auto.fallback_from_tex], [route, `route_forced_${route}`, false], c.name);
      const report = readFileSync(join(callerP, "out/validation_report.md"), "utf8");
      assert.match(report, /\(failures: agent text: numbers not in the paper\)/, c.name);
    }
    // no PDF stage ran on a kept TeX route, and no TeX stage on a kept PDF one
    const other = route === "tex" ? "pdf" : "tex";
    for (const P of [autoP, callerP]) assert.ok(!existsSync(join(P, `out/${other}_2.txt`)) && !existsSync(join(P, `out/${other}_1b.txt`)), `${c.name}: ${P}`);
  }
});

test("the caller's first call with an agent file already in the folder is refused, and nothing follows", { skip: !hasPython && "no python3 on this machine" }, () => {
  const w = runPython([TF, VENDOR, "stage", STAGE], { env });
  assert.equal(w.status, 0, w.stderr);
  const P = paperFolder("first_call_agent", PASS, true);
  addAgent(P, "first_call_agent", "12");
  const r = asCaller(P, []);
  assert.deepEqual([r.step, r.calls, r.marker], [{ next: "stop", reason: "extraction_failed" }, 1, null]);
  assert.equal(extract(P, ["--route", "auto"]), 1);
});
