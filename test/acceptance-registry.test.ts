import { deepEqual, equal, ok, throws } from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, it } from "node:test";
import { micromark } from "micromark";
import { type MdBlock, mdBlocks } from "../lib/acceptance-blocks.ts";
import {
  blockText,
  compileRegistry,
  foldInline,
  headMatches,
  loadRegistry,
  lookaheadsOptional,
  parseTemplate,
  readPaper,
  readSlots,
  REGISTRY_FILE,
  RegistryError,
  SLOT_TYPES,
  isWordChar,
  type Piece,
  type Matcher,
  type Registry,
  type SlotDef,
} from "../lib/acceptance-registry.ts";
import { hasPython, runPython } from "./support/python.ts";

const here = (p: string): string => fileURLToPath(new URL(p, import.meta.url));
const reg = loadRegistry();
const raw = JSON.parse(readFileSync(REGISTRY_FILE, "utf8"));

interface Case {
  text: string;
  matcher?: string;
  expect: string[] | Array<[string, string, string]> | null;
}
interface Fixture {
  base: unknown;
  cases: Case[];
  inline: Array<{ text: string; expect: string }>;
  types: Array<{ type: string; value: string; matches: boolean }>;
  rejects: Array<{ why: string; registry: unknown }>;
}
const fx: Fixture = JSON.parse(readFileSync(here("./fixtures/ground-truth/blocks/conformance.json"), "utf8"));

/** The extractor's paper.md for the six fixture papers, by route (provenance in test/fixtures/README.md). */
const PAPERS = ["2611.26897v1", "2611.27106v1", "2611.27139v1", "2611.33402v1", "2611.33791v1", "2611.33896v1"];
const BUNDLES = ["pdf-route", "tex-route"].flatMap((route) =>
  PAPERS.map((id) => ({ name: `${route}/${id}`, md: readFileSync(here(`./fixtures/bundles/paper-md/${route}/${id}.md`), "utf8") })),
);

// ---------------------------------------------------------------- synthetic instances of every template

/** A value of each slot type, each matching its type's pattern. */
const SAMPLES: Record<string, string> = {
  text: "Sample words",
  "figure-text": "axis label",
  int: "3",
  "plot-value": "0.25",
  version: "2.5.1",
  "equation-id": "eq4",
  "figure-source-id": "fig2",
  page: "7",
  "page-list": "3, 5",
  pages: "21",
  "arxiv-id": "2611.00001v1",
  submitted: "2026-11-20",
  updated: "2026-11-24",
  categories: "cs.CL; cs.LG",
  licence: "http://creativecommons.org/licenses/by/4.0/",
  "arxiv-comment": "12 pages",
  authors: "Ada Lovelace, Alan Turing",
  "arxiv-title": "A Sample Title",
  "source-file": "2611.00001v1.pdf",
  "bundle-path": "figures/fig1.png",
  "bundle-paths": "`figures/fig1.png`, `figures/fig1b.png`",
  "figure-number": "3",
  "figure-label": "Figure 3",
  "figure-page": "4",
  "figure-phrase": "Cost per build ($)",
  "plot-header": "series 4",
  "table-number": "2",
  "column-number": "3",
  "table-label": "Table 2",
  "table-page": "6",
  cell: "0.81",
  column: "Accuracy",
  "equation-number": "5",
  "cite-label": "12",
};

function expand(pieces: Piece[], slots: Record<string, SlotDef>, k: number, optional: boolean): string {
  return pieces
    .map((p) => {
      if ("lit" in p) return p.lit;
      if ("opt" in p) return optional ? expand(p.opt, slots, k, optional) : "";
      return value(slots[p.slot] as SlotDef, slots, k, optional);
    })
    .join("");
}

function value(def: SlotDef, slots: Record<string, SlotDef>, k: number, optional: boolean): string {
  if (typeof def === "string") return SAMPLES[def] as string;
  if ("enum" in def) return expand(parseTemplate(def.enum[k % def.enum.length] as string, "sample"), slots, k, optional);
  return [k, k + 1].map((j) => value(def.list, slots, j, optional)).join(def.separator);
}

