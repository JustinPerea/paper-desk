/**
 * The route decision of the extract step: which `paper-extract run` call comes next, and the route record a bundle it
 * uploads carries. Pure: the caller passes in what it saw, and this file reads nothing the extraction wrote.
 *
 * The caller owns the route, the time limit, the fallback and every label. `paper-extract run --route tex|pdf` runs
 * exactly the route it is told and records only what it was told (`--route-reason` for the PDF route); it never falls
 * back. The caller sees three facts about the TeX call, none of them from a file in the paper folder: its exit code
 * (texOutcome), whether it was stopped at its time limit, and the verdict its own validate call gave the TeX bundle.
 *
 * Under `auto` (an extraction's first call, before any agent file exists) the TeX route runs when the server staged a
 * TeX source, and its bundle is kept only when validate passes it; any other end runs the PDF route once, with the
 * reason, if the time left covers it. A kept route (`tex` or `pdf`, passed on every later call of the extraction) never
 * falls back: a failing TeX call stops, and a FAIL verdict goes back to the agent. The route is decided once per
 * extraction, and keptRoute is what every later call passes.
 */

/** The route_reason values a bundle's route record may hold. */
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
/** The reasons `run --route pdf --route-reason` takes (cli.py's PDF_ROUTE_REASONS). */
export const PDF_ROUTE_REASONS = ["route_forced_pdf", "no_tex_source", "tex_stage_failed", "tex_over_budget", "tex_verdict"] as const;
export type PdfRouteReason = (typeof PDF_ROUTE_REASONS)[number];
/** The PDF route's reasons that mean the TeX route was tried and the caller moved on (cli.py's FALLBACK_REASONS). */
export const FALLBACK_REASONS = ["tex_stage_failed", "tex_over_budget", "tex_verdict"] as const;

/**
 * The slowest PDF extraction (every stage before validate) and the slowest validate measured in the sandbox, times 1.35,
 * rounded up. Measured on 2611.34798's PDF route, the slowest paper, in three sandboxes from the production template
 * (4 vCPUs, network denied, each alone): extraction 276.5, 277.1 and 198.6 s, validate 26.1, 24.8 and 17.8 s
 * (tex-route-k70-34798v1-eb88, -4d5c and -192f). Validate is one program over the paper's PDF on either route, so one
 * bound serves the TeX bundle's validate too.
 */
export const PDF_EXTRACT_WORST_S = 375;
export const VALIDATE_WORST_S = 36;
/** The longest a stopped stage takes to go: three of safe_exec's grace periods (SIGTERM, SIGKILL, its pipes). */
export const STOP_S = 15;
/** One jail start measured 0.1-0.2 s; 0.5 leaves more than twice that. */
export const JAIL_START_S = 0.5;
/**
 * The least time left, on the server's clock, for which the caller starts the PDF route after the TeX route did not
 * make a bundle that passed: the rerun's two jail starts, the PDF extraction and validate bounds, and the longest a
 * stopped stage takes to go.
 */
export const FALLBACK_NEED_S = JAIL_START_S + PDF_EXTRACT_WORST_S + STOP_S + JAIL_START_S + VALIDATE_WORST_S;

/**
 * The time limit the caller gives the TeX bundle's validate call (its `timeout`). A validate stopped there gives no
 * verdict, which falls back as `tex_verdict`.
 */
export function texValidateSeconds(): number {
  return VALIDATE_WORST_S;
}

/**
 * The time limit the caller gives a TeX call (its `timeout`), from the seconds left on the server's clock before the
 * call. It leaves the call's own jail start, then a validate of its bundle (a jail start, texValidateSeconds() and a
 * stop, should validate be stopped there), then FALLBACK_NEED_S, whose stop covers this call being stopped at its
 * limit. Either way the call ends, the PDF route still has FALLBACK_NEED_S if the TeX bundle does not pass. 0 or less:
 * no time for a TeX call that can still fall back. 2611.33791 is the measured case: its TeX extraction took 169.9 s in
 * the sandbox, longer than a fresh extraction's window, so it ends as `tex_over_budget` and the PDF route makes its bundle.
 */
export function texCallSeconds(secondsLeft: number): number {
  return secondsLeft - JAIL_START_S - (JAIL_START_S + texValidateSeconds() + STOP_S) - FALLBACK_NEED_S;
}

