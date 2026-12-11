import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { hasPython, runPython } from "./support/python";

/**
 * `paper-extract run --route auto` runs the TeX route when the paper has TeX source and keeps its bundle only when the
 * route passes in time: every stage exits 0, validate exits 0 with verdict PASS, all within --tex-budget seconds.
 * Otherwise the TeX attempt's out/ and work/, and build/'s logs, move to work/tex_attempt/ and the PDF route makes the
 * bundle from raw/ alone. The run records which route made the bundle and why. The budget is enforced by safe_exec.run_until, which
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
  marker?: { content: { route: string; route_reason: string; fallback_from_tex: boolean; seconds_left: number }; last: boolean; tmp_left: boolean } | null;
  unchanged?: boolean;
};
type Drive = { returncode: number | string; seconds: number; log: string; route_json: Run["route_json"]; gone: Record<string, boolean> };
type Out = Record<string, Run> & {
  tex_budget_s: number;
  prod_over_budget: Drive;
  prod_term: Drive;
  rerun_kept: Record<string, boolean>;
  kept_tex_deadline_s: { inside: number; apart: number };
  stopped_reasons: string[];
  caller_fallback_reasons: string[];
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
    /^the TeX route's bundle did not pass validation$/, // --fallback-reason tex_verdict: the caller holds the verdict
  ];
  const whys = Object.values(o as unknown as Record<string, Partial<Run>>).flatMap((v) => (v.tex_fallback ? [v.tex_fallback.why] : []));
  assert.ok(whys.length >= 8, String(whys.length));
  for (const w of whys) assert.ok(shapes.some((re) => re.test(w)), w);
  // validate.py writes that line, from tex_fallback.json, in both places it reports the route, and assemble_pdf.py into
  // the bundle's route line ("Extracted by the PDF route: <why>, so every word below ...")
  const v = readFileSync(join(HARNESS, "validate.py"), "utf8");
  assert.equal([...v.matchAll(/_fbd\.get\("why"\)/g)].length, 2);
  const a = readFileSync(join(HARNESS, "assemble_pdf.py"), "utf8");
  assert.equal([...a.matchAll(/json\.loads\(\(W \/ "tex_fallback\.json"\)\.read_text\(\)\)\.get\("why"\)/g)].length, 1);
  assert.match(a, /else _fallback_why\(\) or "the PDF route was requested \(PAPER_ROUTE=pdf\)"\)/);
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
  // --route tex keeps the TeX bundle whatever its verdict, has no budget (only the run's own deadline), and stops at a
  // failed stage
  const t = o.forced_tex_fail!.summary!;
  assert.deepEqual([t.route, t.route_reason, t.fallback_from_tex, t.verdict, t.exit_code, t.tex_attempt!.budget_s], ["tex", "route_forced_tex", false, "FAIL", 1, null]);
  const inside = o.kept_tex_deadline_s.inside;
  assert.ok(t.tex_attempt!.deadline_s! > inside - 5 && t.tex_attempt!.deadline_s! <= inside, String(t.tex_attempt!.deadline_s));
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
    // auto refuses any agent/ first
    agent_file_link_auto: "auto chooses the route without agent files; pass --route tex|pdf",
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
  // a fallback under auto (agent/ empty), then, with an agent file, a TeX run and a PDF run, in one folder
  assert.equal(o.rerun_1_fallback!.summary!.route_reason, "tex_stage_failed");
  const tex = o.rerun_2_tex!;
  assert.equal(tex.summary!.route_reason, "route_forced_tex");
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
  // past the deadline a kept TeX route (no budget) ends the run; under auto the PDF route takes over
  assert.match(src, /except safe_exec\.TimeoutExpired:\n\s+if budget is None:\n\s+raise SystemExit\(f"the TeX route ran past its \{attempt\[.deadline_s.\]:g\} s deadline during stage \{label!r\}"\)\n\s+attempt\["stage"\], reason = label, "tex_over_budget"/);
  // every TeX stage has a deadline, kept route or not
  assert.match(src, /^    deadline = _tex_deadline\(started, t0, budget, validate_apart=not validate\)$/m);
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
  // the slowest PDF extraction and validate measured, each doubled for the sandbox (implementation-notes.md, "The
  // budget's sum")
  assert.match(cli, /^PDF_ROUTE_WORST_S = PDF_EXTRACT_WORST_S \+ PDF_VALIDATE_WORST_S$/m);
  assert.deepEqual([num("PDF_EXTRACT_WORST_S"), num("PDF_VALIDATE_WORST_S")], [220, 20]);
  const budget = num("HARNESS_LIMIT_S") - num("PDF_EXTRACT_WORST_S") - num("PDF_VALIDATE_WORST_S") - 3 * grace - num("MARGIN_S");
  assert.ok(budget > 0 && num("MARGIN_S") >= 30, String(budget));
  if (hasPython) assert.equal(results().tex_budget_s, budget);
});

/**
 * `run --stop-before-validate` (validate then runs in its own jail; agent/lib/route-plan.ts decides what follows): every
 * stage but validate runs, on whichever route makes the bundle, and work/stopped_before_validate.json is the last
 * thing the run writes. `--fallback-reason tex_verdict` is the caller's one fallback, after the TeX bundle did not pass.
 */
