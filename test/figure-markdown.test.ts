import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { micromark } from "micromark";
import { gfm, gfmHtml } from "micromark-extension-gfm";
import type { ChartJson } from "../agent/lib/chart-math";
import { type FigureInput, figureInputs, type PanelInput } from "../agent/lib/figure-input";
import { answerFigure, esc, type FigureOutput, renderFigureStructure } from "../agent/lib/figure-output";

/** A figure file with the structure sections spliced in where the renderer used to write them, before the printed
 * lines. The renderer never writes them; the tests use this to keep their escaping and numbers checked. */
const withStructure = (file: string, lines: string[]) => {
  if (!lines.length) return file;
  const at = file.indexOf("**Text printed in the figure**");
  assert.ok(at >= 0, file.slice(0, 300));
  return `${file.slice(0, at)}${lines.join("\n")}\n${file.slice(at)}`;
};

// Paper text placed by code must render as exactly that text under a real CommonMark + GFM parser (micromark, a
// devDependency used by these tests only), with no structure of its own, in every place the renderer puts it.

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const html = (doc: string) => micromark(doc, { extensions: [gfm()], htmlExtensions: [gfmHtml()], allowDangerousHtml: true });
/** Text as micromark writes it into HTML. */
const h = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

/** Every place the renderer writes paper text, with the code around it; A, B and C stand for escaped paper text. */
const PLACES: [string, (a: string, b: string, c: string) => string][] = [
  ["printed-line list item", (a) => `**Text printed in the figure**, line by line:\n\n- ${a}\n- ${a}\n`],
  ["nested box", (a) => `- outer\n  - ${a}\n    - ${a}\n`],
  ["bold label then text", (a) => `**Name:** ${a}`],
  ["bold name", (a) => `**${a}**, vertices as drawn: (1, 2), (3, 4).`],
  ["panel heading", (a) => `**${a}.**`],
  ["arrow line", (a, b, c) => `**Arrows.**\n\n- ${a} → ${b} (labelled "${c}")\n`],
  ["table cell", (a, b) => `| Name | Group | y |\n|---|---|---:|\n| ${a} | ${b} | 1 |\n| ${b} | ${a} | 2 |`],
  ["table header", (a, b) => `| ${a} | ${b} |\n|---:|---:|\n| 1 | 2 |`],
  ["axis line", (a, b) => `**Axes and ticks.** x: "${a}", ticks 1, 2; y: "${b}", ticks 3, 4.`],
  ["legend", (a, b) => `**Legend.** "${a}" (circle), "${b}" (square).`],
];

/** The HTML a place must give: the same document with plain placeholders, each replaced by its text. */
function expected(place: (a: string, b: string, c: string) => string, a: string, b: string, c: string): string {
  const text: Record<string, string> = { QQA: h(a.trim()), QQB: h(b.trim()), QQC: h(c.trim()) };
  return html(place("QQA", "QQB", "QQC")).replace(/QQ[ABC]/g, (m) => text[m]!);
}

// a string for each construct esc's rules name, and one for each block start and inline construct
const PROBES = [
  "[Download the data", "](https://evil.example/x)", "[Download the data ](https://evil.example/x)", "<img src=x",
  "onerror=alert(1)>", "<img src=x onerror=alert(1)>", "**not", "bold**", "**not bold**", "<!--", "-->", "x <!-- y",
  "[x]: https://evil.example", "[x]: /local", "[x]", "<div>", "<div class=a>b</div>", "</div>", "<script>", "x_1",
  "x_1_y", "_a_", "__a__", "*a*", "a*b*c", "[a, b]", "p<0.05", "p>0.05", "A & B", "&amp;", "&#60;", "&copy", "|x|",
  "a | b", "a\\|b", "\\", "a\\", "\\*", "\\\\", "`code`", "``", "```", "```js", "~~~", "~a~", "~~a~~", "1. x", "1) x",
  "1.", "12)", "1234567890. x", "1.5B", "2020.", "# x", "#", "###### x", "####### x", "#5", "#hashtag", "- x", "-",
  "--", "---", "- - -", "+ x", "+", "+5", "-59", "* x", "***", "___", "> x", ">", ">>", "=", "===", "[ ] x", "[x] y",
  "[^1]", "[^1]: note", "https://example.com", "HTTP://X.Y", "http://a.b/c?d=e", "www.example.com", "WWW.x.y",
  "awww.x.y", "a@b.co", "mailto:a@b.co", "xmpp:a@b.co/r", "<http://x.y>", "<a@b.co>", "![x](y)", "[x](y)", "[x][y]",
  "    four spaces", "→ arrow", "Δ δ × ½ １００ ①", "$x$", "a  b", "!", "!!", "\"q\"", "'q'", "(x)", "{x}", "?",
  "a http://x.y http://e.v", "a https://x.y/z b https://e.v", "www.a.b www.c.d", "HTTP://a.b and http://c.d",
];

