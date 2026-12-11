/**
 * The registry readers take time linear in their input on the inputs that once took exponential or quadratic time: a
 * list whose end doesn't match, one item whose own text holds the list's separator many times (both built for every
 * list in the registry from its own templates), and long runs of space inside an inline form's brackets. Both readers
 * are timed, TypeScript here and Python in its own process (it reports CPU seconds per call), each on CPU time, not
 * wall time, so a busy machine doesn't fail the check. Each check runs at small sizes first, so a reader that
 * regressed fails in milliseconds instead of hanging on the large input.
 *
 * Each size is timed as the fastest of several rounds, each long enough to time above the noise.
 */
import { describe, it } from "node:test";
import { deepEqual, ok } from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  REGISTRY_FILE,
  compileRegistry,
  foldInline,
  loadRegistry,
  parseTemplate,
  readSlots,
  type Matcher,
  type Piece,
  type Registry,
  type RegistryFile,
  type SlotDef,
  type ThenPart,
} from "../lib/acceptance-registry.ts";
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
function linearProblem(label: string, small: number | null, big: number | null, ratio: number): string | null {
  if (small === null || big === null) return `${label}: not run, since an earlier step grew faster than linear or took over a second`;
  const limit = 2 * ratio * small + 0.25;
  return big <= limit ? null : `${label}: ${big.toFixed(4)} ms on the large input, ${small.toFixed(4)} ms on the small one; the limit is 2 × ${ratio} × small + 0.25 = ${limit.toFixed(4)} ms`;
}
function linear(label: string, small: number | null, big: number | null, ratio: number): void {
  const p = linearProblem(label, small, big, ratio);
  ok(p === null, p ?? "");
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
// separators in one item: about 3 to 130 KB, each step twice the one before, and the whole span checked at once,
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

// ---------------------------------------------------------------- every list in the registry

/**
 * A short value of each slot type a list item uses, for building texts from the registry's own templates. A list whose
 * items use another type fails below until it has one here.
 */
const SAMPLE: Record<string, string> = { int: "3", "column-number": "2", cell: "x", column: "Model / Greedy", "figure-phrase": "Loss" };

interface ListSite {
  /** The matcher address of the template that holds the list. */
  address: string;
  template: string;
  slots: Record<string, SlotDef>;
  name: string;
  separator: string;
}

/** Every list slot the registry file declares, with the template that holds it. */
function listSites(file: RegistryFile): ListSite[] {
  const out: ListSite[] = [];
  const visit = (address: string, template: string | undefined, slots: Record<string, SlotDef> | undefined): void => {
    if (template === undefined || slots === undefined) return;
    for (const [name, def] of Object.entries(slots))
      if (typeof def === "object" && "list" in def) out.push({ address, template, slots, name, separator: def.separator });
  };
  const part = (address: string, p: ThenPart): void => {
    visit(address, p.template ?? p.list, p.slots);
    p.repeat?.forEach((q, i) => part(`${address}/repeat/${i}`, q));
  };
  for (const b of file.blocks) {
    visit(b.id, b.template, b.slots);
    b.then?.forEach((p, k) => part(`${b.id}/then/${k}`, p));
  }
  return out;
}

/** The list groups of a matcher, lists inside list items counted too. */
const listGroups = (m: Matcher): number => m.groups.reduce((n, g) => n + (g.list ? 1 + listGroups(g.list.item) : 0), 0);

const LIST_HERE = "\u0000";
const HOLD_HERE = "\u0001";

/** Every reading of a template, one per choice of enum alternatives and of optional parts, with each typed slot at fill(name, type). */
function render(t: string, slots: Record<string, SlotDef>, fill: (name: string, type: string) => string): string[] {
  const pieces = (ps: Piece[]): string[] => {
    let outs = [""];
    for (const p of ps) {
      const alts = "lit" in p ? [p.lit] : "opt" in p ? ["", ...pieces(p.opt)] : slot(p.slot);
      outs = outs.flatMap((o) => alts.map((a) => o + a));
    }
    return outs;
  };
  const slot = (name: string): string[] => {
    const def = slots[name] as SlotDef;
    if (typeof def === "string") return [fill(name, def)];
    if ("enum" in def) return def.enum.flatMap((a) => pieces(parseTemplate(a, name)));
    return [LIST_HERE];
  };
  return [...new Set(pieces(parseTemplate(t, "sample")))];
}

/**
 * A value of a type that holds the separator once, as before + separator + after, each a piece of the sample: the
 * whole sample on both sides first. Null when no such value is of the type.
 */
function holding(re: RegExp, sample: string, sep: string): { before: string; after: string } | null {
  for (let i = sample.length; i >= 0; i--)
    for (let j = 0; j <= sample.length; j++) {
      const before = sample.slice(0, i);
      const after = sample.slice(j);
      if (re.test(before + sep + after)) return { before, after };
    }
  return null;
}

/** Texts of one template at growing sizes, timed together: each step against the one before, and the span from `span[0]` to `span[1]`. */
interface Shape {
  label: string;
  matcher: string;
  texts: string[];
  sizes: number[];
  span: [number, number];
}

/**
 * For each list of a registry: its items built from the samples, each reading as one item; no two items joined by the
 * separator reading as one (else the template's own pattern reads the list two ways, and a list whose end doesn't match
 * is read every way); and the shapes to time: a list of 3 to 200 items whose end doesn't match, and, for each slot
 * whose type holds the separator, one item holding it 1,000 to 8,000 times, which reads as one item.
 */
function listShapes(reg: Registry, file: RegistryFile, samples: Record<string, string>): { problems: string[]; shapes: Shape[]; lists: number } {
  const problems: string[] = [];
  const shapes: Shape[] = [];
  const sites = listSites(file);
  const groups = [...reg.matchers.values()].reduce((n, m) => n + listGroups(m), 0);
  if (groups !== sites.length) problems.push(`the matchers hold ${groups} lists, the registry file declares ${sites.length}`);
  for (const site of sites) {
    const where = `${site.address} {${site.name}}`;
    const outer = reg.matchers.get(site.address);
    const group = outer?.groups.find((g) => g.name === site.name && g.list);
    if (!outer || !group?.list) {
      problems.push(`${where}: no matcher reads the list`);
      continue;
    }
    const list = group.list;
    const sep = site.separator;
    const fill = (name: string, type: string): string => {
      const v = samples[type];
      if (v === undefined) problems.push(`${where}: {${name}} has type ${type}, which has no sample`);
      else if (!reg.types.get(type as never)?.test(v)) problems.push(`${where}: the sample ${JSON.stringify(v)} is not a ${type}`);
      return v ?? "";
    };
    const itemSlots = { ...site.slots, [`${site.name}__item`]: (site.slots[site.name] as { list: SlotDef }).list };
    const itemTemplate = `{${site.name}__item}`;
    const items = render(itemTemplate, itemSlots, fill);
    const outerText = (value: string): string => (render(site.template, site.slots, fill).find((r) => r.includes(LIST_HERE)) ?? "").replace(LIST_HERE, value);
    for (const x of items) if (readSlots(list.item, x) === null) problems.push(`${where}: the sample item ${JSON.stringify(x)} doesn't read as an item`);
    for (const x of items)
      for (const y of items)
        if (readSlots(list.item, x + sep + y) !== null) problems.push(`${where}: ${JSON.stringify(x + sep + y)} reads as one item and as two`);
    const value = (n: number): string => Array.from({ length: n }, (_, i) => items[i % items.length]).join(sep);
    // a newline after the last item, which no item type holds, so the template doesn't match
    const failing = (n: number): string => outerText(`${value(n)}\n`);
    if (readSlots(outer, outerText(value(3))) === null) problems.push(`${where}: three sample items don't read as a list`);
    if (readSlots(outer, failing(3)) !== null) problems.push(`${where}: three sample items and a newline read as a list`);
    shapes.push({ label: `${where}: a list whose end doesn't match`, matcher: site.address, texts: LADDER.map(failing), sizes: LADDER, span: [3, 6] });
    for (const [name, def] of Object.entries(itemSlots)) {
      if (typeof def !== "string" || samples[def] === undefined) continue;
      const re = reg.types.get(def as never);
      const h = re ? holding(re, samples[def] as string, sep) : null;
      if (!h || !re) continue;
      const held = (n: number): string => `${h.before}${sep}`.repeat(n) + h.after;
      if (!re.test(held(3))) {
        problems.push(`${where}: {${name}} holds the separator once (${JSON.stringify(held(1))}) but not three times; give ${def} a sample that does`);
        continue;
      }
      const one = render(itemTemplate, itemSlots, (n, t) => (n === name ? HOLD_HERE : fill(n, t))).find((r) => r.includes(HOLD_HERE));
      if (one === undefined) continue;
      const text = (n: number): string => outerText(one.replace(HOLD_HERE, held(n)));
      const v = readSlots(outer, text(3));
      if (v === null || !v.every((x) => x.item === undefined || x.item === 0)) {
        problems.push(`${where}: one item whose {${name}} holds the separator three times doesn't read as one item`);
        continue;
      }
      shapes.push({ label: `${where}: one item whose {${name}} holds the separator`, matcher: site.address, texts: SEPARATORS.map(text), sizes: SEPARATORS, span: [0, 3] });
    }
  }
  return { problems: [...new Set(problems)], shapes, lists: sites.length };
}

/** Bound problems of one shape's times (ms, null for a step not run), each step against the one before, then the span. */
function shapeProblems(shape: Shape, t: Array<number | null>): string[] {
  const out: string[] = [];
  for (let i = 1; i < shape.sizes.length; i++) {
    const p = linearProblem(`${shape.label}, ${shape.sizes[i - 1]} to ${shape.sizes[i]}`, t[i - 1] ?? null, t[i] ?? null, (shape.sizes[i] as number) / (shape.sizes[i - 1] as number));
    if (p) return [p];
  }
  const [a, b] = shape.span;
  const p = linearProblem(`${shape.label}, ${shape.sizes[a]} to ${shape.sizes[b]}`, t[a] ?? null, t[b] ?? null, (shape.sizes[b] as number) / (shape.sizes[a] as number));
  if (p) out.push(p);
  return out;
}

/** CPU ms per call of one shape's texts in TypeScript, null after the first step that grew faster than the bound. */
function timeShape(reg: Registry, shape: Shape): Array<number | null> {
  const m = reg.matchers.get(shape.matcher) as Matcher;
  const t: Array<number | null> = [];
  for (const [i, text] of shape.texts.entries()) {
    const ms = perCall(() => readSlots(m, text));
    t.push(ms);
    const grew = i > 0 && linearProblem("", t[i - 1] ?? null, ms, (shape.sizes[i] as number) / (shape.sizes[i - 1] as number)) !== null;
    if (grew || ms > 1000) {
      while (t.length < shape.texts.length) t.push(null);
      break;
    }
  }
  return t;
}

const REGISTRY_RAW = (): RegistryFile => JSON.parse(readFileSync(REGISTRY_FILE, "utf8")) as RegistryFile;
const LISTS = listShapes(reg, REGISTRY_RAW(), SAMPLE);

describe("every list in the registry", () => {
  it("is found, built from samples of its own templates, and reads one way", () => {
    ok(LISTS.lists >= 3, `${LISTS.lists} lists`);
    deepEqual(LISTS.problems, []);
    ok(LISTS.shapes.length >= LISTS.lists * 2, LISTS.shapes.map((s) => s.label).join("; "));
  });

  it("is read in linear time by the TypeScript reader", () => {
    deepEqual(LISTS.shapes.flatMap((sh) => shapeProblems(sh, timeShape(reg, sh))), []);
  });

  it("would fail the check with the axes label that held \" · \" and the next item (the pattern before the third review)", () => {
    const raw = REGISTRY_RAW();
    (raw.slot_types["figure-phrase"] as { pattern: string }).pattern = "[^\\n]+?";
    const { problems } = listShapes(compileRegistry(raw), raw, SAMPLE);
    ok(problems.includes('pgfplots-data/then/0 {axes}: "title: Loss · title: Loss" reads as one item and as two'), problems.join("\n"));
  });

  it("would fail the check with an item that holds the separator before another item, (?:a;)*ax with \";\"", () => {
    const raw: RegistryFile = {
      format: 1,
      about: "",
      syntax: {},
      inline: { about: "", forms: [] },
      slot_types: { cell: { pattern: "(?:a;)*ax", check: "" } },
      blocks: [{ id: "probe", template: "Probe: {xs}.", slots: { xs: { list: "cell", separator: ";" } } }],
    };
    const r = compileRegistry(raw);
    const { problems, shapes } = listShapes(r, raw, { cell: "ax" });
    deepEqual(problems, []);
    const inner = shapes.filter((sh) => sh.label.includes("holds the separator"));
    deepEqual(inner.map((sh) => sh.label), ["probe {xs}: one item whose {xs__item} holds the separator"]);
    ok(inner.flatMap((sh) => shapeProblems(sh, timeShape(r, sh))).length > 0);
  });
});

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
    ...LISTS.shapes.map((sh) => ({ kind: "matcher", matcher: sh.matcher, texts: sh.texts, sizes: sh.sizes })),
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
  it("on every list in the registry, as the TypeScript reader is timed", () => {
    deepEqual(LISTS.shapes.flatMap((sh, k) => shapeProblems(sh, ms?.[3 + k] ?? [])), []);
  });
  it("on long runs of space inside unclosed widehat(, hat( and binom( (1,000 to 8,000 characters, then 64,000)", () => {
    const t = ms?.[2] ?? [];
    linear("1,000 to 8,000", t[0] ?? null, t[1] ?? null, 8);
    linear("8,000 to 64,000", t[1] ?? null, t[2] ?? null, 8);
  });
});
