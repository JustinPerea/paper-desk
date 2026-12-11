/**
 * The registry readers take time linear in their input on the inputs that once took exponential or quadratic time: a
 * merged-cells list whose end doesn't match, one merged-cells item whose own text holds the list's separator many
 * times, and long runs of space inside an inline form's brackets. Both readers
 * are timed, TypeScript here and Python in its own process (it reports CPU seconds per call), each on CPU time, not
 * wall time, so a busy machine doesn't fail the check. Each check runs at small sizes first, so a reader that
 * regressed fails in milliseconds instead of hanging on the large input.
 *
 * The helper follows assertScales on the timing-gates branch (test/support/scaling.ts there): the fastest of several
 * rounds, each long enough to time above the noise. Replace it with that helper once it is on main.
 */
import { describe, it } from "node:test";
import { ok } from "node:assert/strict";
import { REGISTRY_FILE, foldInline, loadRegistry, readSlots, type Matcher } from "../lib/acceptance-registry.ts";
import { hasPython, runPython } from "./support/python.ts";

const reg = loadRegistry();
const here = (p: string): string => new URL(p, import.meta.url).pathname;

function cpuMs(): number {
  const u = process.cpuUsage();
  return (u.user + u.system) / 1000;
}

/** CPU milliseconds one call of f takes: the fastest of five rounds, each at least 5 ms long. */
function perCall(f: () => unknown): number {
  f();
  const t0 = cpuMs();
  f();
  const one = cpuMs() - t0;
  if (one > 1000) return one;
  const reps = Math.min(10_000, Math.max(1, Math.ceil(5 / Math.max(one, 0.001))));
  let best = reps === 1 ? one : Infinity;
  for (let r = 0; r < 5; r++) {
    const t = cpuMs();
    for (let i = 0; i < reps; i++) f();
    best = Math.min(best, (cpuMs() - t) / reps);
  }
  return best;
}

/**
 * big took at most twice what linear growth by `ratio` allows from small, plus a quarter millisecond of noise. A null
 * time is a step the Python reader stopped before, after an earlier step failed this same bound or took over a second.
 */
function linear(label: string, small: number | null, big: number | null, ratio: number): void {
  ok(small !== null && big !== null, `${label}: not run, since an earlier step grew faster than linear or took over a second`);
  const limit = 2 * ratio * small + 0.25;
  ok(big <= limit, `${label}: ${big.toFixed(4)} ms on the large input, ${small.toFixed(4)} ms on the small one; the limit is 2 × ${ratio} × small + 0.25 = ${limit.toFixed(4)} ms`);
}

const HEAD = "*Merged cells (one printed value covering several columns, kept in the first of them):* ";
// each item names its columns both ways the form allows: "column N", and a header path
const item = (i: number): string =>
  i % 2 === 0 ? `row ${i + 1}: "c${i}" spans column 1 through column 2` : `row "r${i}": "x" spans Model / Greedy through column 3`;
const items = (n: number): string => Array.from({ length: n }, (_, i) => item(i)).join("; ");
const badTail = (n: number): string => `${HEAD}${items(n)} and more`;
const whole = (n: number): string => `${HEAD}${items(n)}.`;
// each size about twice the one before, so an exponential reader fails at a small size instead of hanging at a large one
const LADDER = [3, 6, 12, 25, 50, 100, 200];
// one item whose own text holds the list's separator n times, in each place an item's text can hold it: its quoted
// cell, its quoted row cell, and a header path at either end of the span. Each is a whole block, so the list is split.
const runs = (n: number): string => Array.from({ length: n }, () => "a").join("; ");
const INNER = {
  "cell": (n: number) => `${HEAD}row 1: "${runs(n)}" spans column 1 through column 2.`,
  "row cell": (n: number) => `${HEAD}row "${runs(n)}": "x" spans column 1 through column 2.`,
  "first header path": (n: number) => `${HEAD}row 1: "x" spans Model ${runs(n)} through column 3.`,
  "last header path": (n: number) => `${HEAD}row 1: "x" spans column 1 through Model ${runs(n)}.`,
};
// separators in one item: about 3 to 24 KB, each step twice the one before, and the whole span checked at once,
// since a quadratic reader grows 4 times a step, which twice linear growth allows
const SEPARATORS = [1_000, 2_000, 4_000, 8_000];

const SPACE = [1_000, 8_000, 64_000];
const unclosed = (n: number): string[] => [
  `widehat(${" ".repeat(n)}x`,
  `hat(${" ".repeat(n)}x`,
  `binom(${" ".repeat(n)}n`,
  `binom(n,${" ".repeat(n)}k`,
  `a widehat( x${" ".repeat(n)}`,
];
const spaced = (n: number): string => unclosed(n).join(" ");