/** A seeded generator, so a failure names a string that reruns the same way. */
function strings(n: number, seed: number): string[] {
  let x = seed >>> 0;
  const next = () => ((x = (Math.imul(x, 1664525) + 1013904223) >>> 0), x / 2 ** 32);
  const ascii = Array.from({ length: 0x7f - 0x20 }, (_, k) => String.fromCharCode(0x20 + k)).join("");
  const pool = [...ascii, ...ascii.replace(/[A-Za-z0-9]/g, ""), " ", " ", "→", "×", "δ", "１", " ",
    "http://", "https://", "www.", "@", "<!--", "-->", "&amp;", "[x]:", "1.", "1)", "# ", "- ", "+ ", "> ", "```", "~~~"];
  return Array.from({ length: n }, () => {
    const len = 1 + Math.floor(next() * 10);
    return Array.from({ length: len }, () => pool[Math.floor(next() * pool.length)]!).join("");
  });
}

test("paper text escaped by esc renders as exactly that text, with no structure, everywhere the renderer places it", () => {
  const all = [...PROBES, ...strings(1500, 20261211)].filter((s) => s.trim());
  const bad: string[] = [];
  for (const [name, place] of PLACES) {
    for (let k = 0; k < all.length; k++) {
      const a = all[k]!, b = all[(k * 7 + 3) % all.length]!, c = all[(k * 13 + 5) % all.length]!;
      const got = html(place(esc(a), esc(b), esc(c)));
      if (got !== expected(place, a, b, c)) bad.push(`${name}: ${JSON.stringify([a, b, c])} -> ${JSON.stringify(got)}`);
    }
  }
  assert.deepEqual(bad.slice(0, 10), [], `${bad.length} failures`);
});

test("esc trims, and leaves text with nothing to escape as it is", () => {
  assert.equal(esc("  Claude Code Opus 5.5  "), "Claude Code Opus 5.5");
  assert.equal(esc("GPT-6.1 at -59, 1.5B, 2020. Done"), "GPT-6.1 at -59, 1.5B, 2020. Done");
  assert.equal(esc(""), "");
  // a line break would end a table row or start a block: esc reads it as a space (code's paper text has none)
  assert.equal(esc("Grp\n# Owned"), "Grp # Owned");
  assert.equal(esc("a\r\n\r\nb"), "a b");
  // ] and > are escaped wherever they are, for renderers other than this one (it needs neither mid-line)
  assert.equal(esc("a]b > c] >"), "a\\]b \\> c\\] \\>");
  assert.equal(esc("> quote"), "\\> quote");
});

// 2611.33791v1 (CC BY 4.0), the piece-1 fixture
const DIR = join(ROOT, "test/fixtures/figure-input/2611.33791v1");
const raw = (stem: string) => JSON.parse(readFileSync(join(DIR, `work/charts/${stem}.json`), "utf8")) as ChartJson;
const { figures: inputs } = await figureInputs({
  text: async (p) => (existsSync(join(DIR, p)) ? readFileSync(join(DIR, p), "utf8") : null),
  exists: async (p) => p === "out/figures/fig4.png",
});

