import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { hasPython, runPython } from "./support/python";

/**
 * `paper-extract run --route tex|pdf` runs exactly the route it is told and never falls back: the caller
 * (agent/lib/route-plan.ts) chooses the route, the reason and the time limit. A TeX stage that fails ends the run with
 * exit 1. The record (work/route.json, the marker, the summary) holds only what the run was told. These cases replace
 * every stage with a scripted stand-in (test/support/tex-fallback.py) started through safe_exec like the real ones.
 */
const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const VENDOR = join(ROOT, "agent/subagents/extractor/sandbox/workspace/paper_extract");
const HARNESS = join(VENDOR, "harness");

type Record_ = { route: string; route_reason: string | null; fallback_from_tex: boolean };
type Summary = Record_ & { exit_code: number | null; verdict: string };
type Run = {
  summary: Summary | null;
  error: string | null;
  seconds: number;
  files: string[];
  outside_in_bundle?: boolean;
  route_json: Record_ | null;
  env: Record<string, { PAPER_ROUTE: string | null; PAPER_ROUTE_REASON: string | null }>;
  gone: Record<string, boolean>;
  outside: string[];
  kept: string | null;
  target: string | null;
  real_dirs: Record<string, boolean>;
  leftovers: string[];
  record_is_file: Record<string, boolean>;
  tmp_left: boolean;
  marker?: { content: Record_; last: boolean; tmp_left: boolean } | null;
};
type Drive = { returncode: number | string; seconds: number; log: string; route_json: Run["route_json"]; gone: Record<string, boolean> };
type Out = Record<string, Run> & {
  pdf_reasons: string[];
  fallback_reasons: string[];
  rerun_kept: Record<string, boolean>;
  until: {
    refused: (string | null)[];
    finished: { returncode: number; stdout: string };
    left_behind: { returncode: number; seconds: number; gone: boolean };
    deadline: { raised: string | null; seconds: number; gone: Record<string, boolean> };
    grace: { raised: string | null; seconds: number; ready: boolean; term: string | null };
    parent_term: { parent_returncode: number | string; gone: Record<string, boolean> };
  };
} & Record<string, Drive>;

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
const TEX_FILES = ["tex_1b", "tex_2", "tex_3", "tex_4", "tex_4b", "tex_4c", "tex_5", "tex_6"];
const under = (files: string[], dir: string) => files.filter((f) => f.startsWith(`${dir}/`)).map((f) => f.slice(dir.length + 1));
const stems = (files: string[]) => files.filter((f) => f.endsWith(".txt")).map((f) => f.replace(/\.txt$/, ""));
const reasons = ["route_forced_pdf", "no_tex_source", "tex_stage_failed", "tex_over_budget", "tex_verdict"];

test("--route tex runs the TeX route only, records what it was told, and keeps the bundle whatever its verdict", skip, () => {
  const o = results();
  for (const [name, verdict, code] of [["tex_passed", "PASS", 0], ["tex_fail_verdict", "FAIL", 1]] as const) {
    const r = o[name]!;
    assert.deepEqual([r.summary!.route, r.summary!.route_reason, r.summary!.fallback_from_tex, r.summary!.verdict, r.summary!.exit_code], ["tex", null, false, verdict, code], name);
    assert.deepEqual(r.route_json, { route: "tex", route_reason: null, fallback_from_tex: false }, name);
    assert.deepEqual(stems(under(r.files, "out")), TEX_FILES, name);
    assert.ok(!r.files.some((f) => f.includes("pdf_") || f.includes("tex_attempt") || f.includes("tex_fallback")), name);
  }
});

test("a failed TeX stage ends the run: no PDF route, no fallback record", skip, () => {
  for (const name of ["tex_stage", "tex_build_stage"]) {
    const r = results()[name]!;
    assert.equal(r.summary, null, name);
    assert.match(r.error!, /^stage '(?:3 tables|1b build TeX)' failed \(exit 3\)$/, name);
    assert.ok(!r.files.some((f) => f.includes("pdf_") || f.includes("tex_fallback") || f.includes("route.json")), name);
  }
  const d = results();
  assert.equal(d.exit_tex_stage_fails!.returncode, 1);
  assert.equal(d.exit_pdf_stage_fails!.returncode, 1);
});