/** Instances of a template: every enum alternative at least once, with every optional part present and absent. */
function instances(template: string, slots: Record<string, SlotDef>): string[] {
  const widest = (d: SlotDef): number => (typeof d === "string" ? 1 : "enum" in d ? d.enum.length : widest(d.list) + 1);
  const n = Math.max(2, ...Object.values(slots).map(widest));
  const out = new Set<string>();
  for (let k = 0; k < n; k++) for (const optional of [true, false]) out.add(expand(parseTemplate(template, "sample"), slots, k, optional));
  return [...out];
}

interface Part {
  list?: string;
  template?: string;
  slots?: Record<string, SlotDef>;
  repeat?: Part[];
}
const generated: Case[] = [];
for (const b of raw.blocks as Array<{ id: string; template: string; slots?: Record<string, SlotDef>; then?: Part[] }>) {
  for (const text of instances(b.template, b.slots ?? {})) generated.push({ text, expect: [b.id] });
  const walk = (parts: Part[], at: string): void =>
    parts.forEach((p, k) => {
      const address = `${at}/${k}`;
      const t = p.list ?? p.template;
      if (t !== undefined) for (const text of instances(t, p.slots ?? {})) generated.push({ text, matcher: address, expect: [] });
      if (p.repeat) walk(p.repeat, `${address}/repeat`);
    });
  walk(b.then ?? [], `${b.id}/then`);
}

const TS = (r: Registry, c: Case): unknown =>
  c.matcher === undefined
    ? r.forms.filter((f) => readSlots(f.head, c.text) !== null).map((f) => f.def.id)
    : (readSlots(r.matchers.get(c.matcher) ?? fail(`no matcher ${c.matcher}`), c.text)?.map((s) => [s.name, s.type, s.value]) ?? null);
function fail(m: string): never {
  throw new Error(m);
}

// ---------------------------------------------------------------- loading

describe("the extractor's block registry", () => {
  it("loads, every template compiled", () => {
    equal(reg.forms.length, raw.blocks.length);
    for (const f of reg.forms) ok(f.head.re instanceof RegExp, f.def.id);
    ok(reg.matchers.has("figure-text-vector/then/0/repeat/1"));
  });

  it("declares exactly the slot types acceptance checks", () => {
    deepEqual(Object.keys(raw.slot_types).sort(), [...SLOT_TYPES].sort());
    for (const [t, sample] of Object.entries(SAMPLES)) ok(new RegExp(`^(?:${raw.slot_types[t].pattern})$`, "u").test(sample), t);
    deepEqual(Object.keys(SAMPLES).sort(), [...SLOT_TYPES].sort());
  });

  it("refuses a registry with any defect the fixture lists", () => {
    compileRegistry(fx.base);
    for (const r of fx.rejects) throws(() => compileRegistry(r.registry), RegistryError, r.why);
  });

  it("loads an inline form whose lookahead can't make it match the empty string, reading each lookahead as optional", () => {
    const r = structuredClone(fx.base) as { inline: { forms: unknown[] } };
    r.inline.forms = [
      { id: "f", form: "a(?=b)", reads: "x", means: "m", starts_word: true },
      { id: "g", form: "(?!x)[yz]+", reads: "x", means: "m" },
    ];
    equal(foldInline(compileRegistry(r), "ab yzx"), "xb xx");
    // a class and an escaped parenthesis stay as they are; the groups keep their numbers
    equal(lookaheadsOptional("(?=(a|b))[c(?=]*\\(?=x)"), "(?:(?=(a|b))|)[c(?=]*\\(?=x)");
    equal(lookaheadsOptional("[^)]((?!q)r)"), "[^)]((?:(?!q)|)r)");
  });

  it("refuses a slot type acceptance has no check for", () => {
    const r = structuredClone(raw);
    r.slot_types.colour = { pattern: "[a-z]+", check: "none" };
    throws(() => compileRegistry(r), /acceptance has no check for it/);
  });

  it("accepts model_text when it is declared", () => {
    const r = structuredClone(raw);
    r.model_text = { open: "<!-- model -->", close: "<!-- /model -->" };
    const md = "Paper text.\n\n<!-- model -->\nWritten by the model.\n<!-- /model -->\n\nMore paper text.";
    const reading = readPaper(compileRegistry(r), md);
    deepEqual(
      reading.segments.map((s) => [s.block.start, s.block.lines.join("\n")]),
      [
        [0, "Paper text."],
        [6, "More paper text."],
      ],
    );
  });
});