const STOPPED: [string, string, string, boolean][] = [
  ["stop_tex", "tex", "tex_built", false],
  ["stop_stage_failed", "pdf", "tex_stage_failed", true],
  ["stop_over_budget", "pdf", "tex_over_budget", true],
  ["stop_no_source", "pdf", "no_tex_source", false],
  ["stop_forced_pdf", "pdf", "route_forced_pdf", false],
  ["stop_forced_tex", "tex", "route_forced_tex", false],
];

test("--stop-before-validate runs every stage but validate, on whichever route makes the bundle, and writes its marker last", skip, () => {
  const o = results();
  for (const [name, route, reason, fallback] of STOPPED) {
    const r = o[name]!;
    assert.equal(r.error, null, name);
    assert.deepEqual([r.summary!.route, r.summary!.route_reason, r.summary!.fallback_from_tex], [route, reason, fallback], name);
    assert.deepEqual([r.route_json!.route, r.route_json!.route_reason], [route, reason], name);
    // no validate ran: no stand-in validate file, no report, nothing in check/
    assert.deepEqual(r.files.filter((f) => /_6\.txt$/.test(f) || f.endsWith("validation_report.md") || f.startsWith("check/")), [], name);
    const m = r.marker!;
    assert.deepEqual([m.content.route, m.content.route_reason, m.content.fallback_from_tex], [route, reason, fallback], name);
    assert.ok(m.last && !m.tmp_left, name);
    assert.ok(m.content.seconds_left > 0 && m.content.seconds_left <= 600, name);
    assert.ok(o.stopped_reasons.includes(reason), name);
  }
  // a PDF stage that fails after the TeX route fell back ends the run with no marker
  assert.match(o.stop_pdf_fails!.error ?? "", /fallback stage '2 PDF route' failed/);
  assert.equal(o.stop_pdf_fails!.marker, null);
});

test("with validate run apart, the TeX route's stages stop TEX_VALIDATE_WORST_S and four jail starts sooner, and an explicit budget below that stands", skip, () => {
  const o = results();
  const cli = readFileSync(join(HARNESS, "cli.py"), "utf8");
  const reserve = Number(/^TEX_VALIDATE_WORST_S = (\d+)/m.exec(cli)?.[1])
    + Number(/^JAIL_STARTS = (\d+)/m.exec(cli)?.[1]) * Number(/^JAIL_START_S = ([\d.]+)/m.exec(cli)?.[1]);
  assert.ok(reserve >= 2 * 17.6, String(reserve)); // twice the slowest TeX validate measured
  assert.equal(o.auto_deadline!.summary!.tex_attempt!.deadline_s, o.tex_budget_s);
  assert.equal(o.stop_tex!.summary!.tex_attempt!.deadline_s, o.tex_budget_s - reserve);
  assert.equal(o.stop_over_budget!.summary!.tex_attempt!.deadline_s, 4);
});