test("--route pdf with each reason records that reason, and says so to every stage; the default is route_forced_pdf", skip, () => {
  const o = results();
  assert.deepEqual(o.pdf_reasons, reasons);
  assert.deepEqual(o.fallback_reasons, ["tex_stage_failed", "tex_over_budget", "tex_verdict"]);
  for (const reason of reasons) {
    const r = o[`pdf_reason_${reason}`]!;
    const fb = o.fallback_reasons.includes(reason);
    assert.deepEqual(r.route_json, { route: "pdf", route_reason: reason, fallback_from_tex: fb }, reason);
    assert.deepEqual([r.summary!.route, r.summary!.route_reason, r.summary!.fallback_from_tex], ["pdf", reason, fb], reason);
    assert.deepEqual(stems(under(r.files, "out")), PDF_FILES, reason);
    assert.deepEqual(Object.keys(r.env).length, PDF_FILES.length, reason);
    for (const e of Object.values(r.env)) assert.deepEqual(e, { PAPER_ROUTE: "pdf", PAPER_ROUTE_REASON: reason }, reason);
  }
  for (const name of ["pdf_default", "pdf_source_present", "env_tex_explicit_pdf", "env_auto"]) {
    assert.deepEqual(results()[name]!.route_json, { route: "pdf", route_reason: "route_forced_pdf", fallback_from_tex: false }, name);
  }
  assert.deepEqual(o.pdf_no_source!.route_json, { route: "pdf", route_reason: "no_tex_source", fallback_from_tex: false });
});

test("a TeX stage is told PAPER_ROUTE=tex and no reason", skip, () => {
  const r = results().tex_passed!;
  assert.equal(Object.keys(r.env).length, TEX_FILES.length);
  for (const e of Object.values(r.env)) assert.deepEqual(e, { PAPER_ROUTE: "tex", PAPER_ROUTE_REASON: null });
});

test("--route-reason with --route tex, an unknown reason, and --route auto are each refused, and nothing runs", skip, () => {
  const o = results();
  for (const name of ["reason_with_tex", "reason_unknown"]) {
    assert.equal(o[name]!.summary, null, name);
    assert.match(o[name]!.error!, /^--route-reason needs --route pdf and one of route_forced_pdf, /, name);
    assert.deepEqual(o[name]!.files, [], name);
  }
  // with no --route the route is pdf, so a reason is fine there
  assert.deepEqual(o.reason_no_route!.route_json, { route: "pdf", route_reason: "tex_verdict", fallback_from_tex: true });
  assert.equal(o.auto_refused!.summary, null);
  assert.equal(o.auto_refused!.error, "--route must be pdf or tex");
  assert.deepEqual(o.auto_refused!.files, []);
  // as production starts it: argparse refuses these (exit 2), run_pipeline's own checks give exit 1
  assert.equal(o.exit_auto!.returncode, 2, o.exit_auto!.log);
  assert.equal(o.exit_reason_unknown!.returncode, 2, o.exit_reason_unknown!.log);
  assert.equal(o.exit_reason_tex!.returncode, 1, o.exit_reason_tex!.log);
  assert.match(o.exit_reason_tex!.log, /--route-reason needs --route pdf/);
});

test("--route tex never becomes the PDF route: without TeX source it is refused", skip, () => {
  const o = results();
  for (const name of ["tex_no_source", "tex_source_marked_absent"]) {
    assert.equal(o[name]!.summary, null, name);
    assert.equal(o[name]!.error, "--route tex needs the paper's TeX source in raw/src, and this paper has none", name);
    assert.deepEqual(o[name]!.files, [], name);
  }
});

test("an explicit --route wins over PAPER_ROUTE from the environment, which applies only when no route is given", skip, () => {
  const o = results();
  assert.deepEqual([o.env_tex!.summary!.route, o.env_tex!.summary!.route_reason], ["tex", null]);
  assert.equal(o.env_tex_explicit_pdf!.summary!.route, "pdf");
  assert.equal(o.env_auto!.summary!.route, "pdf");
});

test("a PDF-route stage that fails stops the run", skip, () => {
  const r = results().pdf_stage_fails!;
  assert.equal(r.summary, null);
  assert.equal(r.error, "stage '2 PDF route' failed (exit 3)");
});

