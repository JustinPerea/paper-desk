import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { hasPython, runPython } from "./support/python";

/**
 * `paper-extract run --route auto` runs the TeX route when the paper has TeX source and keeps its bundle only when the
 * route passes in time: every stage exits 0, validate exits 0 with verdict PASS, all within --tex-budget seconds.
 * Otherwise the TeX attempt's out/ and work/, and build/'s logs, move to work/tex_attempt/ and the PDF route makes the bundle from
 * raw/ alone. The run records which route made the bundle and why. The budget is enforced by safe_exec.run_until, which
 * stops a stage's whole process group. These cases replace every stage with a scripted stand-in
 * (test/support/tex-fallback.py) started through safe_exec like the real ones.
 */
const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const VENDOR = join(ROOT, "agent/subagents/extractor/sandbox/workspace/paper_extract");
const HARNESS = join(VENDOR, "harness");

type Attempt = { stage: string | null; exit_code: number | null; verdict: string | null; failures: string[]; seconds: number; budget_s: number | null; deadline_s: number | null; log: string | null };
type Summary = { route: string; route_reason: string; fallback_from_tex: boolean; tex_attempt: Attempt | null; exit_code: number | null; verdict: string };
type Run = {
  summary: Summary | null;
  error: string | null;
  seconds: number;
  files: string[];
  outside_in_bundle?: boolean;
  route_json: Omit<Summary, "exit_code" | "verdict"> | null;
  tex_fallback: { stage: string; exit_code: number | null; log: string; reason: string; why: string } | null;
  gone: Record<string, boolean>;
};
type Drive = { returncode: number | string; seconds: number; log: string; route_json: Run["route_json"]; gone: Record<string, boolean> };
type Out = Record<string, Run> & {
  tex_budget_s: number;
  prod_over_budget: Drive;
  prod_term: Drive;
  rerun_kept: Record<string, boolean>;
  until: {
    refused: (string | null)[];
    finished: { returncode: number; stdout: string };
    left_behind: { returncode: number; seconds: number; gone: boolean };
    deadline: { raised: string | null; seconds: number; gone: Record<string, boolean> };
    parent_term: { parent_returncode: number | string; gone: Record<string, boolean> };
  };
};

let cached: Out | undefined;
const results = (): Out => {
  if (!cached) {
    const r = runPython([join(ROOT, "test/support/tex-fallback.py"), VENDOR]);
    assert.equal(r.status, 0, r.stderr);
    cached = JSON.parse(r.stdout) as Out;
  }
  return cached;
};
const skip = { skip: !hasPython && "no python3 on this machine" };
const PDF_FILES = ["pdf_1c", "pdf_2", "pdf_4", "pdf_4b", "pdf_4c", "pdf_6"];
const under = (files: string[], dir: string) => files.filter((f) => f.startsWith(`${dir}/`)).map((f) => f.slice(dir.length + 1));
const stems = (files: string[]) => files.filter((f) => f.endsWith(".txt")).map((f) => f.replace(/\.txt$/, ""));

test("a TeX route that passes in time keeps its bundle, and the run says so", skip, () => {
  const r = results().tex_passed!;
  assert.equal(r.summary!.route, "tex");
  assert.equal(r.summary!.route_reason, "tex_passed");
  assert.equal(r.summary!.fallback_from_tex, false);
  assert.deepEqual({ ...r.summary!.tex_attempt!, seconds: 0, deadline_s: 0 }, { stage: null, exit_code: 0, verdict: "PASS", failures: [], seconds: 0, budget_s: results().tex_budget_s, deadline_s: 0, log: null });
  // the default budget is what the run's limit leaves, counted from the run's start: a moment before the route starts
  const d = r.summary!.tex_attempt!.deadline_s!;
  assert.ok(d > results().tex_budget_s - 1 && d <= results().tex_budget_s, String(d));
  assert.deepEqual(r.route_json, { route: "tex", route_reason: "tex_passed", fallback_from_tex: false, tex_attempt: r.summary!.tex_attempt });
  assert.ok(stems(under(r.files, "out")).every((s) => s.startsWith("tex_")));
  assert.ok(!r.files.some((f) => f.startsWith("work/tex_attempt/")));
  assert.equal(r.tex_fallback, null);
});

