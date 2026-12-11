/**
 * What the extract step does after each `paper-jail run` when validation runs apart from extraction, and the route
 * record a bundle it uploads carries. Pure: the caller passes in what it saw.
 *
 * The extraction stage (`paper-extract run --stop-before-validate`) takes the TeX route under `--route auto` and moves
 * to the PDF route by itself when a TeX stage fails or its time runs out; either way it stops before validate (exit 3
 * and work/stopped_before_validate.json). validate runs in its own jail and writes check/verdict.json. The one
 * fallback the extraction stage cannot see is a TeX bundle that does not pass validation, so it is decided here: the
 * caller runs the PDF route once more with `--fallback-reason tex_verdict`. cli.py's `run --route auto` makes the same
 * choices in one process; test/route-plan.test.ts runs one table of cases through both and compares the outcomes.
 */

/** The route_reason values cli.py writes; validate copies one into check/verdict.json, or null for anything else. */
export const ROUTE_REASONS = [
  "tex_built",
  "route_forced_tex",
  "no_tex_source",
  "route_forced_pdf",
  "tex_stage_failed",
  "tex_over_budget",
  "tex_verdict",
] as const;
export type RouteReason = (typeof ROUTE_REASONS)[number];

/** cli.py's PDF_EXTRACT_WORST_S, PDF_VALIDATE_WORST_S, STOP_S and JAIL_START_S (test/route-plan.test.ts reads them from cli.py). */
export const PDF_EXTRACT_WORST_S = 220;
export const PDF_VALIDATE_WORST_S = 20;
export const STOP_S = 15;
export const JAIL_START_S = 0.5;
/**
 * The least time left, on the server's clock, for which the caller starts the PDF route after a TeX bundle failed
 * validation: the rerun's two jail starts, the slowest PDF extraction and the slowest validate of its bundle measured,
 * each doubled, and the longest a stopped stage takes to go.
 */
export const FALLBACK_NEED_S = JAIL_START_S + PDF_EXTRACT_WORST_S + STOP_S + JAIL_START_S + PDF_VALIDATE_WORST_S;

/**
 * paper-jail run's exit codes. no_verdict_tex: validate stopped without a verdict on a bundle the extraction stage
 * reported as tex_built (cli.py's auto moves to the PDF route then too). A timeout is not among them: the
 * caller's `timedOut` says so.
 */
export const JAIL_EXIT = { pass: 0, fail: 1, refused: 2, extraction_failed: 4, no_verdict: 5, no_verdict_tex: 6 } as const;

/** The part of check/verdict.json the route depends on. route and route_reason are the extraction stage's report. */
export interface Verdict {
  verdict: "PASS" | "FAIL";
  route: "tex" | "pdf" | null;
  route_reason: RouteReason | null;
}

export interface RouteInput {
  /** what the caller passed to paper-jail on its first call */
  routeRequested: "auto" | "pdf";
  attempt: "first" | "fallback";
  exit: number;
  /** set by the caller from its own time limit around the paper-jail call */
  timedOut: boolean;
  /** null when check/verdict.json is missing or fails its schema or hash check */
  verdict: Verdict | null;
  /** seconds left of the paper's time limit, by the server's clock */
  secondsLeft: number;
}

export type StopReason = "extraction_failed" | "validate_failed" | "verdict_fail" | "no_time_for_fallback" | "timed_out";

/**
 * The route record an uploaded bundle carries. route_requested and rerun_reason are the caller's own facts;
 * extraction_report is what the extraction stage reported (checked against what it may report for that call, and
 * otherwise taken on its word); fallback_from_tex and tex_passed are derived from both.
 */
export interface RouteRecord {
  route_requested: "auto" | "pdf";
  rerun_reason: "tex_verdict" | null;
  extraction_report: { route: "tex" | "pdf"; route_reason: RouteReason };
  fallback_from_tex: boolean;
  tex_passed: boolean;
}

export type NextStep =
  | { next: "upload"; record: RouteRecord }
  | { next: "rerun"; route: "pdf"; fallbackReason: "tex_verdict" }
  | { next: "stop"; reason: StopReason };

/** What the extraction stage may report for each call; the route follows from the reason. */
const ALLOWED: Record<RouteInput["routeRequested"], Record<RouteInput["attempt"], readonly RouteReason[]>> = {
  auto: { first: ["tex_built", "no_tex_source", "tex_stage_failed", "tex_over_budget"], fallback: ["tex_verdict"] },
  pdf: { first: ["route_forced_pdf"], fallback: [] },
};

function report(input: RouteInput): RouteRecord["extraction_report"] | null {
  const v = input.verdict;
  if (!v?.route || !v.route_reason || !ALLOWED[input.routeRequested][input.attempt].includes(v.route_reason)) return null;
  if (v.route !== (v.route_reason === "tex_built" ? "tex" : "pdf")) return null;
  return { route: v.route, route_reason: v.route_reason };
}

export function routeRecord(
  routeRequested: RouteInput["routeRequested"],
  attempt: RouteInput["attempt"],
  extraction_report: RouteRecord["extraction_report"],
): RouteRecord {
  const reason = extraction_report.route_reason;
  return {
    route_requested: routeRequested,
    rerun_reason: attempt === "fallback" ? "tex_verdict" : null,
    extraction_report,
    fallback_from_tex: attempt === "fallback" || reason === "tex_stage_failed" || reason === "tex_over_budget",
    tex_passed: reason === "tex_built",
  };
}

const stop = (reason: StopReason): NextStep => ({ next: "stop", reason });
/** The PDF route once more, after a TeX bundle did not pass validation, if the time left covers it. */
const fallBack = (secondsLeft: number): NextStep =>
  secondsLeft >= FALLBACK_NEED_S ? { next: "rerun", route: "pdf", fallbackReason: "tex_verdict" } : stop("no_time_for_fallback");
const mayFallBack = (input: RouteInput) => input.routeRequested === "auto" && input.attempt === "first";

export function nextStep(input: RouteInput): NextStep {
  if (input.timedOut) return stop("timed_out");
  if (input.exit === JAIL_EXIT.no_verdict_tex) return mayFallBack(input) ? fallBack(input.secondsLeft) : stop("validate_failed");
  if (input.exit === JAIL_EXIT.no_verdict) return stop("validate_failed");
  if (input.exit !== JAIL_EXIT.pass && input.exit !== JAIL_EXIT.fail) return stop("extraction_failed");
  if (input.verdict?.verdict !== (input.exit === JAIL_EXIT.pass ? "PASS" : "FAIL")) return stop("validate_failed");
  const claimed = report(input);
  if (!claimed) return stop("extraction_failed");
  if (input.verdict.verdict === "PASS") return { next: "upload", record: routeRecord(input.routeRequested, input.attempt, claimed) };
  return claimed.route_reason === "tex_built" ? fallBack(input.secondsLeft) : stop("verdict_fail");
}
