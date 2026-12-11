import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import {
  decide,
  EXIT_STOPPED_BUNDLE,
  EXIT_TIME_LIMIT,
  FALLBACK_NEED_S,
  FALLBACK_REASONS,
  JAIL_START_S,
  keptRoute,
  type Next,
  PDF_EXTRACT_WORST_S,
  PDF_ROUTE_REASONS,
  routeRecord,
  type RouteState,
  STOP_S,
  texCallSeconds,
  texOutcome,
  texValidateSeconds,
  VALIDATE_WORST_S,
} from "../agent/lib/route-plan";

/**
 * agent/lib/route-plan.ts is the one place the route is decided. cli.py runs the route it is told, so the numbers and
 * reasons the two share are checked against cli.py's own source.
 */
const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const HARNESS = join(ROOT, "agent/subagents/extractor/sandbox/workspace/paper_extract/harness");
const CLI = readFileSync(join(HARNESS, "cli.py"), "utf8");

const base: RouteState = { requested: "auto", sourceStaged: true, tex: null, texVerdict: null, secondsLeft: 600 };
const run_pdf = (reason: Extract<Next, { next: "run_pdf" }>["reason"]): Next => ({ next: "run_pdf", reason });
const stop = (reason: Extract<Next, { next: "stop" }>["reason"]): Next => ({ next: "stop", reason });

test("cli.py's exit code and reasons are route-plan.ts's", () => {
  assert.equal(EXIT_STOPPED_BUNDLE, Number(/^EXIT_PASS, EXIT_FAIL, EXIT_USAGE, EXIT_STOPPED = 0, 1, 2, (\d+)$/m.exec(CLI)?.[1]));
  const tuple = (name: string) => [...(new RegExp(`^${name} = \\(([^)]*)\\)`, "m").exec(CLI)?.[1] ?? "").matchAll(/"(\w+)"/g)].map((m) => m[1]);
  assert.deepEqual([...PDF_ROUTE_REASONS], tuple("PDF_ROUTE_REASONS"));
  assert.deepEqual([...FALLBACK_REASONS], tuple("FALLBACK_REASONS"));
  const grace = Number(/^GRACE_S = ([\d.]+)$/m.exec(readFileSync(join(HARNESS, "safe_exec.py"), "utf8"))?.[1]);
  assert.equal(STOP_S, 3 * grace);
  assert.equal(FALLBACK_NEED_S, 2 * JAIL_START_S + PDF_EXTRACT_WORST_S + STOP_S + VALIDATE_WORST_S);
  // cli.py no longer holds a time plan: the server does
  assert.doesNotMatch(CLI, /HARNESS_LIMIT_S|FALLBACK_NEED|TEX_BUDGET|_tex_deadline/);
});

test("texCallSeconds and texValidateSeconds: a TeX call and its validate, stopped or not, leave the PDF route its time", () => {
  assert.equal(texValidateSeconds(), VALIDATE_WORST_S);
  // what a TeX call that can still fall back needs besides its own limit
  const need = JAIL_START_S + (JAIL_START_S + VALIDATE_WORST_S + STOP_S) + FALLBACK_NEED_S;
  assert.equal(texCallSeconds(need), 0, "exactly enough time: a window of 0");
  assert.ok(texCallSeconds(need - 0.1) < 0, "0.1 s short: no TeX call");
  assert.ok(texCallSeconds(-5) < 0, "negative time left");
  assert.equal(texCallSeconds(600), 600 - need, "a fresh extraction's window");
  const auto = (s: Partial<RouteState>) => decide({ requested: "auto", sourceStaged: true, tex: null, texVerdict: null, secondsLeft: 600, ...s });
  for (const before of [need, need + 0.5, 600]) {
    const w = texCallSeconds(before);
    const at = `${before} s left before the TeX call`;
    // the TeX call stopped at its limit, its stop as slow as it can be
    assert.deepEqual(auto({ tex: "time_limit", secondsLeft: before - JAIL_START_S - w - STOP_S }), { next: "run_pdf", reason: "tex_over_budget" }, at);
    // a bundle at the limit, then a validate that takes its whole bound and FAILs
    const afterTex = before - JAIL_START_S - w;
    assert.deepEqual(auto({ tex: "bundle", texVerdict: "FAIL", secondsLeft: afterTex - JAIL_START_S - texValidateSeconds() }), { next: "run_pdf", reason: "tex_verdict" }, at);
    // a bundle at the limit, then a validate stopped at its limit (no verdict), its stop as slow as it can be
    const left = afterTex - JAIL_START_S - texValidateSeconds() - STOP_S;
    assert.ok(left >= FALLBACK_NEED_S, at);
    assert.deepEqual(auto({ tex: "bundle", texVerdict: "none", secondsLeft: left }), { next: "run_pdf", reason: "tex_verdict" }, at);
    // the bound is tight: half a second more of validate leaves too little
    assert.deepEqual(auto({ tex: "bundle", texVerdict: "none", secondsLeft: left - 0.5 }), { next: "stop", reason: "no_time_for_fallback" }, at);
  }
});