test("a failed TeX stage, a verdict other than PASS, validate exiting non-zero or no report sends the run to the PDF route", skip, () => {
  const o = results();
  const cases: [string, string, string, number | null, string | null, string | null][] = [
    // name, reason, stage, exit code, verdict, log
    ["stage_failed", "tex_stage_failed", "3 tables", 3, null, "work/tex_attempt/work/failed_stage.log"],
    ["build_failed", "tex_stage_failed", "1b build TeX", 3, null, "work/tex_attempt/build/l1.log"],
    ["verdict_fail", "tex_verdict", "6 validate", 1, "FAIL", "work/tex_attempt/out/validation_report.md"],
    ["pass_but_exit_1", "tex_verdict", "6 validate", 1, "PASS", "work/tex_attempt/out/validation_report.md"],
    ["no_report", "tex_verdict", "6 validate", 0, "MISSING", null],
  ];
  for (const [name, reason, stage, exit, verdict, log] of cases) {
    const r = o[name]!;
    assert.equal(r.error, null, name);
    assert.equal(r.summary!.route, "pdf", name);
    assert.equal(r.summary!.route_reason, reason, name);
    assert.equal(r.summary!.fallback_from_tex, true, name);
    const a = r.summary!.tex_attempt!;
    assert.deepEqual([a.stage, a.exit_code, a.verdict, a.log, a.budget_s], [stage, exit, verdict, log, o.tex_budget_s], name);
    // the bundle is the PDF route's, with the PDF route's verdict
    assert.equal(r.summary!.verdict, "PASS", name);
    assert.deepEqual(stems(under(r.files, "out")), PDF_FILES, name);
    assert.deepEqual(r.route_json, { route: "pdf", route_reason: reason, fallback_from_tex: true, tex_attempt: a }, name);
    assert.equal(r.tex_fallback!.reason, reason, name);
    assert.equal(r.tex_fallback!.stage, stage, name);
  }
  assert.equal(o.stage_failed!.tex_fallback!.why, "TeX stage '3 tables' failed (exit 3)");
  assert.equal(o.verdict_fail!.tex_fallback!.why, "the TeX route's verdict was FAIL and validate exited 1");
  assert.deepEqual(o.verdict_fail!.summary!.tex_attempt!.failures, ["unaccounted text"]);
});

test("the fallback line in the record and the PDF route's report is made of stage names, numbers and verdict words only", skip, () => {
  const o = results();
  const r = o.odd_verdict!;
  assert.equal(r.summary!.tex_attempt!.verdict, "UNKNOWN");
  assert.equal(r.tex_fallback!.why, "the TeX route's verdict was UNKNOWN and validate exited 1");
  assert.doesNotMatch(JSON.stringify([r.route_json, r.tex_fallback]), /AGENTTEXT/);
  const stage = "'(?:1b build TeX|2 prepare TeX|3 tables|4 chart points|4b raster charts|4c chart readings|5 assemble|6 validate)'";
  const shapes = [
    new RegExp(`^TeX stage ${stage} failed \\(exit -?\\d+\\)$`),
    new RegExp(`^the TeX route ran past its [\\d.e+-]+ s budget during stage ${stage}$`),
    /^the TeX route's verdict was (?:PASS|FAIL|MISSING|UNKNOWN)(?: and validate exited -?\d+)?$/,
  ];
  const whys = Object.values(o as unknown as Record<string, Partial<Run>>).flatMap((v) => (v.tex_fallback ? [v.tex_fallback.why] : []));
  assert.ok(whys.length >= 8, String(whys.length));
  for (const w of whys) assert.ok(shapes.some((re) => re.test(w)), w);
  // validate.py writes that line, from tex_fallback.json, in both places it reports the route
  const v = readFileSync(join(HARNESS, "validate.py"), "utf8");
  assert.equal([...v.matchAll(/_fbd\.get\("why"\)/g)].length, 2);
});