test("--stop-before-validate: every stage but validate, the marker last, exit 3; the marker holds only the record", skip, () => {
  const o = results();
  for (const [name, route, reason] of [["stop_tex", "tex", null], ["stop_pdf", "pdf", "route_forced_pdf"]] as const) {
    const r = o[name]!;
    assert.deepEqual(r.marker, { content: { route, route_reason: reason, fallback_from_tex: false }, last: true, tmp_left: false }, name);
    assert.ok(!r.files.some((f) => /_6\.txt$/.test(f)), `${name}: validate did not run`);
  }
  for (const reason of reasons) {
    const m = o[`stop_pdf_${reason}`]!.marker!;
    assert.deepEqual(m.content, { route: "pdf", route_reason: reason, fallback_from_tex: o.fallback_reasons.includes(reason) }, reason);
    assert.equal(m.last, true, reason);
  }
  assert.equal(o.stop_tex_stage_failed!.marker, null);
  assert.equal(o.stop_pdf_fails!.marker, null);
  // production's exit codes
  assert.equal(o.exit_stopped_tex!.returncode, 3, o.exit_stopped_tex!.log);
  assert.equal(o.exit_stopped_pdf!.returncode, 3, o.exit_stopped_pdf!.log);
  assert.equal(o.exit_pass_tex!.returncode, 0, o.exit_pass_tex!.log);
  assert.equal(o.exit_pass_pdf!.returncode, 0, o.exit_pass_pdf!.log);
  assert.equal(o.exit_fail!.returncode, 1, o.exit_fail!.log);
  assert.match(o.exit_pass_tex!.log, /route=tex \|/);
  assert.match(o.exit_stopped_pdf!.log, /stopped before validate \| route=pdf \(route_forced_pdf\)/);
});

test("a PASS report from a validate that exits non-zero is exit 1, on either route", skip, () => {
  const o = results();
  for (const name of ["exit_pass_report_validate_fails", "exit_pass_report_validate_fails_tex"]) {
    assert.equal(o[name]!.returncode, 1, `${name}: ${o[name]!.log}`);
    assert.match(o[name]!.log, /Summary: PASS \|/, name);
  }
});

test("in the extraction jail's shape (the paper folder read-only, out/ work/ build/ writable inside only) a run empties the three and passes", skip, (t) => {
  const o = results();
  if (!o.jail_tex) return t.skip("running as root, which ignores the folder's mode");
  for (const name of ["jail_tex", "jail_pdf"]) {
    const r = o[name]!;
    assert.equal(r.error, null, name);
    assert.equal(r.summary!.verdict, "PASS", name);
    assert.ok(!r.files.some((x) => x.includes("stale.txt")), `${name}: ${r.files.join(" ")}`);
  }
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
  assert.equal(o.rerun_1_tex!.summary!.route, "tex");
  const tex = o.rerun_2_tex!;
  assert.ok(!tex.files.some((f) => /pdf_/.test(f)), tex.files.join(" "));
  const pdf = o.rerun_3_pdf!;
  assert.ok(!pdf.files.some((f) => /tex_/.test(f) || f.startsWith("build/")), pdf.files.join(" "));
  assert.deepEqual(o.rerun_kept, { agent: true, scratch: true, symlink_target: true, raw: true });
});

test("the clean slate removes a link, a file, a FIFO or a socket at or inside out/, work/ and build/, and never follows a link", skip, () => {
  const o = results();
  // a link to a folder outside: the folder is untouched, and the run writes a real folder in its place
  for (const [name, dir] of [["clean_out_link", "out"], ["clean_work_link", "work"], ["clean_build_link", "build"]] as const) {
    const r = o[name]!;
    assert.equal(r.error, null, name);
    assert.deepEqual([r.outside, r.kept], [["keep.txt"], "kept\n"], name);
    assert.equal(r.real_dirs[dir], dir !== "build", name);
    assert.deepEqual(r.leftovers, [], name);
  }
  assert.equal(o.clean_out_link!.real_dirs.out, true);
  assert.ok(o.clean_out_link!.files.includes("out/pdf_2.txt"));
  assert.ok(o.clean_work_link!.files.includes("work/route.json"));
  // a file where a folder belongs
  for (const name of ["clean_out_file", "clean_work_file"]) {
    const r = o[name]!;
    assert.equal(r.error, null, name);
    assert.deepEqual([r.real_dirs.out, r.real_dirs.work], [true, true], name);
    assert.deepEqual(stems(under(r.files, "out")), PDF_FILES, name);
  }
  // a FIFO or a socket inside: gone, and the run did not hang on it
  for (const name of ["clean_work_fifo", "clean_out_fifo", "clean_build_fifo", "clean_work_socket", "clean_inner_links"]) {
    const r = o[name]!;
    assert.equal(r.error, null, name);
    assert.deepEqual(r.leftovers, [], name);
    assert.equal(r.summary!.verdict, "PASS", name);
  }
  // links inside the three folders to a file and a folder outside: removed, the targets untouched
  assert.deepEqual([o.clean_inner_links!.outside, o.clean_inner_links!.kept], [["keep.txt"], "kept\n"]);
});

