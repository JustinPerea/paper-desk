import assert from "node:assert/strict";
import { performance } from "node:perf_hooks";

export interface ScalingOptions {
  /** How far past linear `big` may go before the check fails. Default 2. */
  slack?: number;
  /** Milliseconds added to the limit, for timer and scheduler noise. Default 2. */
  constMs?: number;
  /** Rounds of small then big. Default 7. */
  rounds?: number;
  /** Each round calls each side enough times to take at least this many milliseconds of CPU time. Default 5. */
  minMs?: number;
  /** No round starts after this many milliseconds of wall time, once each side has a timing. Default 5000. */
  budgetMs?: number;
}

/**
 * Asserts that one call of `big` costs at most `slack` × `ratio` times one call of `small`, plus `constMs` per round.
 *
 * A fixed limit in milliseconds fails whenever the machine is busy. This check times two inputs on the same machine,
 * one after the other, and compares them. `ratio` is how much more work `big` is than `small` for linear code: 8 for
 * an input 8 times as long, 1 for an input that a cap cuts back to the same length. Quadratic code does ratio² times
 * the work, so with ratio 8 and slack 2 it lands 4 times over the limit.
 * - Calls are timed in this process's CPU time (cpuMs), not wall time. On a loaded machine the scheduler takes the
 *   CPU away for longer stretches than a small call lasts, so a long call loses more wall time than a short one, and
 *   wall-clock ratios of linear code were measured from 1.2 to 54 times where 8 was right; their CPU-time ratios
 *   stayed between 5.4 and 11.6. Process CPU time counts every thread of the process (the garbage collector's and
 *   libuv's too), so the check holds only for code that computes: code that waits on I/O or a child process uses no
 *   CPU while it waits, and must be held to a wall-time limit instead of this ratio.
 * - Each side is called once, untimed, so the timings compare compiled code.
 * - A round calls each side enough times to take at least `minMs`, and the check compares the time per call. Code that
 *   runs in microseconds is then timed above the noise, and `constMs`, spread over a round's calls, cannot hide a
 *   quadratic step. Each side has its own count, so a big input that takes milliseconds is called once per round and
 *   does not pile up garbage for a collection to land on its timing.
 * - Rounds alternate small and big, and each side keeps its fastest round. That drops the rounds a busy machine
 *   interrupted or a garbage collection paused.
 * - A side whose one call already takes `minMs` keeps that call's time as its first round. No round starts once
 *   `budgetMs` has passed and both sides have a time, so a quadratic regression fails after a few slow calls rather
 *   than after seven rounds of them. Code that runs in milliseconds finishes all its rounds well inside the budget.
 */
export function assertScales(
  label: string,
  small: () => unknown,
  big: () => unknown,
  ratio: number,
  opts: ScalingOptions = {},
): { small: number; big: number; limit: number } {
  const { slack = 2, constMs = 2, rounds = 7, minMs = 5, budgetMs = 5000 } = opts;
  const t0 = performance.now();
  small();
  big();
  const oneSmall = time(small, 1);
  const oneBig = time(big, 1);
  const count = (one: number) => Math.min(10_000, Math.max(1, Math.ceil(minMs / Math.max(one, 0.001))));
  const repsSmall = count(oneSmall);
  const repsBig = count(oneBig);
  let s = repsSmall === 1 ? oneSmall : Infinity;
  let b = repsBig === 1 ? oneBig : Infinity;
  for (let r = 0; r < rounds; r++) {
    if (s < Infinity && b < Infinity && performance.now() - t0 > budgetMs) break;
    s = Math.min(s, time(small, repsSmall) / repsSmall);
    b = Math.min(b, time(big, repsBig) / repsBig);
  }
  const limit = slack * ratio * s + constMs / repsBig;
  const ms = (x: number) => (x < 0.1 ? x.toFixed(4) : x.toFixed(2));
  assert.ok(
    b <= limit,
    `${label}: a call took ${ms(b)} ms on the big input and ${ms(s)} ms on the small one (${(b / s).toFixed(1)} times); ` +
      `the limit is ${slack} × ${ratio} × ${ms(s)} + ${constMs}/${repsBig} = ${ms(limit)} ms`,
  );
  return { small: s, big: b, limit };
}

/** This process's CPU time in milliseconds: user and system, every thread. */
export function cpuMs(): number {
  const u = process.cpuUsage();
  return (u.user + u.system) / 1000;
}

/** The CPU time reps calls of f take. */
function time(f: () => unknown, reps: number): number {
  const t0 = cpuMs();
  for (let i = 0; i < reps; i++) f();
  return cpuMs() - t0;
}