test("after a fallback the TeX attempt is in work/tex_attempt/ (build/'s logs only), and nothing of it is elsewhere", skip, () => {
  const r = results().stage_failed!;
  assert.deepEqual(stems(under(r.files, "work/tex_attempt/out")), ["tex_1b", "tex_2", "tex_3"]);
  // the TeX tree and the compiled PDF are not kept
  assert.deepEqual(under(r.files, "work/tex_attempt/build"), ["l1.log"]);
  assert.ok(under(r.files, "work/tex_attempt/work").includes("failed_stage.log"));
  assert.deepEqual(stems(under(r.files, "work").filter((f) => !f.startsWith("tex_attempt/"))), PDF_FILES);
  assert.ok(!r.files.some((f) => f.startsWith("build/")), "the PDF route writes no build/, and the TeX one moved");
});

test("in the extraction jail's shape (the paper folder read-only, out/ work/ build/ writable inside only) a run empties the three, falls back and passes", skip, (t) => {
  const o = results();
  if (!o.jail_fallback) return t.skip("running as root, which ignores the folder's mode");
  const f = o.jail_fallback!;
  assert.equal(f.error, null);
  assert.deepEqual([f.summary!.route, f.summary!.route_reason], ["pdf", "tex_stage_failed"]);
  assert.deepEqual(stems(under(f.files, "work/tex_attempt/out")), ["tex_1b", "tex_2", "tex_3"]);
  assert.deepEqual(under(f.files, "work/tex_attempt/build"), ["l1.log"]);
  assert.deepEqual(stems(under(f.files, "out")), PDF_FILES);
  const p = o.jail_tex_passed!;
  assert.equal(p.error, null);
  assert.equal(p.summary!.route_reason, "tex_passed");
  for (const r of [f, p]) assert.ok(!r.files.some((x) => x.includes("stale.txt")), r.files.join(" "));
});

test("the budget stops the TeX stage and everything it started, even a process that ignores SIGTERM, and the PDF route takes over", skip, () => {
  const o = results();
  for (const name of ["over_budget", "over_budget_term_ignored"]) {
    const r = o[name]!;
    assert.equal(r.summary!.route, "pdf", name);
    assert.equal(r.summary!.route_reason, "tex_over_budget", name);
    const a = r.summary!.tex_attempt!;
    assert.equal(a.stage, "4b raster charts", name);
    assert.equal(a.budget_s, 4, name);
    assert.equal(a.deadline_s, 4, name);
    assert.ok(a.seconds >= 4 && a.seconds < 4 + 2 * 1 + 2, `${name}: ${a.seconds} s`);
    assert.deepEqual(r.gone, { stage: true, grandchild: true }, name);
    assert.deepEqual(stems(under(r.files, "out")), PDF_FILES, name);
    assert.equal(r.tex_fallback!.why, "the TeX route ran past its 4 s budget during stage '4b raster charts'", name);
  }
  // the stage and its grandchild hold the captured pipes; the run still ends at the budget plus the grace periods
  assert.ok(o.over_budget!.seconds < 4 + 2 * 1 + 4, String(o.over_budget!.seconds));
  assert.ok(o.over_budget_term_ignored!.seconds < 4 + 2 * 1 + 4, String(o.over_budget_term_ignored!.seconds));
});

test("a slow fetch uses up the run's limit too: the TeX route gets only what is left of it, whatever its own budget", skip, () => {
  const r = results().slow_fetch!;
  assert.equal(r.error, null);
  assert.deepEqual([r.summary!.route, r.summary!.route_reason], ["pdf", "tex_over_budget"]);
  const a = r.summary!.tex_attempt!;
  assert.equal(a.budget_s, 100);
  // the limit leaves 9 s from the run's start, and fetch took 4 of them
  assert.ok(a.deadline_s! > 4 && a.deadline_s! <= 5, String(a.deadline_s));
  assert.equal(a.stage, "4b raster charts");
  assert.deepEqual(r.gone, { stage: true, grandchild: true });
  assert.equal(r.tex_fallback!.why, `the TeX route ran past its ${a.deadline_s} s budget during stage '4b raster charts'`);
  assert.ok(r.seconds < 9 + 2 * 1 + 4, String(r.seconds));
});