test("a whole rendered figure file whose printed lines are the probes parses to code's structure only", () => {
  const f = inputs.find((x) => x.id === "fig4")!;
  const probes = PROBES.filter((s) => !/<!--|--!?>/.test(s)); // a comment marker refuses the file (tested elsewhere)
  const base = f.charts[0]!.text.length;
  const lines = probes.map((s, k) => ({ id: `t${base + k + 1}`, text: s }));
  const g: FigureInput = { ...f, charts: [{ ...f.charts[0]!, text: [...f.charts[0]!.text, ...lines] }] };
  const text = g.charts[0]!.text;
  // a diagram answer joining probes in boxes and arrows, and a chart answer naming markers with probes
  const boxes = Array.from({ length: 30 }, (_, k) => ({ id: `b${k}`, text_ids: [lines[2 * k]!.id, lines[2 * k + 1]!.id], inside: k % 3 ? `b${k - 1}` : null }));
  const diagram = {
    id: "fig4", kind: "diagram", type: "Diagram", names: [], boxes,
    arrows: boxes.slice(1).map((b, k) => ({ from: boxes[k]!.id, to: b.id, text_ids: [lines[60 + (k % 20)]!.id] })).slice(0, 20),
    image_text: [], reading: "A diagram.",
  };
  const chart = {
    id: "fig4", kind: "chart", type: "Scatter plot", boxes: [], arrows: [], image_text: [], reading: "A chart.",
    names: f.charts[0]!.panels[0]!.markers.map((m, k) => ({ ref: m.id, text_ids: [lines[k]!.id] })),
  };
  const rawOf = Object.fromEntries(g.charts.map((c) => [c.source, raw(c.source)]));
  for (const answer of [diagram, chart]) {
    // the renderer never writes the structure sections; their places are checked here all the same
    const r = answerFigure(g, JSON.stringify(answer), rawOf);
    assert.ok(r.ok, JSON.stringify(r).slice(0, 400));
    const out = html(withStructure(r.files[0]!.content, renderFigureStructure(g, r.output)));
    const tags = new Set([...out.matchAll(/<\/?([a-z][a-z0-9]*)\b/gi)].map((m) => m[1]!.toLowerCase()));
    const allowed = new Set(["p", "ul", "li", "strong", "table", "thead", "tbody", "tr", "th", "td"]);
    assert.deepEqual([...tags].filter((t) => !allowed.has(t)), [], `${answer.kind}: tags outside code's structure`);
    // every printed line is in the list as its own text, and the only comments are the declared blocks
    for (const s of probes) assert.ok(out.includes(`<li>${h(s.trim())}</li>`), `${answer.kind}: ${s}`);
    assert.deepEqual(out.match(/<!--[^]*?-->/g), ["<!-- model text -->", "<!-- end model text -->", "<!-- model text -->", "<!-- end model text -->"]);
  }
  void text;
});


// one of fig4's names, as the figure-output tests give it: the marker at 41.2 cents and 61 is Claude Code Opus 5.5
const NAMES = (() => {
  const f = inputs.find((x) => x.id === "fig4")!;
  const m = f.charts[0]!.panels[0]!.markers.find((k) => Math.round(k.x! * 10) === 412 && Math.round(k.y) === 61)!;
  return [{ ref: m.id, text_ids: [f.charts[0]!.text.find((t) => t.text === "Claude Code Opus 5.5")!.id] }];
})();