describe("the TypeScript registry reader scales linearly", () => {
  const m = reg.matchers.get("merged-cells") as Matcher;

  it("on a merged-cells list that fails at its end (3 to 200 items, each step checked before the next)", () => {
    const t: number[] = [];
    for (const [i, n] of LADDER.entries()) {
      t.push(perCall(() => readSlots(m, badTail(n))));
      if (i > 0) linear(`${LADDER[i - 1]} to ${n} items`, t[i - 1] as number, t[i] as number, n / (LADDER[i - 1] as number));
    }
    linear("25 to 200 items", t[3] as number, t[6] as number, 8);
    ok(readSlots(m, badTail(200)) === null && readSlots(m, whole(200)) !== null);
  });

  it("on a merged-cells list that matches (25 to 200 items)", () => {
    linear("25 to 200 items", perCall(() => readSlots(m, whole(25))), perCall(() => readSlots(m, whole(200))), 8);
  });

  for (const [where, text] of Object.entries(INNER)) {
    it(`on one merged-cells item whose ${where} holds the separator (1,000 to 8,000 times)`, () => {
      const t = SEPARATORS.map((n) => perCall(() => readSlots(m, text(n))));
      for (let i = 1; i < SEPARATORS.length; i++) linear(`${SEPARATORS[i - 1]} to ${SEPARATORS[i]}`, t[i - 1] as number, t[i] as number, 2);
      linear("1,000 to 8,000", t[0] as number, t[3] as number, 8);
      // the separators stay inside the one item
      const v = readSlots(m, text(8));
      ok(v !== null && v.length === 4 && v.every((x) => x.item === 0), JSON.stringify(v));
    });
  }

  it("on long runs of space inside unclosed widehat(, hat( and binom( (1,000 to 8,000 characters, then 64,000)", () => {
    const small = perCall(() => foldInline(reg, spaced(SPACE[0] as number)));
    const mid = perCall(() => foldInline(reg, spaced(SPACE[1] as number)));
    linear("1,000 to 8,000", small, mid, 8);
    linear("8,000 to 64,000", mid, perCall(() => foldInline(reg, spaced(SPACE[2] as number))), 8);
  });
});

describe("the Python registry reader scales linearly", { skip: !hasPython && "no python3" }, () => {
  const timing = [
    { kind: "matcher", matcher: "merged-cells", texts: LADDER.map(badTail), sizes: LADDER },
    { kind: "matcher", matcher: "merged-cells", texts: [whole(25), whole(200)] },
    { kind: "inline", texts: SPACE.map(spaced), sizes: SPACE },
    ...Object.values(INNER).map((text) => ({ kind: "matcher", matcher: "merged-cells", texts: SEPARATORS.map(text), sizes: SEPARATORS })),
  ];
  const run = runPython([here("./support/blocks_conformance.py"), REGISTRY_FILE, "-"], {
    input: JSON.stringify({ cases: [], timing }),
    timeout: 120_000,
  });
  const ms = run.status === 0 ? (JSON.parse(run.stdout).timing as Array<Array<number | null>>).map((r) => r.map((s) => (s === null ? null : s * 1000))) : null;

  it("runs", () => ok(ms !== null, run.stderr || String(run.error)));
  it("on a merged-cells list that fails at its end (3 to 200 items, each step checked before the next)", () => {
    const t = ms?.[0] ?? [];
    for (let i = 1; i < LADDER.length; i++) linear(`${LADDER[i - 1]} to ${LADDER[i]} items`, t[i - 1] ?? null, t[i] ?? null, (LADDER[i] as number) / (LADDER[i - 1] as number));
    linear("25 to 200 items", t[3] ?? null, t[6] ?? null, 8);
  });
  it("on a merged-cells list that matches (25 to 200 items)", () => {
    const t = ms?.[1] ?? [];
    linear("25 to 200 items", t[0] ?? null, t[1] ?? null, 8);
  });
  for (const [k, where] of Object.keys(INNER).entries()) {
    it(`on one merged-cells item whose ${where} holds the separator (1,000 to 8,000 times)`, () => {
      const t = ms?.[3 + k] ?? [];
      for (let i = 1; i < SEPARATORS.length; i++) linear(`${SEPARATORS[i - 1]} to ${SEPARATORS[i]}`, t[i - 1] ?? null, t[i] ?? null, 2);
      linear("1,000 to 8,000", t[0] ?? null, t[3] ?? null, 8);
    });
  }
  it("on long runs of space inside unclosed widehat(, hat( and binom( (1,000 to 8,000 characters, then 64,000)", () => {
    const t = ms?.[2] ?? [];
    linear("1,000 to 8,000", t[0] ?? null, t[1] ?? null, 8);
    linear("8,000 to 64,000", t[1] ?? null, t[2] ?? null, 8);
  });
});