test("--route pdf, a paper without TeX source, and --route tex each run one route, and say why", skip, () => {
  const o = results();
  assert.deepEqual([o.forced_pdf!.summary!.route, o.forced_pdf!.summary!.route_reason, o.forced_pdf!.summary!.tex_attempt], ["pdf", "route_forced_pdf", null]);
  assert.deepEqual([o.no_source!.summary!.route, o.no_source!.summary!.route_reason, o.no_source!.summary!.tex_attempt], ["pdf", "no_tex_source", null]);
  for (const name of ["forced_pdf", "no_source"]) assert.deepEqual(stems(under(o[name]!.files, "out")), PDF_FILES, name);
  // --route tex keeps the TeX bundle whatever its verdict, has no budget, and stops at a failed stage
  const t = o.forced_tex_fail!.summary!;
  assert.deepEqual([t.route, t.route_reason, t.fallback_from_tex, t.verdict, t.exit_code, t.tex_attempt!.budget_s, t.tex_attempt!.deadline_s], ["tex", "route_forced_tex", false, "FAIL", 1, null, null]);
  assert.equal(o.forced_tex_no_budget!.summary!.route_reason, "route_forced_tex");
  assert.equal(o.forced_tex_stage!.summary, null);
  assert.equal(o.forced_tex_stage!.error, "stage '3 tables' failed (exit 3)");
});

test("an explicit --route wins over PAPER_ROUTE from the environment, which applies only when no route is given", skip, () => {
  const o = results();
  assert.equal(o.env_tex!.summary!.route_reason, "route_forced_tex");
  assert.equal(o.env_tex_explicit_auto!.summary!.route, "pdf");
  assert.equal(o.env_tex_explicit_auto!.summary!.route_reason, "tex_verdict");
});

test("a PDF-route stage that fails after a fallback stops the run", skip, () => {
  const r = results().fallback_stage_fails!;
  assert.equal(r.summary, null);
  assert.equal(r.error, "fallback stage '2 PDF route' failed (exit 3)");
});

test("a link or a special file anywhere under agent/ stops the run before any stage starts, on either route", skip, () => {
  // validate.py and meaning.py read agent/ files directly; the check in cli.py runs before the first stage
  const o = results();
  const stops = {
    agent_file_link: "agent/figures/fig1.md is a symbolic link",
    agent_file_link_pdf: "agent/figures/fig1.md is a symbolic link",
    agent_folder_link: "agent/data is a symbolic link",
    agent_fifo: "agent/claims.json is neither a regular file nor a folder",
    agent_is_link: "agent is a symbolic link",
  };
  for (const [name, why] of Object.entries(stops)) {
    const r = o[name]!;
    assert.equal(r.summary, null, name);
    assert.equal(r.error, why, name);
    assert.deepEqual(r.files.filter((f) => !f.startsWith("agent/")), [], name);
    assert.deepEqual(r.gone, {}, `${name}: no stage started`);
    assert.equal(r.outside_in_bundle, false, name);
  }
});

test("each run in a folder starts from raw/ and agent/ only, on either route, and leaves the folder's other files alone", skip, () => {
  const o = results();
  // a fallback, then a TeX run that passes, then a PDF run, in one folder
  assert.equal(o.rerun_1_fallback!.summary!.route_reason, "tex_stage_failed");
  const tex = o.rerun_2_tex!;
  assert.equal(tex.summary!.route_reason, "tex_passed");
  assert.ok(!tex.files.some((f) => f.startsWith("work/tex_attempt/") || /pdf_/.test(f)), tex.files.join(" "));
  const pdf = o.rerun_3_pdf!;
  assert.ok(!pdf.files.some((f) => /tex_/.test(f) || f.startsWith("build/")), pdf.files.join(" "));
  assert.deepEqual(o.rerun_kept, { agent: true, scratch: true, symlink_target: true, raw: true });
});

test("run_until starts only what run() starts, and refuses to let the caller choose the process group", skip, () => {
  const u = results().until;
  assert.deepEqual(u.refused, [
    "a shell is not allowed",
    "executable= is not allowed",
    "preexec_fn= is not allowed",
    "start_new_session= is not allowed",
    "process_group= is not allowed",
    "not an allowed tool: 'sh'",
  ]);
  assert.deepEqual(u.finished, { returncode: 4, stdout: "out\n" });
});