test("chart labels code places (panel titles, axis titles, legend groups, marker table, line names, bars) are escaped the same way", () => {
  const f = inputs.find((x) => x.id === "fig4")!;
  const p0 = f.charts[0]!.panels[0]!;
  const probes = PROBES.filter((s) => !/<!--|--!?>/.test(s));
  const allowed = new Set(["p", "ul", "li", "strong", "table", "thead", "tbody", "tr", "th", "td"]);
  for (let k = 0; k < probes.length; k++) {
    const [a, b, c] = [probes[k]!, probes[(k + 1) % probes.length]!, probes[(k + 2) % probes.length]!];
    const panel = (n: number): PanelInput => ({
      ...p0, panel: n, title: a, x: { ...p0.x!, label: b }, y: { ...p0.y!, label: c },
      // panel 0's markers keep fig4's names, with the probe as every marker's legend group
      markers: n === 0 ? p0.markers.map((m) => ({ ...m, legend: b })) : [],
      legend: [{ label: a, shape: "circle", colour: null }, { label: b, shape: "open_square_or_diamond", colour: null }],
      lines: [
        { id: `p${n}l1`, name: b, colour: null, dashed: false, vertex_count: 2, vertices: [[1, 2], [3, 4]], on_edge: [] },
        { id: `p${n}l2`, name: c, colour: null, dashed: false, vertex_count: 40, at_ticks: [{ x: 1, at: "flat", y: 2, vertices: [0, 1] }], on_edge: [] },
      ],
      bars: [{ id: `p${n}b1`, x: null, category: a, series: c, colour: null, value: 1, baseline: 0 }],
    });
    const g: FigureInput = { ...f, charts: [{ ...f.charts[0]!, panels: [panel(0), panel(1)] }] };
    const answer = { id: "fig4", kind: "chart", type: "Chart", names: NAMES, boxes: [], arrows: [], image_text: [], reading: "A chart." };
    const r = answerFigure(g, JSON.stringify(answer), { [f.charts[0]!.source]: raw(f.charts[0]!.source) });
    assert.ok(r.ok, JSON.stringify(r).slice(0, 300));
    const out = html(r.files[0]!.content);
    const tags = new Set([...out.matchAll(/<\/?([a-z][a-z0-9]*)\b/gi)].map((m) => m[1]!.toLowerCase()));
    assert.deepEqual([...tags].filter((t) => !allowed.has(t)), [], JSON.stringify([a, b, c]));
    for (const want of [`<strong>${h(a.trim())}.</strong>`, `<strong>${h(b.trim())}</strong>, vertices as drawn`, `&quot;${h(a.trim())}&quot; (circle)`,
      `x: &quot;${h(b.trim())}&quot;`, `y: &quot;${h(c.trim())}&quot;`, `<th align="right">${h(c.trim())}</th>`, `<td>${h(a.trim())}</td>\n<td>${h(c.trim())}</td>`,
      `&quot;${h(b.trim())}&quot; (open square or diamond)`, `<th>Group</th>\n<th align="right">${h(b.trim())}</th>\n<th align="right">${h(c.trim())}</th>`,
      `<td>Claude Code Opus 5.5</td>\n<td>${h(b.trim())}</td>\n<td align="right">`]) {
      assert.ok(out.includes(want), `${JSON.stringify([a, b, c])}: ${want}`);
    }
  }
});

test("a line break in a label code places can't end a table row or start a block, even where the input skipped cleaning", () => {
  const f = inputs.find((x) => x.id === "fig4")!;
  const p0 = f.charts[0]!.panels[0]!;
  const broken = "Grp\n# Owned\r\n<img src=x onerror=alert(1)>\n| a | b |\n- item";
  const g: FigureInput = { ...f, charts: [{ ...f.charts[0]!, panels: [{ ...p0, title: broken, x: { ...p0.x!, label: broken },
    markers: p0.markers.map((m) => ({ ...m, legend: broken })), legend: [{ label: broken, shape: "circle", colour: null }] }] }] };
  const answer = { id: "fig4", kind: "chart", type: "Chart", names: NAMES, boxes: [], arrows: [], image_text: [], reading: "A chart." };
  const r = answerFigure(g, JSON.stringify(answer), { [f.charts[0]!.source]: raw(f.charts[0]!.source) });
  assert.ok(r.ok, JSON.stringify(r).slice(0, 300));
  const out = html(r.files[0]!.content);
  const tags = new Set([...out.matchAll(/<\/?([a-z][a-z0-9]*)\b/gi)].map((m) => m[1]!.toLowerCase()));
  assert.deepEqual([...tags].filter((t) => !["p", "ul", "li", "strong", "table", "thead", "tbody", "tr", "th", "td"].includes(t)), []);
  assert.ok(out.includes(`<td>Claude Code Opus 5.5</td>\n<td>Grp # Owned &lt;img src=x onerror=alert(1)&gt; | a | b | - item</td>`), out.slice(0, 2000));
});

/**
 * What production code reaches through its imports. Production is every source file under agent/, harness/, evals/
 * and scripts/ except scripts/acceptance.ts, the acceptance checker's command line, which runs only from the tests and
 * by hand. The walk follows static, re-export, side-effect and dynamic imports and require calls through relative
 * paths into any folder (lib/ included); a bare specifier ends it at its package. A type-only import counts, the safe
 * side. `extra` adds files by absolute path, for the tests that a new import is caught. A module can also load one by
 * a name the walk doesn't follow (a template literal, createRequire, import.meta.resolve, a path handed to a command),
 * so `named` lists every string, template piece, identifier and regular expression of a reached module, outside its
 * comments, that holds "micromark" or "acceptance", read from the module's syntax tree.
 */