test("run exits 3 only when it stopped before validate as asked, with the marker written; otherwise 0, 1 or 2", skip, () => {
  const o = results() as unknown as Record<string, Drive>;
  const seen = (k: string) => [o[k]!.returncode, o[k]!.route_json?.route_reason ?? null];
  assert.deepEqual(seen("exit_stopped"), [3, "tex_built"]);
  assert.match(o.exit_stopped!.log, /Summary: stopped before validate \| route=tex \(tex_built\)/);
  assert.deepEqual(seen("exit_stopped_fallback"), [3, "tex_stage_failed"]);
  assert.deepEqual(seen("exit_stopped_pdf_fails"), [1, null]);
  assert.deepEqual(seen("exit_reason_unknown"), [2, null]);
  assert.deepEqual(seen("exit_reason_no_bundle"), [1, null]);
  assert.deepEqual(seen("exit_pass"), [0, "tex_passed"]);
  assert.deepEqual(seen("exit_fail"), [1, "tex_verdict"]);
});

test("--fallback-reason tex_verdict sets the stopped TeX bundle aside, says why, and the PDF route makes the bundle", skip, () => {
  const o = results();
  const f = o.caller_fallback!;
  assert.equal(o.caller_first!.summary!.route_reason, "tex_built");
  assert.equal(f.error, null);
  assert.deepEqual([f.summary!.route, f.summary!.route_reason, f.summary!.fallback_from_tex], ["pdf", "tex_verdict", true]);
  assert.deepEqual([f.summary!.tex_attempt!.stage, f.summary!.tex_attempt!.verdict], ["6 validate", null]);
  assert.deepEqual(stems(under(f.files, "work/tex_attempt/out")), ["tex_1b", "tex_2", "tex_3", "tex_4", "tex_4b", "tex_4c", "tex_5"]);
  // the TeX run's own record and marker go aside with it
  assert.ok(["route.json", "stopped_before_validate.json"].every((x) => under(f.files, "work/tex_attempt/work").includes(x)));
  assert.deepEqual(stems(under(f.files, "out")), PDF_FILES.filter((x) => x !== "pdf_6"));
  assert.deepEqual(f.tex_fallback, { stage: "6 validate", exit_code: null, log: "the TeX bundle's validation report", reason: "tex_verdict",
    why: "the TeX route's bundle did not pass validation" });
  assert.deepEqual(f.marker!.content.route_reason, "tex_verdict");
  assert.ok(f.marker!.last);
  assert.deepEqual(o.caller_fallback_reasons, ["tex_verdict"]);
});

test("--fallback-reason is refused, and the folder left as it was, unless a stopped run left a TeX bundle there and the call is --route pdf --stop-before-validate", skip, () => {
  const o = results();
  const cases: [string, RegExp][] = [
    ["caller_refused_no_stop", /needs --route pdf and --stop-before-validate/],
    ["caller_refused_auto", /needs --route pdf and --stop-before-validate/],
    ["caller_refused_reason", /needs --route pdf and --stop-before-validate, and one of tex_verdict/],
    ["caller_refused_again", /is not a TeX bundle stopped before validate/],
    ["caller_refused_fresh", /no TeX bundle stopped before validate/],
    ["caller_refused_pdf_bundle", /is not a TeX bundle stopped before validate/],
    ["caller_refused_mismatch", /is not a TeX bundle stopped before validate/],
  ];
  for (const [name, why] of cases) {
    const r = o[name]!;
    assert.match(r.error ?? "", why, name);
    assert.equal(r.summary, null, name);
    assert.equal(r.unchanged, true, name);
  }
});