test("texOutcome: 3 is a bundle, 124 and 137 the time limit, anything else no bundle", () => {
  assert.deepEqual(EXIT_TIME_LIMIT, [124, 137]);
  const cases: [number, string][] = [[3, "bundle"], [124, "time_limit"], [137, "time_limit"], [0, "no_bundle"], [1, "no_bundle"], [2, "no_bundle"], [-1, "no_bundle"], [143, "no_bundle"]];
  for (const [exit, want] of cases) assert.equal(texOutcome(exit), want, String(exit));
});

test("a TeX stage that hit the time limit (exit 124 or 137) becomes the PDF route with the reason tex_over_budget", () => {
  for (const exit of EXIT_TIME_LIMIT) {
    assert.deepEqual(decide({ ...base, tex: texOutcome(exit) }), run_pdf("tex_over_budget"), `exit ${exit}`);
    // a kept TeX route has no fallback: it stops with the same reason
    assert.deepEqual(decide({ ...base, requested: "tex", tex: texOutcome(exit) }), stop("tex_over_budget"), `exit ${exit}, tex asked for`);
  }
});

test("decide: one table for pdf, tex and auto", () => {
  const cases: [string, Partial<RouteState>, Next][] = [
    ["pdf asked for", { requested: "pdf" }, run_pdf("route_forced_pdf")],
    ["pdf asked for, source staged and TeX state ignored", { requested: "pdf", tex: "bundle", texVerdict: "PASS" }, run_pdf("route_forced_pdf")],
    ["pdf asked for, no time", { requested: "pdf", secondsLeft: 0 }, run_pdf("route_forced_pdf")],
    // tex: a kept route, never a fallback
    ["tex, no source", { requested: "tex", sourceStaged: false }, stop("no_tex_source")],
    ["tex, not run yet", { requested: "tex" }, { next: "run_tex" }],
    ["tex, no bundle", { requested: "tex", tex: "no_bundle" }, stop("tex_stage_failed")],
    ["tex, time limit", { requested: "tex", tex: "time_limit" }, stop("tex_over_budget")],
    ["tex, no bundle, plenty of time", { requested: "tex", tex: "no_bundle", secondsLeft: 600 }, stop("tex_stage_failed")],
    ["tex, bundle, not validated", { requested: "tex", tex: "bundle" }, { next: "validate_tex" }],
    ["tex, PASS", { requested: "tex", tex: "bundle", texVerdict: "PASS" }, { next: "upload_tex", reason: "route_forced_tex" }],
    ["tex, FAIL", { requested: "tex", tex: "bundle", texVerdict: "FAIL" }, stop("tex_verdict")],
    ["tex, no verdict", { requested: "tex", tex: "bundle", texVerdict: "none" }, stop("tex_verdict")],
    // auto
    ["auto, no source (not a fallback)", { sourceStaged: false }, run_pdf("no_tex_source")],
    ["auto, no source, no time", { sourceStaged: false, secondsLeft: 0 }, run_pdf("no_tex_source")],
    ["auto, not run yet", {}, { next: "run_tex" }],
    ["auto, no bundle", { tex: "no_bundle" }, run_pdf("tex_stage_failed")],
    ["auto, time limit", { tex: "time_limit" }, run_pdf("tex_over_budget")],
    ["auto, bundle, not validated", { tex: "bundle" }, { next: "validate_tex" }],
    ["auto, PASS", { tex: "bundle", texVerdict: "PASS" }, { next: "upload_tex", reason: "tex_built" }],
    ["auto, FAIL", { tex: "bundle", texVerdict: "FAIL" }, run_pdf("tex_verdict")],
    ["auto, no verdict", { tex: "bundle", texVerdict: "none" }, run_pdf("tex_verdict")],
    // the time the fallback needs
    ["auto, no bundle, just under the time", { tex: "no_bundle", secondsLeft: FALLBACK_NEED_S - 0.001 }, stop("no_time_for_fallback")],
    ["auto, no bundle, exactly the time", { tex: "no_bundle", secondsLeft: FALLBACK_NEED_S }, run_pdf("tex_stage_failed")],
    ["auto, time limit, just under", { tex: "time_limit", secondsLeft: FALLBACK_NEED_S - 0.001 }, stop("no_time_for_fallback")],
    ["auto, time limit, exactly", { tex: "time_limit", secondsLeft: FALLBACK_NEED_S }, run_pdf("tex_over_budget")],
    ["auto, FAIL, just under", { tex: "bundle", texVerdict: "FAIL", secondsLeft: FALLBACK_NEED_S - 0.001 }, stop("no_time_for_fallback")],
    ["auto, FAIL, exactly", { tex: "bundle", texVerdict: "FAIL", secondsLeft: FALLBACK_NEED_S }, run_pdf("tex_verdict")],
    ["auto, no verdict, just under", { tex: "bundle", texVerdict: "none", secondsLeft: FALLBACK_NEED_S - 0.001 }, stop("no_time_for_fallback")],
    ["auto, PASS needs no time", { tex: "bundle", texVerdict: "PASS", secondsLeft: 0 }, { next: "upload_tex", reason: "tex_built" }],
  ];
  for (const [name, input, want] of cases) assert.deepEqual(decide({ ...base, ...input }), want, name);
});