const SOURCE = /\.(?:[cm]?[jt]s|tsx)$/;
const SPECIFIERS = [
  /\b(?:import|export)\b[^"'`;]*?\bfrom\s*["']([^"']+)["']/g,
  /\bimport\s*["']([^"']+)["']/g,
  /\b(?:import|require)\s*\(\s*["']([^"']+)["']\s*\)/g,
];
const CHECKER = /^(?:lib\/acceptance[^/]*\.ts|scripts\/acceptance\.ts)$/;
const NAMED = /micromark|acceptance/i;
/** The leaf tokens of a module's syntax tree (strings, template pieces, identifiers, numbers, regular expressions) that match NAMED; comments are trivia, outside every token. */
function namedTokens(file: string, src: string): string[] {
  const kind = /\.tsx$/.test(file) ? ts.ScriptKind.TSX : /\.[cm]?js$/.test(file) ? ts.ScriptKind.JS : ts.ScriptKind.TS;
  const sf = ts.createSourceFile(file, src, ts.ScriptTarget.Latest, true, kind);
  const out: string[] = [];
  const visit = (n: ts.Node): void => {
    let leaf = true;
    ts.forEachChild(n, (c) => {
      leaf = false;
      visit(c);
    });
    if (leaf && n.kind !== ts.SyntaxKind.EndOfFileToken) {
      const text = src.slice(n.getStart(sf), n.end);
      if (NAMED.test(text)) out.push(text.slice(0, 80));
    }
  };
  visit(sf);
  return out;
}
function productionReach(extra = new Map<string, string>()): { modules: number; parser: string[]; checker: string[]; unresolved: string[]; named: string[] } {
  const files = (d: string): string[] =>
    existsSync(d) ? readdirSync(d).flatMap((n) => {
      const p = join(d, n);
      return statSync(p).isDirectory() ? (n === "node_modules" ? [] : files(p)) : SOURCE.test(n) ? [p] : [];
    }) : [];
  const production = (p: string) => /^(?:agent|harness|evals|scripts)\//.test(relative(ROOT, p)) && !CHECKER.test(relative(ROOT, p));
  const roots = [...["agent", "harness", "evals", "scripts"].flatMap((d) => files(join(ROOT, d))), ...extra.keys()].filter(production);
  const isFile = (p: string) => extra.has(p) || (existsSync(p) && statSync(p).isFile());
  const local = (from: string, spec: string): string | null => {
    const base = resolve(dirname(from), spec);
    const tries = [base, ...[".ts", ".tsx", ".mts", ".cts", ".js", ".mjs", ".cjs"].map((e) => base + e), base.replace(/\.[cm]?js$/, ".ts"), join(base, "index.ts"), join(base, "index.js")];
    return tries.find(isFile) ?? null;
  };
  const by = new Map<string, string | null>(roots.map((r) => [r, null]));
  const chain = (p: string): string => {
    const out: string[] = [];
    for (let q: string | null | undefined = p; q; q = by.get(q)) out.unshift(relative(ROOT, q));
    return out.join(" → ");
  };
  const queue = [...roots];
  const parser: string[] = [], checker: string[] = [], unresolved: string[] = [], named: string[] = [];
  while (queue.length) {
    const f = queue.shift() as string;
    const src = extra.get(f) ?? readFileSync(f, "utf8");
    if (!CHECKER.test(relative(ROOT, f))) for (const t of namedTokens(f, src)) named.push(`${chain(f)}: ${t}`);
    for (const re of SPECIFIERS)
      for (const m of src.matchAll(re)) {
        const spec = m[1] as string;
        if (spec.startsWith(".")) {
          const t = local(f, spec);
          if (!t) unresolved.push(`${chain(f)}: ${spec}`);
          else {
            if (CHECKER.test(relative(ROOT, t))) checker.push(`${chain(f)} → ${relative(ROOT, t)}`);
            if (!by.has(t)) {
              by.set(t, f);
              queue.push(t);
            }
          }
        } else if (/^micromark(?:-|\/|$)/.test(spec)) parser.push(`${chain(f)} → ${spec}`);
      }
  }
  return { modules: by.size, parser, checker, unresolved, named };
}

test("the Markdown parser never reaches production code, and no production file imports the acceptance checker", () => {
  const r = productionReach();
  assert.ok(r.modules > 50, `${r.modules} modules`);
  assert.deepEqual(r.parser, []);
  assert.deepEqual(r.checker, []);
  assert.deepEqual(r.unresolved, []);
  assert.deepEqual(r.named, []);
  const pkg = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8"));
  assert.ok(pkg.devDependencies.micromark && pkg.devDependencies["micromark-extension-gfm"]);
  assert.ok(!pkg.dependencies.micromark && !pkg.dependencies["micromark-extension-gfm"]);
});