// ---------------------------------------------------------------- conformance with Python

describe("the registry read in Python", { skip: !hasPython && "no python3" }, () => {
  const cases = [...fx.cases, ...generated];
  const run = runPython([here("./support/blocks_conformance.py"), REGISTRY_FILE, "-"], { input: JSON.stringify({ ...fx, cases }) });
  const py = run.status === 0 ? JSON.parse(run.stdout) : null;

  it("loads the registry, and refuses each defective one", () => {
    equal(run.status, 0, run.stderr);
    equal(py.load, "ok");
    equal(py.base, null);
    fx.rejects.forEach((r, i) => ok(typeof py.rejects[i] === "string", `Python loaded: ${r.why}`));
  });

  it("knows exactly TypeScript's slot types, and refuses each defective registry for the same reason", () => {
    deepEqual(py.slot_types, [...SLOT_TYPES]);
    // a pattern that doesn't compile is reported with each engine's own message, which differ
    const reason = (m: string): string => m.replace(/(doesn't compile) \(.*\)$/, "$1");
    fx.rejects.forEach((r, i) => {
      let ts = "(loads)";
      try {
        compileRegistry(r.registry);
      } catch (e) {
        ts = (e as Error).message;
      }
      equal(reason(String(py.rejects[i])), reason(ts), r.why);
    });
  });

  it("reads every code point both runtimes assign as a word character, or not, as TypeScript does (inline forms' starts_word)", (t) => {
    const sweep = runPython([here("./support/blocks_conformance.py"), REGISTRY_FILE, "-"], { input: JSON.stringify({ cases: [], unicode: true }) });
    equal(sweep.status, 0, sweep.stderr);
    const u = JSON.parse(sweep.stdout).unicode as { version: string; word: Array<[number, number]>; assigned: Array<[number, number]> };
    const py = new Uint8Array(0x110000);
    for (const [a, b] of u.word) py.fill(1, a, b + 1);
    // a code point one runtime's Unicode version hasn't assigned yet (Python 3.12 has 15.0) is read by its own data there
    const both = new Uint8Array(0x110000);
    for (const [a, b] of u.assigned) both.fill(1, a, b + 1);
    const differ: number[] = [];
    let compared = 0;
    for (let c = 0; c <= 0x10ffff; c++) {
      if (c >= 0xd800 && c <= 0xdfff) continue;
      const ch = String.fromCodePoint(c);
      if (both[c] !== 1 || /\p{Cn}/u.test(ch)) continue;
      compared++;
      if (isWordChar(ch) !== (py[c] === 1)) differ.push(c);
    }
    ok(compared > 150_000, `${compared} code points compared`);
    t.diagnostic(`Unicode ${process.versions.unicode} in Node (ICU ${process.versions.icu}), ${u.version} in Python; ${compared} assigned in both, ${differ.length} read differently`);
    deepEqual(differ.slice(0, 50).map((c) => `U+${c.toString(16).toUpperCase().padStart(4, "0")}`), [], `${differ.length} code points differ`);
  });

  it("reads every conformance case as the fixture expects, as TypeScript does", () => {
    fx.cases.forEach((c, i) => {
      const got = c.matcher === undefined ? py.cases[i].heads : py.cases[i].slots;
      deepEqual(got, c.expect, `Python: ${c.text.slice(0, 80)}`);
      deepEqual(TS(reg, c), c.expect, `TypeScript: ${c.text.slice(0, 80)}`);
    });
  });

  it("reads every generated instance alike", () => {
    generated.forEach((c, k) => {
      const i = fx.cases.length + k;
      const got = c.matcher === undefined ? py.cases[i].heads : py.cases[i].slots;
      deepEqual(got, TS(reg, c), c.text.slice(0, 120));
    });
  });

  it("reads each slot type's pattern as the fixture expects, as TypeScript does", () => {
    ok(fx.types.length > 0);
    fx.types.forEach((c, i) => {
      equal(py.types[i], c.matches, `Python: ${c.type} "${c.value}"`);
      equal((reg.types.get(c.type as never) as RegExp).test(c.value), c.matches, `TypeScript: ${c.type} "${c.value}"`);
    });
  });

  it("folds the inline notation as the fixture expects", () => {
    fx.inline.forEach((c, i) => {
      equal(py.inline[i], c.expect, `Python: ${c.text}`);
      equal(foldInline(reg, c.text), c.expect, `TypeScript: ${c.text}`);
    });
  });
});

// ---------------------------------------------------------------- overlap and counts

describe("the registry's forms", () => {
  it("each generated instance is one Markdown block that matches its own form and no other", () => {
    for (const c of generated) {
      const blocks = mdBlocks(c.text);
      equal(blocks.length, 1, `not one block: ${c.text.slice(0, 120)}`);
      equal(blockText(blocks[0] as (typeof blocks)[number]), c.text);
      if (c.matcher === undefined) deepEqual(headMatches(reg, blocks[0] as (typeof blocks)[number]).map((h) => h.id), c.expect, c.text.slice(0, 120));
      else {
        ok(readSlots(reg.matchers.get(c.matcher) as never, c.text) !== null, `${c.matcher}: ${c.text.slice(0, 120)}`);
        deepEqual(headMatches(reg, blocks[0] as (typeof blocks)[number]).map((h) => h.id), [], `a then part reads as a head: ${c.text.slice(0, 120)}`);
      }
    }
  });

  it("no block of the fixture bundles matches two forms", () => {
    for (const b of BUNDLES)
      for (const block of mdBlocks(b.md)) ok(headMatches(reg, block).length <= 1, `${b.name} line ${block.start + 1}: ${headMatches(reg, block).map((h) => h.id)}`);
  });

  /**
   * Each line pattern finds the lines that look like the forms it names, loosely; the forms' templates must match
   * exactly that many blocks. A line a writer changed, or a template too narrow for what the writer writes, shows as
   * a difference. Every form is in exactly one family.
   */
  const FAMILIES: Array<[RegExp, string[]]> = [
    [/^> \*\*Extraction note:\*\* /, ["provenance-note", "no-transcription", "pgfplots-check"]],
    [/^\*\*(arXiv|Source):\*\* /, ["header-arxiv", "header-source"]],
    [/^\*\*Title in the arXiv metadata/, ["title-in-metadata"]],
    [/^\*\*Author block as printed/, ["author-block-label"]],
    [/^\*\*[^*]+ \(as printed\):\*\*/, ["title-block-field"]],
    [/^\*\*Printed in the page-1 margin/, ["page-1-margin"]],
    [/^\*\*Title-block footnotes/, ["title-block-footnotes"]],
    [/^\*Extracted by the PDF route/, ["pdf-route"]],
    [/^> \*\*Scanned PDF:/, ["scanned-pdf"]],
    [/^> \*\*Repaired text layer:/, ["repaired-text-layer"]],
    [/^> \*\*Unknown glyphs:/, ["unknown-glyphs"]],
    [/^\*\*Figure [^(]/, ["figure-head"]],
    [/^\*\*(Figure|Table) \(unnumbered\)/, ["unnumbered-head"]],
    [/^\*Printed label: /, ["figure-label-pdf", "table-label-pdf"]],
    [/^\*Images?[ :]/, ["figure-label-tex", "unnumbered-image"]],
    [/^Text printed inside the figure/, ["figure-text-pdf", "figure-text-vector"]],
    [/^> [0-9]+ text lines? /, ["unreadable-font"]],
    [/^\*Table printed with the figure/, ["figure-legend-table"]],
    [/^Data points copied exactly/, ["pgfplots-data"]],
    [/^\*\*Table [^(]/, ["table-head"]],
    [/^\*Data: /, ["table-data"]],
    [/^\*Merged cells/, ["merged-cells"]],
    [/^\*\*Eq\. /, ["equation-head"]],
    [/^\*\*Unnumbered equation /, ["equation-unnumbered-head"]],
    [/^\*Automatic rendering/, ["rendering-checked", "rendering-unverifiable", "rendering-unchecked"]],
    [/^\*Crop of the printed display/, ["crop-line"]],
    // only a numbered list has keys; an author-year key the TeX route writes ("**[Agno, 2026]**") is paper text
    [/^- \*\*\[[0-9]+\]\*\* /, ["reference-key"]],
  ];

  it("puts every form in exactly one line-pattern family", () => {
    deepEqual(FAMILIES.flatMap(([, ids]) => ids).sort(), reg.forms.map((f) => f.def.id).sort());
  });

  it("lists the pdf-route note's reasons and no-engine wording as assemble_pdf.py writes them", { skip: !hasPython }, () => {
    // the writer builds the note inline: read its two conditional expressions from the source, so a change to the
    // wording fails here and not only in a grade
    const read = runPython([
      "-c",
      [
        "import ast, json, sys",
        "out = {}",
        "for n in ast.walk(ast.parse(open(sys.argv[1], encoding='utf-8').read())):",
        "    if isinstance(n, ast.IfExp) and ast.unparse(n.test) == 'proposals is None':",
        "        out.setdefault('engine', []).append(n.body.value)",
        "    if isinstance(n, ast.IfExp) and ast.unparse(n.test) == \"(R / 'no_tex_source').exists()\":",
        "        out.setdefault('why', []).append([n.body.value, n.orelse.value])",
        "print(json.dumps(out))",
      ].join("\n"),
      here("../agent/subagents/extractor/sandbox/workspace/paper_extract/harness/assemble_pdf.py"),
    ]);
    equal(read.status, 0, read.stderr);
    const got = JSON.parse(read.stdout) as { engine?: string[]; why?: string[][] };
    const form = (raw.blocks as Array<{ id: string; slots: Record<string, { enum: string[] }> }>).find((f) => f.id === "pdf-route");
    deepEqual(got.engine, ["as printed in the PDF, placed from its layout; no LaTeX"]);
    ok(form?.slots.engine?.enum.includes((got.engine as string[])[0] as string), "the engine enum lists the writer's no-engine wording");
    deepEqual(got.why, [form?.slots.why?.enum]);
  });

  it("read an author-year key as no form: 52 of them in 2611.27106v1's TeX bundle, none in its PDF bundle", () => {
    const keyed = (name: string) => (BUNDLES.find((x) => x.name === name) as { md: string }).md.split("\n").filter((l) => /^- \*\*\[[^\]0-9][^\]]*\]\*\* /.test(l));
    equal(keyed("tex-route/2611.27106v1").length, 52);
    equal(keyed("pdf-route/2611.27106v1").length, 0);
    for (const l of keyed("tex-route/2611.27106v1")) equal(headMatches(reg, mdBlocks(l)[0] as MdBlock).length, 0, l);
  });

  /**
   * Lines of the fixture bundles in a wording the writer no longer writes, so no form matches them: the pdf-route
   * note's engine before #59 ("no LaTeX engine (not installed (…))"). The bundles are rebuilt from main after this
   * checker merges.
   */
  const RETIRED = /^\*Extracted by the PDF route: .* Equations: no LaTeX engine \(/;

  it("match as many blocks of each fixture bundle as their line patterns find", () => {
    for (const b of BUNDLES) {
      const heads = new Map<string, number>();
      for (const block of mdBlocks(b.md)) for (const h of headMatches(reg, block)) heads.set(h.id, (heads.get(h.id) ?? 0) + 1);
      const all = b.md.split("\n");
      const retired = all.filter((l) => RETIRED.test(l));
      for (const l of retired) equal(headMatches(reg, mdBlocks(l)[0] as MdBlock).length, 0, `${b.name}: ${l.slice(0, 80)}`);
      equal(retired.length, b.name.startsWith("pdf-route/") ? 1 : 0, `${b.name}: retired note lines`);
      const lines = all.filter((l) => !RETIRED.test(l));
      for (const [re, ids] of FAMILIES)
        equal(
          ids.reduce((n, id) => n + (heads.get(id) ?? 0), 0),
          lines.filter((l) => re.test(l)).length,
          `${b.name}: ${ids.join(", ")} (${re})`,
        );
    }
  });

  it("read the fixture bundles with no problem", () => {
    for (const b of BUNDLES) deepEqual(readPaper(reg, b.md).problems, [], b.name);
  });
});

// ---------------------------------------------------------------- reading paper.md

describe("reading paper.md against the registry", () => {
  const head = "Text printed inside the figure, machine-extracted from the PDF text layer in block order (positions and meaning not interpreted):";

  it("ends a figure-text list at a blank line, where CommonMark would join the body list after it", () => {
    const md = `**Figure 2.** A caption.\n\n${head}\n\n- Seed tasks\n- 14 seeds\n\n- a body item\n`;
    // one list to a CommonMark parser; the writers write a figure's list tight, so the blank line ends it here
    equal(micromark(md).match(/<ul>/g)?.length, 1);
    const r = readPaper(reg, md);
    deepEqual(r.problems, []);
    deepEqual(
      r.segments.map((s) => [s.form, s.part ?? null, s.slots.map((v) => v.value).join("|"), s.scope]),
      [
        ["figure-head", "head", "2|A caption.", { kind: "figure", number: "2" }],
        ["figure-text-pdf", "head", "", { kind: "figure", number: "2" }],
        ["figure-text-pdf", "list", "Seed tasks", { kind: "figure", number: "2" }],
        ["figure-text-pdf", "list", "14 seeds", { kind: "figure", number: "2" }],
        [null, null, "", { kind: "figure", number: "2" }],
      ],
    );
  });

  it("reports a form whose then part is missing", () => {
    const r = readPaper(reg, `${head}\n\n+ written with a bullet the list doesn't take\n`);
    deepEqual(r.problems, [{ line: 1, form: "figure-text-pdf", problem: "then[0] (list) is missing or doesn't match the next block" }]);
    equal(r.segments[1]?.form, null);
  });

  /**
   * The figure text assemble.py's vector_text_block writes for a figure with two vector panels, run from the writer's
   * own source: the script runs on import, so the function is taken out with Python's ast and run on its own.
   */
  const writerPanels = (): string => {
    const run = runPython([
      "-c",
      [
        "import ast, json, pathlib, sys, tempfile",
        "tree = ast.parse(open(sys.argv[1], encoding='utf-8').read())",
        "fn = next(n for n in tree.body if isinstance(n, ast.FunctionDef) and n.name == 'vector_text_block')",
        "with tempfile.TemporaryDirectory() as d:",
        "    W = pathlib.Path(d)",
        "    (W / 'charts').mkdir()",
        "    for stem, lines in (('left', ['Accuracy', 'x^{2}']), ('right', ['Steps'])):",
        "        (W / 'charts' / (stem + '.json')).write_text(json.dumps({'text_blocks': [{'text': t} for t in lines]}))",
        "    ns = {'json': json, 'pathlib': pathlib, 'W': W}",
        "    exec(compile(ast.Module([fn], []), 'assemble.py', 'exec'), ns)",
        "    print(ns['vector_text_block']({'id': 'fig4', 'sources': ['figures/left.pdf', 'figures/right.pdf']}))",
      ].join("\n"),
      here("../agent/subagents/extractor/sandbox/workspace/paper_extract/harness/assemble.py"),
    ]);
    equal(run.status, 0, run.stderr);
    return run.stdout.replace(/\n$/, "");
  };

  it("writes each line of a panel block in the registry's forms (TeX writer)", { skip: !hasPython }, () => {
    const [head, blank, ...lines] = writerPanels().split("\n");
    equal(blank, "");
    deepEqual(headMatches(reg, mdBlocks(head as string)[0] as MdBlock).map((h) => h.id), ["figure-text-vector"]);
    const panel = reg.matchers.get("figure-text-vector/then/0/repeat/0") as Matcher;
    const item = reg.matchers.get("figure-text-vector/then/0/repeat/1") as Matcher;
    deepEqual(
      lines.map((l) => (readSlots(panel, l) ?? readSlots(item, l))?.map((v) => `${v.type}=${v.value}`).join("|") ?? `no form: ${l}`),
      ["int=1|bundle-path=figures/left.pdf", "figure-text=Accuracy", "figure-text=x^{2}", "int=2|bundle-path=figures/right.pdf", "figure-text=Steps"],
    );
  });

  it("reads a panel block whole as the TeX writer writes it", {
    skip: !hasPython,
    todo: "assemble.py writes a panel line right after the last item of the panel before, so CommonMark reads it as part of that item; the blank line before it is the TeX writer's to add",
  }, () => {
    const block = writerPanels();
    const r = readPaper(reg, `**Figure 4.** Two panels.\n\n${block}\n`);
    deepEqual(r.problems, [], block);
    deepEqual(
      r.segments.map((s) => [s.form, s.part ?? null, s.slots.map((v) => `${v.type}=${v.value}`).join("|")]),
      [
        ["figure-head", "head", "figure-number=4|text=Two panels."],
        ["figure-text-vector", "head", ""],
        ["figure-text-vector", "template", "int=1|bundle-path=figures/left.pdf"],
        ["figure-text-vector", "list", "figure-text=Accuracy"],
        ["figure-text-vector", "list", "figure-text=x^{2}"],
        ["figure-text-vector", "template", "int=2|bundle-path=figures/right.pdf"],
        ["figure-text-vector", "list", "figure-text=Steps"],
      ],
      block,
    );
  });

  it("reads panels and their lines, and the fence after an equation head", () => {
    const vector =
      "Text printed inside the figure, machine-extracted from the vector PDF in block order (positions and meaning not interpreted; raised and lowered characters are marked ^{…} and _{…}):";
    const md = `**Figure 4.** Two panels.\n\n${vector}\n\nPanel 1:\n\n- left\n\nPanel 2:\n\n- right\n- x^{2}\n\n**Eq. (3).**\n\n\`\`\`text\nx = 1\n\`\`\`\n`;
    const r = readPaper(reg, md);
    deepEqual(r.problems, []);
    deepEqual(
      r.segments.map((s) => [s.form, s.part ?? null, s.fence ?? s.slots.map((v) => v.value).join("|")]),
      [
        ["figure-head", "head", "4|Two panels."],
        ["figure-text-vector", "head", ""],
        ["figure-text-vector", "template", "1"],
        ["figure-text-vector", "list", "left"],
        ["figure-text-vector", "template", "2"],
        ["figure-text-vector", "list", "right"],
        ["figure-text-vector", "list", "x^{2}"],
        ["equation-head", "head", "3"],
        ["equation-head", "fence", "x = 1"],
      ],
    );
  });

  it("ends a figure's scope at a heading", () => {
    const r = readPaper(reg, "**Figure 1.** A caption.\n\nText after.\n\n## 2 Method\n\nBody.\n");
    deepEqual(
      r.segments.map((s) => s.scope),
      [{ kind: "figure", number: "1" }, { kind: "figure", number: "1" }, null, null],
    );
  });
});