test("decide, over every state: a fallback only under auto and only with the time; a kept route never falls back", () => {
  const texes = [null, "bundle", "no_bundle", "time_limit"] as const;
  const verdicts = [null, "PASS", "FAIL", "none"] as const;
  let seen = 0;
  for (const requested of ["auto", "tex", "pdf"] as const)
    for (const sourceStaged of [true, false])
      for (const tex of texes)
        for (const texVerdict of verdicts)
          for (const secondsLeft of [0, FALLBACK_NEED_S - 0.001, FALLBACK_NEED_S, 600]) {
            const s: RouteState = { requested, sourceStaged, tex, texVerdict, secondsLeft };
            const step = decide(s);
            const at = JSON.stringify(s);
            seen++;
            if (step.next === "run_pdf" && (FALLBACK_REASONS as readonly string[]).includes(step.reason)) {
              assert.ok(requested === "auto" && secondsLeft >= FALLBACK_NEED_S, at);
            }
            if (requested === "tex") assert.ok(step.next !== "run_pdf", at);
            if (requested === "pdf") assert.deepEqual(step, run_pdf("route_forced_pdf"), at);
            if (step.next === "upload_tex") assert.ok(tex === "bundle" && texVerdict === "PASS" && sourceStaged && requested !== "pdf", at);
            if (step.next === "run_tex") assert.ok(tex === null && sourceStaged && requested !== "pdf", at);
            if (step.next === "validate_tex") assert.ok(tex === "bundle" && texVerdict === null, at);
          }
  assert.equal(seen, 3 * 2 * 4 * 4 * 4);
});

test("routeRecord and keptRoute", () => {
  assert.deepEqual(routeRecord("auto", "tex", "tex_built"), { route_requested: "auto", route: "tex", route_reason: "tex_built", fallback_from_tex: false, tex_passed: true });
  assert.deepEqual(routeRecord("tex", "tex", "route_forced_tex"), { route_requested: "tex", route: "tex", route_reason: "route_forced_tex", fallback_from_tex: false, tex_passed: true });
  assert.deepEqual(routeRecord("pdf", "pdf", "route_forced_pdf"), { route_requested: "pdf", route: "pdf", route_reason: "route_forced_pdf", fallback_from_tex: false, tex_passed: false });
  assert.deepEqual(routeRecord("auto", "pdf", "no_tex_source"), { route_requested: "auto", route: "pdf", route_reason: "no_tex_source", fallback_from_tex: false, tex_passed: false });
  for (const r of FALLBACK_REASONS) {
    const rec = routeRecord("auto", "pdf", r);
    assert.deepEqual([rec.fallback_from_tex, rec.tex_passed], [true, false], r);
  }
  assert.equal(keptRoute({ next: "upload_tex", reason: "tex_built" }), "tex");
  assert.equal(keptRoute(run_pdf("tex_verdict")), "pdf");
  for (const step of [{ next: "run_tex" }, { next: "validate_tex" }, stop("tex_verdict")] as Next[]) assert.equal(keptRoute(step), null);
});