/**
 * The route is decided once per extraction, by its first run under auto, before any agent file exists. Every later
 * run is given the kept route (--route tex|pdf), which never falls back: not on a verdict, a stage that fails or the
 * time. Nothing in work/, out/ or agent/ chooses the route.
 */
const AUTO_AGENT = "auto chooses the route without agent files; pass --route tex|pdf";
const NO_SOURCE = "--route tex needs the paper's TeX source in raw/src, and this paper has none";

test("auto with anything in agent/ is refused before any stage, and the folder is left as it was", skip, () => {
  const o = results();
  for (const name of ["auto_agent", "auto_agent_explicit", "auto_agent_stopped", "auto_agent_is_file", "auto_agent_empty_folder"]) {
    const r = o[name]!;
    assert.deepEqual([r.summary, r.error, r.unchanged, r.gone], [null, AUTO_AGENT, true, {}], name);
  }
  // an empty agent/, as the extraction jail stages it for an extraction's first run, is no agent file
  assert.equal(o.auto_agent_empty!.summary!.route_reason, "tex_passed");
  assert.equal(o.stop_auto_agent_empty!.summary!.route_reason, "tex_built");
  const d = results() as unknown as Record<string, Drive>;
  assert.equal(d.exit_auto_agent!.returncode, 1);
  assert.match(d.exit_auto_agent!.log, /auto chooses the route without agent files; pass --route tex\|pdf/);
  assert.equal(d.exit_auto_agent!.route_json, null);
});

test("--route tex without TeX source is refused, never run on the PDF route", skip, () => {
  const o = results();
  for (const name of ["tex_no_source", "stop_tex_no_source", "tex_source_marked_absent"]) {
    const r = o[name]!;
    assert.deepEqual([r.summary, r.error, r.unchanged, r.gone], [null, NO_SOURCE, true, {}], name);
  }
  // auto takes fetch's word that there is no source
  assert.deepEqual([o.auto_source_marked_absent!.summary!.route, o.auto_source_marked_absent!.summary!.route_reason], ["pdf", "no_tex_source"]);
});

test("a kept route with an agent file that fails a check stays on that route and FAILs, naming the check", skip, () => {
  const o = results();
  const check = ["agent text: numbers not in the paper"];
  const tex = o.kept_tex_agent_fail!;
  assert.deepEqual([tex.summary!.route, tex.summary!.route_reason, tex.summary!.fallback_from_tex, tex.summary!.verdict, tex.summary!.exit_code],
    ["tex", "route_forced_tex", false, "FAIL", 1]);
  assert.deepEqual(tex.summary!.tex_attempt!.failures, check);
  assert.deepEqual(stems(under(tex.files, "out")).filter((f) => f.startsWith("pdf_")), []);
  assert.equal(tex.tex_fallback, null);
  // the same paper with an agent file that passes: the verdict is the agent files'
  assert.deepEqual([o.kept_tex_agent_pass!.summary!.verdict, o.kept_tex_agent_pass!.summary!.route_reason], ["PASS", "route_forced_tex"]);
  const pdf = o.kept_pdf_agent_fail!;
  assert.deepEqual([pdf.summary!.route, pdf.summary!.route_reason, pdf.summary!.verdict, pdf.summary!.exit_code], ["pdf", "route_forced_pdf", "FAIL", 1]);
  assert.deepEqual(stems(under(pdf.files, "out")).filter((f) => f.startsWith("tex_")), []);
  // with validate apart, the kept TeX route stops before validate as route_forced_tex, never tex_built
  const s = o.stop_kept_tex_agent!;
  assert.deepEqual([s.summary!.route, s.summary!.route_reason, s.marker!.content.route_reason], ["tex", "route_forced_tex", "route_forced_tex"]);
  const d = results() as unknown as Record<string, Drive>;
  assert.equal(d.exit_kept_tex_fail!.returncode, 1);
  assert.deepEqual([d.exit_kept_tex_fail!.route_json!.route, d.exit_kept_tex_fail!.route_json!.route_reason], ["tex", "route_forced_tex"]);
});

