/**
 * Whether the nightly schedule starts a night. Off until Justin turns it on (2026-12-04: "let's not run it
 * nightly yet"). Vercel still fires the cron each morning; with this false the handler returns before it opens an
 * issue or calls a model.
 */
export const NIGHTLY_RUNS = false;

/**
 * True when the schedule may start a night: NIGHTLY_RUNS is on, or a hand-fired run outside production
 * (scripts/prove-render.sh night sets PAPER_DESK_MANUAL_NIGHT=1 for `eve dev`). Production ignores the variable,
 * so only NIGHTLY_RUNS turns on nightly runs there.
 */
export function nightAllowed(env: Record<string, string | undefined>, nightly: boolean = NIGHTLY_RUNS): boolean {
  if (nightly) return true;
  return env.PAPER_DESK_MANUAL_NIGHT === "1" && env.VERCEL_ENV !== "production";
}
