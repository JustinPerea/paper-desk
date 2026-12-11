import { test } from "node:test";
import assert from "node:assert/strict";
import { performance } from "node:perf_hooks";
import { assertScales } from "./support/scaling.ts";

// Results go here so that no call is optimized away.
let sink = 0;

// One pass over n characters.
const linear = (n: number) => {
  const s = "a".repeat(n);
  return () => {
    let c = 0;
    for (let i = 0; i < s.length; i++) c += s.charCodeAt(i);
    sink += c;
  };
};

// A pass over the first i characters for every i: n²/2 steps.
const quadratic = (n: number) => {
  const s = "a".repeat(n);
  return () => {
    let c = 0;
    for (let i = 0; i < s.length; i++) for (let j = 0; j < i; j++) c += s.charCodeAt(j);
    sink += c;
  };
};

test("assertScales passes code that is linear in its input and fails code that is quadratic", () => {
  assertScales("linear", linear(20_000), linear(160_000), 8);
  assert.throws(
    () => assertScales("quadratic", quadratic(500), quadratic(4_000), 8, { rounds: 3, minMs: 2 }),
    (e: Error) => e instanceof assert.AssertionError && /^quadratic: .* the limit is 2 × 8 × /.test(e.message),
  );
  assert.ok(sink > 0);
});

test("assertScales with ratio 1 fails when the big input costs more although a cap should make it cost the same", () => {
  const capped = (s: string) => () => linear(Math.min(s.length, 10_000))();
  const uncapped = (s: string) => () => linear(s.length)();
  const kept = "a".repeat(10_000);
  const big = "a".repeat(400_000);
  assertScales("capped", capped(kept), capped(big), 1);
  assert.throws(() => assertScales("uncapped", uncapped(kept), uncapped(big), 1, { rounds: 3 }), assert.AssertionError);
});

test("assertScales stops starting rounds once its time budget is spent, so a slow regression fails after a few calls", () => {
  // a function that takes ms milliseconds of wall time and counts its calls
  const slow = (ms: number) => {
    const f = () => {
      f.calls++;
      const end = performance.now() + ms;
      while (performance.now() < end);
    };
    f.calls = 0;
    return f;
  };
  // each side's untimed call, then its timed one, which at minMs or more counts as the first round
  const [a, b] = [slow(6), slow(12)];
  assertScales("over budget", a, b, 2, { budgetMs: 0 });
  assert.deepEqual([a.calls, b.calls], [2, 2]);
  // inside the budget, every round runs
  const [c, d] = [slow(6), slow(12)];
  assertScales("inside budget", c, d, 2, { rounds: 3 });
  assert.deepEqual([c.calls, d.calls], [5, 5]);
});