test("a kept TeX route whose stage fails, or that reaches the run's own deadline, stops the run with no PDF route", skip, () => {
  const o = results();
  const stage = o.kept_tex_stage_fails!;
  assert.deepEqual([stage.summary, stage.error], [null, "stage '3 tables' failed (exit 3)"]);
  assert.deepEqual(stems(under(stage.files, "out")).filter((f) => f.startsWith("pdf_")), []);
  for (const name of ["kept_tex_deadline", "stop_kept_tex_deadline"]) {
    const r = o[name]!;
    assert.equal(r.summary, null, name);
    assert.match(r.error ?? "", /^the TeX route ran past its [\d.]+ s deadline during stage '4b raster charts'$/, name);
    const secs = Number(/its ([\d.]+) s/.exec(r.error!)![1]);
    assert.ok(secs > 2 && secs <= 4, `${name}: ${secs}`);
    assert.ok(r.seconds < 20, `${name}: ${r.seconds} s`);
    assert.deepEqual(r.gone, { stage: true, grandchild: true }, name);
    assert.deepEqual(r.files.filter((f) => /pdf_/.test(f) || f.startsWith("work/tex_attempt/")), [], name);
    assert.equal(r.marker, null, name);
  }
  // the deadline: 600 s less the margin and what follows a kept TeX route (implementation-notes.md)
  assert.deepEqual(o.kept_tex_deadline_s, { inside: 525, apart: 499 });
  const a = o.stop_forced_tex!.summary!.tex_attempt!.deadline_s!;
  assert.ok(a > 499 - 5 && a <= 499, String(a));
});

test("nothing in work/, out/ or agent/ chooses the route: a run takes the route it is given, or auto decides afresh", skip, () => {
  const o = results();
  // an earlier record, marker and report that say PDF, and an agent file naming PDF: --route tex runs TeX
  const t = o.seeded_kept_tex!;
  assert.deepEqual([t.summary!.route, t.summary!.route_reason, t.summary!.verdict], ["tex", "route_forced_tex", "PASS"]);
  assert.deepEqual(stems(under(t.files, "out")).filter((f) => f.startsWith("pdf_")), []);
  // ones that say TeX: --route pdf runs PDF
  const p = o.seeded_kept_pdf!;
  assert.deepEqual([p.summary!.route, p.summary!.route_reason, p.marker!.content.route], ["pdf", "route_forced_pdf", "pdf"]);
  // ones that say TeX passed, with agent/ empty: auto runs TeX again, which fails, and falls back
  const a = o.seeded_auto!;
  assert.deepEqual([a.summary!.route, a.summary!.route_reason], ["pdf", "tex_stage_failed"]);
  // run_pipeline's route comes from its argument or PAPER_ROUTE only. cli.py reads a run's record and marker in one place:
  // _stopped_tex_attempt, for --fallback-reason, which only runs under --route pdf
  const cli = readFileSync(join(HARNESS, "cli.py"), "utf8");
  assert.equal([...cli.matchAll(/^\s+mode = /gm)].length, 1);
  assert.match(cli, /^    mode = route or \(env\.get\("PAPER_ROUTE"\) if env\.get\("PAPER_ROUTE"\) in \("pdf", "tex"\) else "auto"\)$/m);
  const reads = [...cli.matchAll(/\(P \/ "work\/route\.json"\)\.read_text\(\)|\(P \/ STOP_MARKER\)\.read_text\(\)/g)].length;
  assert.equal(reads, 2);
  assert.match(cli, /    if fallback_reason is not None:\n        prior = _stopped_tex_attempt\(P\)/);
});