/** cli.py's EXIT_STOPPED: `run --stop-before-validate` got through every stage before validate and left a bundle. */
export const EXIT_STOPPED_BUNDLE = 3;
/** timeout(1) at its limit, and after its SIGKILL. */
export const EXIT_TIME_LIMIT = [124, 137] as const;

export type TexOutcome = "bundle" | "no_bundle" | "time_limit";
/** What the TeX call's exit code says: 3 a bundle, 124 or 137 the time limit, anything else no bundle. */
export function texOutcome(exit: number): TexOutcome {
  if (exit === EXIT_STOPPED_BUNDLE) return "bundle";
  return (EXIT_TIME_LIMIT as readonly number[]).includes(exit) ? "time_limit" : "no_bundle";
}

export interface RouteState {
  requested: "auto" | "tex" | "pdf";
  /** the server staged a TeX source for this paper */
  sourceStaged: boolean;
  /** null: the TeX call has not run */
  tex: TexOutcome | null;
  /** the verdict of validate on the TeX bundle; "none": validate gave no verdict; null: not run */
  texVerdict: "PASS" | "FAIL" | "none" | null;
  /** seconds left of the paper's time limit, by the server's clock */
  secondsLeft: number;
}

export type Next =
  | { next: "run_tex" } // run --route tex --stop-before-validate
  | { next: "validate_tex" }
  | { next: "upload_tex"; reason: "tex_built" | "route_forced_tex" }
  | { next: "run_pdf"; reason: PdfRouteReason } // run --route pdf --route-reason <reason>
  | { next: "stop"; reason: "no_tex_source" | "tex_stage_failed" | "tex_over_budget" | "tex_verdict" | "no_time_for_fallback" };

/** The PDF route after the TeX route did not make a passing bundle, if the time left covers it. */
function fallBack(reason: "tex_stage_failed" | "tex_over_budget" | "tex_verdict", secondsLeft: number): Next {
  return secondsLeft >= FALLBACK_NEED_S ? { next: "run_pdf", reason } : { next: "stop", reason: "no_time_for_fallback" };
}

export function decide(s: RouteState): Next {
  if (s.requested === "pdf") return { next: "run_pdf", reason: "route_forced_pdf" };
  const kept = s.requested === "tex";
  if (!s.sourceStaged) return kept ? { next: "stop", reason: "no_tex_source" } : { next: "run_pdf", reason: "no_tex_source" };
  if (s.tex === null) return { next: "run_tex" };
  if (s.tex === "no_bundle") return kept ? { next: "stop", reason: "tex_stage_failed" } : fallBack("tex_stage_failed", s.secondsLeft);
  if (s.tex === "time_limit") return kept ? { next: "stop", reason: "tex_over_budget" } : fallBack("tex_over_budget", s.secondsLeft);
  if (s.texVerdict === null) return { next: "validate_tex" };
  if (s.texVerdict === "PASS") return { next: "upload_tex", reason: kept ? "route_forced_tex" : "tex_built" };
  return kept ? { next: "stop", reason: "tex_verdict" } : fallBack("tex_verdict", s.secondsLeft);
}

/** The route record an uploaded bundle carries; every field is the caller's own. */
export interface RouteRecord {
  route_requested: RouteState["requested"];
  route: "tex" | "pdf";
  route_reason: RouteReason;
  fallback_from_tex: boolean;
  tex_passed: boolean;
}

export function routeRecord(requested: RouteState["requested"], route: "tex" | "pdf", reason: RouteReason): RouteRecord {
  return {
    route_requested: requested,
    route,
    route_reason: reason,
    fallback_from_tex: (FALLBACK_REASONS as readonly string[]).includes(reason),
    tex_passed: route === "tex",
  };
}

/**
 * The route every later call of this extraction passes (`run <id> tex|pdf`, `assemble-validate <id> tex|pdf`): the route
 * of the call that makes the bundle which is uploaded. A passing TeX bundle is the TeX call's; a PDF call's bundle is
 * uploaded whatever its verdict, since nothing falls back from it. A step that stops, or that has not made a bundle yet,
 * keeps no route.
 */
export function keptRoute(step: Next): "tex" | "pdf" | null {
  return step.next === "upload_tex" ? "tex" : step.next === "run_pdf" ? "pdf" : null;
}