test("the record and the marker are written over a link or FIFO a stage planted at their paths, never through it", skip, () => {
  const o = results();
  for (const name of ["record_plant_links", "record_plant_fifo", "record_plant_links_stop", "record_plant_fifo_stop"]) {
    const r = o[name]!;
    assert.equal(r.error, null, name);
    assert.ok(r.target === null || r.target === "outside\n", `${name}: the file outside was written through`);
    assert.equal(r.record_is_file["work/route.json"], true, name);
    assert.deepEqual(r.route_json, { route: "pdf", route_reason: "route_forced_pdf", fallback_from_tex: false }, name);
    if (name.endsWith("_stop")) {
      assert.equal(r.tmp_left, false, name);
      assert.equal(r.record_is_file["work/stopped_before_validate.json"], true, name);
      assert.deepEqual(r.marker, { content: { route: "pdf", route_reason: "route_forced_pdf", fallback_from_tex: false }, last: true, tmp_left: false }, name);
    }
  }
});

test("a kept route reads agent files: a FAIL stays a FAIL on that route, and a failing stage stops the run", skip, () => {
  const o = results();
  assert.equal(o.kept_tex_agent_fail!.summary!.verdict, "FAIL");
  assert.equal(o.kept_tex_agent_fail!.summary!.route_reason, null);
  assert.equal(o.kept_tex_agent_pass!.summary!.verdict, "PASS");
  assert.deepEqual([o.kept_pdf_agent_fail!.summary!.verdict, o.kept_pdf_agent_fail!.summary!.route_reason], ["FAIL", "route_forced_pdf"]);
  assert.equal(o.kept_tex_stage_fails!.summary, null);
  assert.ok(!o.kept_tex_stage_fails!.files.some((f) => f.includes("pdf_")));
  assert.equal(o.exit_kept_tex_fail!.returncode, 1);
});

test("nothing in work/, out/ or agent/ chooses the route: the run does what it is told", skip, () => {
  const o = results();
  assert.deepEqual(o.seeded_tex!.route_json, { route: "tex", route_reason: null, fallback_from_tex: false });
  assert.deepEqual(o.seeded_pdf!.marker!.content, { route: "pdf", route_reason: "route_forced_pdf", fallback_from_tex: false });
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

test("run_until sends SIGTERM at its deadline and waits its grace before SIGKILL: a program that writes a file on SIGTERM gets to", skip, () => {
  const g = results().until.grace;
  assert.equal(g.ready, true, "the program installed its handler before the deadline");
  assert.equal(g.raised, "TimeoutExpired");
  assert.equal(g.term, "written on SIGTERM\n");
  // the deadline came at 4 s, and the program exited on SIGTERM at once: not a whole grace period later
  assert.ok(g.seconds >= 4 && g.seconds < 4 + 1.5, String(g.seconds));
});

test("cli.py starts stages only through safe_exec.run, and never through run_until", () => {
  const src = readFileSync(join(HARNESS, "cli.py"), "utf8");
  assert.doesNotMatch(src, /run_until/);
  assert.match(src, /safe_exec\.run\(cmd, cwd=cwd, env=env, capture_output=quiet, text=True\)/);
  const se = readFileSync(join(HARNESS, "safe_exec.py"), "utf8");
  // both entry points go through the same checks
  assert.match(se, /def run\(cmd, \*\*kwargs\):\n(?:\s+""".*"""\n)?\s+cmd, kwargs = _checked\(cmd, kwargs\)\n\s+return subprocess\.run\(cmd, \*\*kwargs\)/);
  assert.match(se, /cmd, kwargs = _checked\(cmd, kwargs\)\n[\s\S]*?restore = _stop_group_first\(started, grace\)\n\s+try:\n\s+proc = started\["proc"\] = subprocess\.Popen\(cmd, start_new_session=True, \*\*kwargs\)/);
});