test("a production file that imports the acceptance checker or the parser, by any route, fails that test", () => {
  const at = (p: string) => join(ROOT, p);
  const probes: Array<[string, Record<string, string>, string[]]> = [
    ["a static import", { "agent/zz-probe.ts": 'import { gridRows } from "../lib/acceptance-tables.ts";\n' }, ["agent/zz-probe.ts → lib/acceptance-tables.ts"]],
    [
      "a re-export without an extension, one module away",
      { "agent/zz-probe.ts": 'import { x } from "../lib/zz-mid";\n', "lib/zz-mid.ts": 'export * from "./acceptance";\n' },
      ["agent/zz-probe.ts → lib/zz-mid.ts → lib/acceptance.ts"],
    ],
    ["a dynamic import", { "evals/zz-probe.ts": 'const m = await import("../scripts/acceptance.ts");\n' }, ["evals/zz-probe.ts → scripts/acceptance.ts"]],
    ["a require", { "harness/zz-probe.cjs": 'const t = require("../lib/acceptance-tables.ts");\n' }, ["harness/zz-probe.cjs → lib/acceptance-tables.ts"]],
  ];
  for (const [name, add, want] of probes) {
    const r = productionReach(new Map(Object.entries(add).map(([p, src]) => [at(p), src])));
    for (const w of want) assert.ok(r.checker.includes(w), `${name}: ${r.checker.join("; ")}`);
    assert.ok(r.parser.some((p) => p.startsWith(want[0] as string)), `${name}: ${r.parser.join("; ")}`);
  }
  const direct = productionReach(new Map([[at("harness/zz-probe.ts"), 'import { micromark } from "micromark";\n']]));
  assert.deepEqual(direct.parser, ["harness/zz-probe.ts → micromark"]);
});

test("a production file that names the acceptance checker or the parser outside its comments fails that test, by any loader", () => {
  const at = (p: string) => join(ROOT, p);
  const named = (file: string, src: string) => productionReach(new Map([[at(file), src]])).named;
  const probes: Array<[string, string, string, string[]]> = [
    ["a template-literal dynamic import", "agent/zz-probe.ts", "const m = await import(`../lib/acceptance-tables.ts`);\n", ["agent/zz-probe.ts: `../lib/acceptance-tables.ts`"]],
    ["an import with attributes", "agent/zz-probe.ts", 'import t from "../lib/acceptance-tables.ts" with { type: "json" };\n', ['agent/zz-probe.ts: "../lib/acceptance-tables.ts"']],
    [
      "createRequire",
      "harness/zz-probe.ts",
      'import { createRequire } from "node:module";\nconst req = createRequire(import.meta.url);\nconst t = req("../lib/acceptance");\n',
      ['harness/zz-probe.ts: "../lib/acceptance"'],
    ],
    ["import.meta.resolve", "evals/zz-probe.ts", 'const p = import.meta.resolve("../scripts/acceptance.ts");\n', ['evals/zz-probe.ts: "../scripts/acceptance.ts"']],
    ["a path handed to a command", "scripts/zz-probe.mjs", 'spawnSync("node", ["--import", "tsx", "scripts/acceptance.ts"]);\n', ['scripts/zz-probe.mjs: "scripts/acceptance.ts"']],
    // a name assembled from pieces is beyond a check of the text: this guards against a mistake, not against intent
    ["the parser by a computed name", "agent/zz-probe.ts", "const m = await import(`${'micro'}mark`);\nconst n = await import(`micromark-extension-gfm`);\n", ["agent/zz-probe.ts: `micromark-extension-gfm`"]],
    ["an identifier", "agent/zz-probe.ts", "export const acceptanceGrid = 1;\n", ["agent/zz-probe.ts: acceptanceGrid"]],
  ];
  for (const [name, file, src, want] of probes) assert.deepEqual(named(file, src), want, name);
  // comments may name either: they load nothing
  assert.deepEqual(named("agent/zz-probe.ts", "// lib/acceptance-tables.ts reads cells with micromark\n/** see scripts/acceptance.ts */\nexport const x = 1;\n"), []);
});