test("run_until stops the whole process group at the deadline, after a program exits, and before its own process obeys SIGTERM", skip, () => {
  const u = results().until;
  assert.equal(u.deadline.raised, "TimeoutExpired");
  assert.ok(u.deadline.seconds >= 1 && u.deadline.seconds < 1 + 2 * 1 + 1.5, String(u.deadline.seconds));
  assert.deepEqual(u.deadline.gone, { stage: true, grandchild: true });
  assert.equal(u.left_behind.returncode, 0);
  assert.equal(u.left_behind.gone, true);
  assert.equal(u.parent_term.parent_returncode, -15);
  assert.deepEqual(u.parent_term.gone, { stage: true, grandchild: true });
});

test("cli.py starts stages under the TeX budget only through safe_exec.run_until", () => {
  const src = readFileSync(join(HARNESS, "cli.py"), "utf8");
  assert.match(src, /safe_exec\.run_until\(cmd, deadline, /);
  assert.match(src, /except safe_exec\.TimeoutExpired:\n\s+attempt\["stage"\], reason = label, "tex_over_budget"/);
  const se = readFileSync(join(HARNESS, "safe_exec.py"), "utf8");
  // both entry points go through the same checks
  assert.match(se, /def run\(cmd, \*\*kwargs\):\n(?:\s+""".*"""\n)?\s+cmd, kwargs = _checked\(cmd, kwargs\)\n\s+return subprocess\.run\(cmd, \*\*kwargs\)/);
  assert.match(se, /cmd, kwargs = _checked\(cmd, kwargs\)\n[\s\S]*?restore = _stop_group_first\(started, grace\)\n\s+try:\n\s+proc = started\["proc"\] = subprocess\.Popen\(cmd, start_new_session=True, \*\*kwargs\)/);
});

test("run as production starts it (no --json, output to a log file): over budget it falls back, and the log says why", skip, () => {
  const r = results().prod_over_budget;
  assert.equal(r.returncode, 0, r.log);
  assert.deepEqual([r.route_json?.route, r.route_json?.route_reason], ["pdf", "tex_over_budget"]);
  assert.deepEqual(r.gone, { stage: true, grandchild: true });
  assert.ok(r.seconds < 13, String(r.seconds));
  assert.match(r.log, /^WARNING: the TeX route ran past its 4 s budget during stage '4b raster charts'; falling back automatically to the PDF route$/m);
  assert.match(r.log, /route=pdf \(tex_over_budget\)/);
});

test("run as production starts it and stopped by SIGTERM (what timeout sends): the stage's group goes too, and the log keeps its lines", skip, () => {
  const r = results().prod_term;
  assert.equal(r.returncode, -15, r.log);
  assert.deepEqual(r.gone, { stage: true, grandchild: true });
  assert.match(r.log, /^== 4b raster charts$/m);
});

test("the default TeX budget is the harness time limit less the slowest PDF route, the stop time and a margin", () => {
  const cli = readFileSync(join(HARNESS, "cli.py"), "utf8");
  const num = (name: string) => Number(new RegExp(`^${name} = (\\d+)`, "m").exec(cli)?.[1]);
  const core = readFileSync(join(ROOT, "agent/lib/extract-core.ts"), "utf8");
  const limit = /HARNESS_TIME_LIMIT = "timeout -k \d+ (\d+)"/.exec(core)?.[1];
  // the extract tool's own limit on the run is the one the budget is cut from
  assert.equal(num("HARNESS_LIMIT_S"), Number(limit));
  const grace = Number(/^GRACE_S = ([\d.]+)/m.exec(readFileSync(join(HARNESS, "safe_exec.py"), "utf8"))?.[1]);
  assert.match(cli, /^STOP_S = 3 \* safe_exec\.GRACE_S$/m);
  assert.match(cli, /^TEX_BUDGET_S = float\(HARNESS_LIMIT_S - PDF_ROUTE_WORST_S - STOP_S - MARGIN_S\)$/m);
  // the slowest PDF route measured, doubled for the sandbox (implementation-notes.md, "The budget's sum")
  assert.equal(num("PDF_ROUTE_WORST_S"), 240);
  const budget = num("HARNESS_LIMIT_S") - num("PDF_ROUTE_WORST_S") - 3 * grace - num("MARGIN_S");
  assert.ok(budget > 0 && num("MARGIN_S") >= 30, String(budget));
  if (hasPython) assert.equal(results().tex_budget_s, budget);
});
