import { deepEqual, equal, match, ok } from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { CELL_FOLDS, KEPT, MATH_ALPHABETS_FILE, nfkcKeeping } from "../lib/acceptance-alphabets.ts";
import { checkDisplays, COMPARED, FOLD, letterUnits } from "../lib/acceptance-display.ts";
import { foldSymbols } from "../lib/acceptance.ts";
import { foldLetters, hats } from "../lib/acceptance-hyphens.ts";
import { foldInline, loadRegistry, readPaper, REGISTRY_FILE, SLOT_TYPES } from "../lib/acceptance-registry.ts";
import { BUNDLE_TYPES, checkSlots, headerPaths, PATTERN_ONLY, READ_BY_FAMILY, SLOT_CHECKS, type SlotContext, slotFamilyItems } from "../lib/acceptance-slots.ts";
import { checkPipeTables, type MdPipeTable, type TableGridTruth } from "../lib/acceptance-tables.ts";
import { checkFigureText, checkRunningText, pieces, readPaperText, type TextTruth, truthWords } from "../lib/acceptance-text.ts";
import { hasPython, runPython } from "./support/python.ts";

const reg = loadRegistry();
const here = dirname(fileURLToPath(import.meta.url));
const fixtures = join(here, "fixtures");
const IDS = ["2611.26897v1", "2611.27106v1", "2611.27139v1", "2611.33402v1", "2611.33791v1", "2611.33896v1"];
const ROUTES = ["pdf", "tex"];
const textTruth = (id: string): TextTruth => JSON.parse(readFileSync(join(fixtures, "ground-truth", "text", `${id}.json`), "utf8")) as TextTruth;
const paperMd = (route: string, id: string): string => readFileSync(join(fixtures, "bundles", "paper-md", `${route}-route`, `${id}.md`), "utf8");

/** The text, figure-text and display verdicts of one paper.md, as item -> pass. */
function grade(md: string, truth: TextTruth): Map<string, boolean> {
  const r = readPaperText(reg, md, truth);
  const vs = [...checkRunningText(truth, r), ...checkFigureText(truth, r), ...checkDisplays(reg, truth, r)];
  return new Map(vs.map((v) => [`${v.family} ${v.item}`, v.pass]));
}

/** The verdicts a change turns from PASS to FAIL, and any it turns from FAIL to PASS (prefixed "+"). */
function flips(before: Map<string, boolean>, after: Map<string, boolean>): string[] {
  deepEqual([...after.keys()], [...before.keys()]);
  const out: string[] = [];
  for (const [k, v] of before) if (after.get(k) !== v) out.push(v ? k : `+${k}`);
  return out;
}

/** paper.md with line n (1-based) replaced by what `f` makes of it; the line must be there and change. */
function editLine(md: string, n: number, f: (l: string) => string): string {
  const L = md.split("\n");
  const was = L[n - 1] as string;
  const now = f(was);
  ok(now !== was, `line ${n} unchanged`);
  L[n - 1] = now;
  return L.join("\n");
}

describe("mutants on items that pass (2611.33896v1, PDF route)", () => {
  const id = "2611.33896v1";
  const truth = textTruth(id);
  const md = paperMd("pdf", id);
  const L = md.split("\n");
  const base = grade(md, truth);
  const line = (start: string, after = 0): number => {
    const n = L.findIndex((l, i) => i >= after && l.startsWith(start));
    ok(n >= 0, start);
    return n + 1;
  };

  it("pass the items the mutants change", () => {
    for (const k of ["text page 7", "text page 10", "text page 12", "figure-text Figure 3", "figure-text Figure 4", "figure-text strays", "display strays"]) equal(base.get(k), true, k);
  });
  it("a changed digit fails its page and nothing else", () => {
    const n = line("Results. Tables 1 and 2 show the results.");
    deepEqual(flips(base, grade(editLine(md, n, (l) => l.replace("Tables 1 and 2", "Tables 1 and 3")), truth)), ["text page 7"]);
  });
  it("a dropped word fails its page and nothing else", () => {
    const n = line("Effect of model depth.");
    deepEqual(flips(base, grade(editLine(md, n, (l) => l.replace("Choosing the elastic drafting budget", "Choosing the drafting budget")), truth)), ["text page 10"]);
  });
  it("two inserted words fail their page and nothing else", () => {
    const n = line("Multi-token prediction and mask-token drafting.");
    deepEqual(flips(base, grade(editLine(md, n, (l) => l.replace("To propose multiple tokens", "To propose many more multiple tokens")), truth)), ["text page 12"]);
  });
  it("a sentence written twice fails its page and nothing else", () => {
    const n = line("Results. Tables 1 and 2 show the results.");
    deepEqual(flips(base, grade(editLine(md, n, (l) => l.replace("Tables 1 and 2 show the results.", "Tables 1 and 2 show the results. Tables 1 and 2 show the results.")), truth)), ["text page 7"]);
  });
  it("a figure's line moved under another figure fails both figures and nothing else", () => {
    // Figure 1 prints the same axis label; this one is Figure 3's
    const from = line("- Speedup over plain decoding", line("**Figure 3.**")) - 1;
    const moved = L.slice();
    const [item] = moved.splice(from, 1);
    const f4 = moved.findIndex((l, i) => i > from && /^\*\*Figure 4\.\*\*/.test(l));
    ok(f4 > 0);
    const list = moved.findIndex((l, i) => i > f4 && moved[i - 2]?.startsWith("Text printed inside the figure") === true);
    moved.splice(list, 0, item as string);
    deepEqual(flips(base, grade(moved.join("\n"), truth)).sort(), ["figure-text Figure 3", "figure-text Figure 4"]);
  });
  // The PDF prints display 1's z and c in bold (LMRoman10-Bold), and display 8's q, ẑ, a, d, B and one x, with argmax
  // in sans-serif (LMSans10-Regular); this paper.md writes them all plain. Each test writes the fence as printed first.
  const D1 = "𝐳_r^t = f_θ(𝐳_{r−1}^t; 𝐜_r^{<t}), r = 1,...,R, (1)";
  const d8 = (z: string) => `𝐪^j(v) ∝ g(${z}^{t+j})(v) exp((𝐚_{⊤ ; 𝐝^{j−1}}𝐁)_v), 𝐝^j = 𝖺𝗋𝗀𝗆𝖺𝗑(𝐪^j), 𝐝^0 = 𝐱^t, (8)`;
  it("display 1 passes with its bold letters written bold, and only then", () => {
    const n = line("z_r^t = f_θ(z_{r−1}^t; c_r^{<t})");
    equal(base.get("display display 1"), false);
    deepEqual(flips(base, grade(editLine(md, n, () => D1), truth)), ["+display display 1"]);
    // one bold letter written plain fails it again, as does a plain letter written bold
    deepEqual(flips(base, grade(editLine(md, n, () => D1.replace("𝐜_r", "c_r")), truth)), []);
    deepEqual(flips(base, grade(editLine(md, n, () => D1.replace("f_θ", "𝐟_θ")), truth)), []);
  });
  it("prose written into a display's fence fails that display and nothing else", () => {
    const n = line("z_r^t = f_θ(z_{r−1}^t; c_r^{<t})");
    const printed = editLine(md, n, () => D1);
    deepEqual(flips(grade(printed, truth), grade(editLine(printed, n, (l) => `${l} where the loop runs`), truth)), ["display display 1"]);
  });
  it("display 8 passes with its hat written any of the three ways over a bold z, and fails on a bare or plain z, and nothing else moves", () => {
    const n = line("q^j(v) ∝ g(zˆ^{t+j})");
    const zhat = "\u{1d433}\u0302"; // 𝐳̂: Unicode composes no bold letter with its hat
    for (const hat of [zhat, "ˆ\u{1d433}", "hat(\u{1d433})"])
      deepEqual(flips(base, grade(editLine(md, n, () => d8(hat)), truth)), ["+display display 8"], hat);
    for (const [z, why] of [["\u{1d433}", '"𝐳"'], ["ẑ", '"ẑ"'], ["ˆz", '"ẑ"']] as const) {
      const bad = editLine(md, n, () => d8(z));
      deepEqual(flips(base, grade(bad, truth)), [], z);
      const v = checkDisplays(reg, truth, readPaperText(reg, bad, truth)).find((x) => x.item === "display 8");
      equal(v?.reason, `the fence at L${n - 1} adds ${why} and leaves out "${zhat}"`);
    }
  });
  it("figure words with no figure-text list fail that figure, and nothing else", () => {
    const head = line("**Figure 3.**");
    const next = line("**Figure 4.**");
    // the items of the figure's text list: from the line after its head's blank line to the next blank line
    const text = line("Text printed inside the figure", head) + 1;
    const end = L.findIndex((l, i) => i > text && l === "");
    const cut = L.filter((l, i) => !(i + 1 > head && i + 1 < next && i >= text && i < end && l.startsWith("- ")));
    ok(cut.length < L.length);
    deepEqual(flips(base, grade(cut.join("\n"), truth)), ["figure-text Figure 3"]);
  });
});

describe("every piece and every truth word has one family", () => {
  for (const route of ROUTES)
    for (const id of IDS) {
      it(`${route} ${id}: the pieces read every block of paper.md once, and the blocks every line that isn't blank`, () => {
        const md = paperMd(route, id);
        const { pieces: ps, reading } = pieces(reg, md);
        deepEqual([...new Set(ps.map((p) => p.segment))], reading.segments.map((_, i) => i));
        const owner = new Array<number>(md.split("\n").length).fill(-1);
        reading.segments.forEach((s, i) => {
          for (let k = s.block.start; k < s.block.start + s.block.lines.length; k++) {
            equal(owner[k], -1, `line ${k + 1} in two blocks`);
            owner[k] = i;
          }
        });
        // a line in no block holds nothing but container markers: blank, an empty quote line (">"), an empty item ("- +")
        md.split("\n").forEach((l, k) => ok(owner[k] !== -1 || /^(?:[ \t]*(?:>|[-+*]|[0-9]{1,9}[.)])(?=[ \t]|$))*[ \t]*$/.test(l), `line ${k + 1} in no block: ${l.slice(0, 60)}`));
      });
    }
  for (const id of IDS) {
    it(`${id}: every running word is a page's, every figure word one figure's, every display word one display's`, () => {
      const t = textTruth(id);
      const figures = t.figures.map((f) => f.label);
      const displays = t.displays.map((d) => d.id);
      equal(new Set(figures).size, figures.length);
      equal(new Set(displays).size, displays.length);
      for (const r of t.runs) {
        ok(r.p >= 1 && r.p <= t.pages, `run on page ${r.p}`);
        if (r.c === "r" || r.c === "x") equal(r.in, undefined);
        if (r.c === "f") ok(figures.includes(r.in as string), `f run in ${r.in}`);
        if (r.c === "e") ok(displays.includes(r.in as string), `e run in ${r.in}`);
        if (r.c === "t") ok(t.tables.some((x) => x.label === r.in), `t run in ${r.in}`);
      }
      // the figure family's words, figure by figure, are all of the truth's figure words
      const all = truthWords(t.runs, (r) => r.c === "f").words.length;
      equal(figures.reduce((n, label) => n + truthWords(t.runs, (r) => r.c === "f" && r.in === label).words.length, 0), all);
    });
  }
});

describe("a binomial in a fence (2611.26897v1 display 13, TeX route)", () => {
  const id = "2611.26897v1";
  const truth = textTruth(id);
  const md = paperMd("tex", id);
  const n = md.split("\n").findIndex((l) => l.includes("binom |K|2")) + 1;
  const d13 = (m: string) => {
    const r = readPaperText(reg, m, truth);
    return checkDisplays(reg, truth, r).find((v) => v.item === "display 13");
  };
  it("reads binom(n, k) as its two parts, and any other binom as letters", () => {
    ok(n > 0);
    const sum = editLine(md, n, (l) => l.replace("Σ", "∑"));
    equal(d13(editLine(sum, n, (l) => l.replace("binom |K|2", "binom(|K|, 2)")))?.pass, true);
    // a verdict names the fence's opening line, the line above its content
    equal(d13(sum)?.reason, `the fence at L${n - 1} adds "b", "i", "m", "n", "o"`);
    // the PDF prints ∑, which Σ (a letter) doesn't stand for
    equal(d13(editLine(md, n, (l) => l.replace("binom |K|2", "binom(|K|, 2)")))?.reason, `the fence at L${n - 1} adds "σ" and leaves out "∑"`);
  });
});

describe("the display check's operator sets", () => {
  const py = readFileSync(join(fixtures, "ground-truth", "text", "build.py"), "utf8");
  const pySet = (name: string): string[] => {
    const m = new RegExp(`^${name} = set\\("([^"]*)"\\)`, "m").exec(py);
    ok(m, name);
    return [...(JSON.parse(`"${m[1]}"`) as string)];
  };
  it("compare the operators the truth counts, and fold as the truth folds", () => {
    deepEqual([...COMPARED].sort(), [...new Set(["RELATIONS", "BINARY", "LARGE", "PREFIX"].flatMap(pySet))].sort());
    const fold = /^FOLD = (\{.*\})$/m.exec(py);
    ok(fold);
    deepEqual(FOLD, JSON.parse(fold[1] as string));
  });
  it("fold only one printed glyph at two code points: ⩽ and ⩾ are other glyphs, compared apart", () => {
    deepEqual(Object.keys(FOLD).sort(), ["*", "-", "|", "⋅"]);
    for (const c of "⩽⩾≤≥") ok(COMPARED.has(c) && !(c in FOLD), c);
    // 2611.26897v1 display 2, TeX route: "C(η)≤ B_{test}" written with \leqslant's ⩽ where the PDF prints \leq's ≤
    const id = "2611.26897v1";
    const truth = textTruth(id);
    const md = paperMd("tex", id);
    const n = md.split("\n").findIndex((l) => l.includes("C(η)≤")) + 1;
    ok(n > 0);
    const d2 = (m: string) => checkDisplays(reg, truth, readPaperText(reg, m, truth)).find((v) => v.item === "display 2");
    equal(d2(md)?.pass, true, d2(md)?.reason);
    equal(d2(editLine(md, n, (l) => l.replace("≤", "⩽")))?.reason, `the fence at L${n - 1} adds "⩽" and leaves out "≤"`);
  });
  it("read ∆ (U+2206, the glyph a PDF's /Delta maps to) as Δ, on both sides", () => {
    deepEqual(letterUnits("∆t = Δt"), ["δ", "t", "δ", "t"]);
    const hy = readFileSync(join(fixtures, "ground-truth", "hyphens", "build.py"), "utf8");
    const table = /^LETTER_FOLD = str\.maketrans\((\{.*\})\)$/m.exec(hy);
    ok(table);
    deepEqual(Object.entries(JSON.parse(table[1] as string) as Record<string, string>), [["\u2206", "\u0394"]]);
    equal(foldLetters("\u2206"), "\u0394");
  });
});

describe("math alphabets: a script, double-struck, fraktur, bold or sans letter is not its plain letter", () => {
  const gen = join(fixtures, "ground-truth", "text", "math_alphabets.py");
  it("keep the letters Unicode's data gives, as stored, in both readers", { skip: !hasPython }, () => {
    const run = runPython([gen]);
    equal(run.status, 0, run.stderr);
    type Stored = { unicode: string; kept: Record<string, Record<string, string>>; cell_folds: string };
    const made = JSON.parse(run.stdout) as Stored;
    const stored = JSON.parse(readFileSync(MATH_ALPHABETS_FILE, "utf8")) as Stored;
    // the stored file names the Unicode version it was written from; Python 3.12 (Unicode 15.0) gives the same sets
    deepEqual([made.kept, made.cell_folds], [stored.kept, stored.cell_folds], `Python's Unicode ${made.unicode}, stored ${stored.unicode}`);
    const every = [...new Set([...KEPT.styles.keys(), ...KEPT.cells.keys(), ...CELL_FOLDS])];
    for (const which of ["cells", "styles"] as const) {
      // every math-alphabet character, alone and after an italic letter and before a combining mark, read alike by both folds
      const cases = every.flatMap((c) => [c, `𝑥${c}\u0302`]).concat(["𝐵𝑅 ﬁ ² ϕ", "ℒ_R(r_ϕ,𝒟)", "𝓓 𝕱 ⅆ 𝒛 𝙯 𝚝"]);
      const py = runPython([gen, "--fold", which], { input: JSON.stringify(cases) });
      equal(py.status, 0, py.stderr);
      deepEqual(JSON.parse(py.stdout), cases.map((c) => nfkcKeeping(c, which)), which);
    }
  });
  it("fold math italic to the letter and keep the other alphabets (2305.18290 Eq. (2): ℒ_R(r_ϕ,𝒟))", () => {
    deepEqual([KEPT.cells.size, CELL_FOLDS.size, KEPT.styles.size], [1012, 162, 882]);
    equal(nfkcKeeping("𝐵𝑅𝜂"), "BRη");
    // styles keeps weight and the sans face and reads italic as upright; cells keeps every letter as itself but plain
    // italic, and reads a digit of any face as the digit
    equal(nfkcKeeping("𝓓 𝒛 𝐳 𝙯 𝗓 𝟏 𝚝"), "𝓓 𝐳 𝐳 𝘇 𝗓 𝟏 t");
    equal(nfkcKeeping("𝓓 𝒛 𝐳 𝙯 𝗓 𝟏 𝚝 𝑞 ℎ", "cells"), "𝓓 𝒛 𝐳 𝙯 𝗓 1 𝚝 q h");
    const printed = letterUnits("ℒ_R(r_ϕ,𝒟)").sort();
    deepEqual(printed, ["r", "r", "φ", "ℒ", "𝒟"].sort());
    ok(printed.join() !== letterUnits("L_R(r_ϕ,D)").sort().join());
    // 𝔼 and ℝ: 2305.18290 prints 𝔼, and ℝ is printed in 1706.03762, 1810.04805 and 2611.33896v1
    deepEqual(letterUnits("𝔼[x] ∈ ℝ"), ["𝔼", "x", "ℝ"]);
    deepEqual(letterUnits("E[x] ∈ R"), ["e", "x", "r"]);
    equal(foldSymbols("ℒ_R(r_ϕ,𝒟)"), "ℒ_R(r_φ,𝒟)");
    ok(foldSymbols("ℒ_R(r_ϕ,𝒟)") !== foldSymbols("L_R(r_ϕ,D)"));
    equal(foldSymbols("𝑅 ∈ ℝ"), "R∈ℝ");
  });
  it("read a hat the same however it is written, composed (ẑ), combining, or the registry's ˆ before its letter, and never as its bare letter", () => {
    // 2611.33896v1 Eq. (4) prints a hat over a bold z (an estimate, beside z the value); main's PDF route (e046e02)
    // writes "ẑ^t", U+1E91 after NFC, the TeX route "hat( z)^t", which the registry reads "ˆz^t"
    deepEqual(letterUnits("\u1e91^t"), ["\u1e91", "t"]);
    deepEqual(letterUnits("z\u0302^t"), ["\u1e91", "t"]);
    deepEqual(letterUnits("ˆz^t"), ["\u1e91", "t"]);
    deepEqual(letterUnits(foldInline(reg, "hat( z)^t")), ["\u1e91", "t"]);
    deepEqual(letterUnits("z^t"), ["z", "t"]);
    // a hat over a group sits on its first letter: 2611.26897v1 display 12 prints \widehat{\Pr}
    deepEqual(letterUnits(foldInline(reg, "widehat(Pr)")), ["p\u0302", "r"]);
    deepEqual(letterUnits("ḡ c̄"), ["ḡ", "c̄"]); // other marks stay with their letter
    deepEqual(letterUnits("x ˆ 1"), ["x", "1"]); // a hat before no letter is no letter's
    // Eq. (1)'s symbols alike
    equal(foldSymbols("ˆz^t"), foldSymbols("\u1e91^t"));
    equal(foldSymbols("z\u0302 ^t"), "\u1e91^t");
    ok(foldSymbols("z^t") !== foldSymbols("ẑ^t"));
  });
  it("read a hat in running text as its letter's, so a bare letter where the page prints a hat fails", () => {
    // one page printing "the estimate ẑ of z", as 2611.33896v1 page 5 prints ẑ beside z
    const t: TextTruth = { id: "test", pages: 1, tables: [], figures: [], displays: [], equation_numbers: [], runs: [{ p: 1, c: "r", t: "the estimate \u1e91 of z" }] };
    const page = (m: string) => checkRunningText(t, readPaperText(reg, m, t))[0];
    for (const m of ["The estimate ẑ of z.", "The estimate z\u0302 of z.", "The estimate ˆz of z.", "The estimate hat(z) of z."]) equal(page(m)?.pass, true, `${m}: ${page(m)?.reason}`);
    const bare = page("The estimate z of z.");
    equal(bare?.pass, false);
    ok(bare?.reason.includes('"z"') && bare.reason.includes(`"\u1e91"`), bare?.reason);
  });
  it("read hats alike in both readers", { skip: !hasPython }, () => {
    const cases = ["ˆz", "ẑ", "z\u0302", "Ẑ", "ˆPr", "ˆ", "ˆ1", "x^y", "ˆc̄", "ˆ ˆz", "ˆˆz", "aˆb", "ˆ𝒟", "ˆα"];
    const run = runPython([join(fixtures, "ground-truth", "text", "math_alphabets.py"), "--hats"], { input: JSON.stringify(cases) });
    equal(run.status, 0, run.stderr);
    deepEqual(JSON.parse(run.stdout), cases.map(hats));
    deepEqual(cases.map(hats).slice(0, 4), ["\u1e91", "\u1e91", "\u1e91", "\u1e90"]);
  });
  it("fail a display written with plain capitals where the PDF prints \\mathcal and \\mathbb letters", () => {
    // 2611.33402v1 display 1 prints ℒ and 𝒲 (CMSY8); the TeX route writes them, the PDF route writes L and W
    const t1 = textTruth("2611.33402v1");
    const d = (m: string, item: string) => checkDisplays(reg, t1, readPaperText(reg, m, t1)).find((v) => v.item === item);
    const tex = paperMd("tex", "2611.33402v1");
    equal(d(tex, "display 1")?.pass, true, d(tex, "display 1")?.reason);
    const n = tex.split("\n").findIndex((l) => l.includes("c̄_{ℒ,k}")) + 1;
    ok(n > 0);
    equal(d(editLine(tex, n, (l) => l.replace("ℒ", "L")), "display 1")?.reason, `the fence at L${n - 1} adds "l" and leaves out "ℒ"`);
    match(d(paperMd("pdf", "2611.33402v1"), "display 1")?.reason ?? "", /adds "c" ×2, "l", "w" and leaves out "c̄" ×2, "ℒ", "𝒲"$/);
    // 2611.33896v1 display 7 prints 𝒮 (LMMathSymbols7), display 2 ℒ and 𝔼 (LMMathSymbols10, MSBM10)
    const t2 = textTruth("2611.33896v1");
    const pdf = paperMd("pdf", "2611.33896v1");
    const v = checkDisplays(reg, t2, readPaperText(reg, pdf, t2));
    match(v.find((x) => x.item === "display 2")?.reason ?? "", /leaves out "ℒ", "∑" ×2, "𝐱" ×2, "𝐳", "𝔼", /);
    match(v.find((x) => x.item === "display 7")?.reason ?? "", /adds "a" ×2, "g", "m", "r", "s", "x", "σ" and leaves out "∑", "𝒮", /);
  });
  it("fail a display written with plain letters where the PDF prints bold or sans-serif ones", () => {
    // 2611.33896v1 sets vectors in bold (\bf z: LMRoman10-Bold) and argmax and CE in sans-serif (LMSans10-Regular);
    // 2611.26897v1 display 3 sets the indicator \mathbf{1} in TeXGyrePagella-Bold. Both routes write them plain.
    const t2 = textTruth("2611.33896v1");
    for (const route of ROUTES) {
      const v = checkDisplays(reg, t2, readPaperText(reg, paperMd(route, "2611.33896v1"), t2));
      match(v.find((x) => x.item === "display 1")?.reason ?? "", /adds "c", "z" ×2 and leaves out "𝐜", "𝐳" ×2$/, route);
    }
    const t3 = textTruth("2611.26897v1");
    ok(t3.displays.find((d) => d.id === "display 3")?.letters.includes("𝟏"));
    deepEqual(letterUnits("𝟏{g(π^⋆)=1}"), ["𝟏", "g", "π", "1"]);
  });
});

describe("slot checks", () => {
  const declared = (JSON.parse(readFileSync(REGISTRY_FILE, "utf8")) as { slot_types: Record<string, { check: string }> }).slot_types;
  it("cover every slot type the registry declares, each one way", () => {
    deepEqual(Object.keys(declared).sort(), [...SLOT_TYPES].sort());
    const ways = [...Object.keys(SLOT_CHECKS), ...PATTERN_ONLY, ...READ_BY_FAMILY, "cite-label"];
    deepEqual(ways.slice().sort(), [...SLOT_TYPES].sort());
    for (const t of PATTERN_ONLY) ok(declared[t]?.check.startsWith("pattern only"), t);
    for (const t of Object.keys(SLOT_CHECKS)) ok(!declared[t]?.check.startsWith("pattern only"), t);
    for (const t of BUNDLE_TYPES) ok(t in SLOT_CHECKS, t);
    deepEqual(slotFamilyItems(false), slotFamilyItems(true).filter((t) => !BUNDLE_TYPES.includes(t)));
  });
  it("name a column by its header path, a spanning head over each column it spans, and only by a path one column has", () => {
    const grids = (JSON.parse(readFileSync(join(fixtures, "ground-truth", "tables", "2611.33896v1.json"), "utf8")) as { tables: TableGridTruth[] }).tables;
    const t = textTruth("2611.33896v1");
    const synthetic: TableGridTruth = {
      label: "Table 99", pages: [1], header_rows: 2, header_lines: 2, body_rows: 1, columns: 4,
      rows: [{ part: "header", cells: ["", "Run", "", "Run"] }, { part: "header", cells: ["Model", "Greedy", "Sampling", "Greedy"] }, { part: "body", cells: ["a", "1", "2", "3"] }],
      spans: [{ row: 1, column: 2, columns: 2 }],
    } as TableGridTruth;
    const ctx = { id: t.id, pages: t.pages, arxiv: null, references: null, grids: [...grids, synthetic], text: { ...t, tables: [...t.tables, { label: "Table 99", page: 1, box: [] }] }, running: [], dir: null };
    const column = (n: string, value: string) => SLOT_CHECKS.column({ name: "fromcolumn", type: "column", value }, { kind: "table", number: n }, ctx, []);
    // 33896 Table 1: "Greedy" heads five columns under five spanning heads; each path names one
    deepEqual(headerPaths(grids[0] as TableGridTruth).slice(9), ["MBPP+ / Sampling", "BBH / Greedy", "BBH / Sampling"]);
    equal(column("1", "BBH / Greedy"), null);
    equal(column("1", "BBH / Sampling"), null);
    equal(column("1", "GSM8K / Greedy"), null);
    equal(column("1", "Model"), null);
    equal(column("1", "Greedy"), '"Greedy" is not the header path of a column of Table 1');
    equal(column("1", "BBH"), '"BBH" is not the header path of a column of Table 1');
    // two columns with one path: neither is named by it
    deepEqual(headerPaths(synthetic), ["Model", "Run / Greedy", "Run / Sampling", "Run / Greedy"]);
    equal(column("99", "Run / Greedy"), '"Run / Greedy" is the header path of columns 2, 4 of Table 99, so only "column N" names one');
    equal(column("99", "Run / Sampling"), null);
  });
  it("read \"column N\" as a column of the table, 1 to its column count, and each span's columns in order", () => {
    const grids = (JSON.parse(readFileSync(join(fixtures, "ground-truth", "tables", "2611.33896v1.json"), "utf8")) as { tables: TableGridTruth[] }).tables;
    const t = textTruth("2611.33896v1");
    const ctx = { id: t.id, pages: t.pages, arxiv: null, references: null, grids, text: t, running: [], dir: null };
    const H = "*Merged cells (one printed value covering several columns, kept in the first of them):* ";
    const slots = (items: string) => checkSlots(readPaper(reg, `**Table 1.** Results.\n\n${H}${items}.\n`), ctx);
    const v = (items: string, item: string) => slots(items).find((x) => x.item === item);
    equal(grids[0]?.columns, 12);
    equal(v('row 1: "GSM8K" spans column 3 through column 4; row 1: "BBH" spans column 11 through BBH / Sampling', "column-number")?.reason, "all 3 read as the truth says");
    equal(v('row 1: "GSM8K" spans column 3 through column 13', "column-number")?.reason, "1 of 2 wrong: L3 toj: column 13: Table 1 has columns 1 to 12");
    equal(v('row 1: "GSM8K" spans column 0 through column 4', "column-number")?.reason, "1 of 2 wrong: L3 fromj: column 0: Table 1 has columns 1 to 12");
    equal(v('row 1: "GSM8K" spans column 5 through column 3', "column-number")?.reason,
      '1 of 2 wrong: L3 toj: "3" (column 3) comes after "5" (column 5) in its item; a span runs from its first column to its last');
    equal(v('row 1: "BBH" spans BBH / Sampling through column 11', "column-number")?.reason,
      '1 of 1 wrong: L3 toj: "11" (column 11) comes after "BBH / Sampling" (column 12) in its item; a span runs from its first column to its last');
    equal(v('row 1: "BBH" spans column 12 through BBH / Greedy', "column")?.reason,
      '1 of 1 wrong: L3 tocolumn: "BBH / Greedy" (column 11) comes after "12" (column 12) in its item; a span runs from its first column to its last');
    // each item is read on its own: a later item may start before an earlier one ends
    equal(v('row 1: "a" spans column 7 through column 8; row 2: "b" spans column 3 through column 4', "column-number")?.pass, true);
  });
  it("read numbered keys 1 to N in order", () => {
    const t = textTruth("2611.33896v1");
    const ctx = (count: number) => ({ id: t.id, pages: t.pages, arxiv: null, references: { count, numbered: true }, grids: [], text: t, running: [], dir: null });
    const keys = (ks: string[]) => readPaper(reg, ks.map((k) => `- **[${k}]** A. Author. A title, 2026.`).join("\n"));
    const cite = (ks: string[], count: number) => checkSlots(keys(ks), ctx(count)).find((v) => v.item === "cite-label");
    equal(cite(["1", "2", "3"], 3)?.pass, true);
    equal(cite(["1", "3", "2"], 3)?.pass, false);
    equal(cite(["1", "2"], 3)?.pass, false);
    equal(cite(["1", "2", "3", "4"], 3)?.pass, false);
  });
});

describe("pipe tables in paper.md, each equal to its table's part file", () => {
  const dir = join(fixtures, "bundles", "2611.33791v1-pr38");
  const md = readFileSync(join(dir, "paper.md"), "utf8");
  const r = readPaperText(reg, md, textTruth("2611.33791v1"));
  const pipes: MdPipeTable[] = r.pieces
    .filter((p) => p.reader === "table")
    .map((p) => {
      const s = r.reading.segments[p.segment]?.scope ?? null;
      return { line: p.line, text: p.text ?? "", table: s?.kind === "table" ? s.number : null };
    });
  const t1 = pipes.find((p) => p.table === "1") as MdPipeTable;
  const verdict = (labels: string[], ts: MdPipeTable[], item: string) => checkPipeTables(dir, labels, ts).find((v) => v.item === item);

  it("pass a table equal to its part file, cell for cell", () => {
    equal(verdict(["Table 1"], [t1], "Table 1")?.pass, true);
    equal(verdict(["Table 1"], [t1], "strays")?.pass, true);
  });
  it("fail a changed cell, and name it", () => {
    const rows = t1.text.split("\n");
    const k = rows.findIndex((l, i) => i > 1 && /\|\s*\S/.test(l));
    const changed = rows.map((l, i) => (i === k ? l.replace(/\|\s*([^|\s][^|]*?)\s*\|/, "| X$1 |") : l)).join("\n");
    const v = verdict(["Table 1"], [{ ...t1, text: changed }], "Table 1");
    equal(v?.pass, false);
    ok(/row \d+, column \d+/.test(v?.reason ?? ""), v?.reason);
  });
  it("fail a printed table paper.md leaves out, and a pipe table under no printed table's head", () => {
    equal(verdict(["Table 1", "Table 2"], [t1], "Table 2")?.pass, false);
    equal(verdict(["Table 1"], [t1, { ...t1, table: null, line: 1 }], "strays")?.pass, false);
    equal(verdict(["Table 1"], [t1, { ...t1, table: "11", line: 1 }], "strays")?.pass, false);
  });
  it("read the pipe tables under one head together, rows in order", () => {
    // a second block that repeats the header row holds a row the part file has once
    const rows = t1.text.split("\n");
    const first = rows.slice(0, 4).join("\n");
    const second = [rows[0], rows[1], ...rows.slice(4)].join("\n");
    ok(rows.length > 4);
    const v = verdict(["Table 1"], [{ ...t1, text: first }, { ...t1, text: second, line: t1.line + 10 }], "Table 1");
    equal(v?.pass, false);
    ok(v?.reason.includes(`L${t1.line}, L${t1.line + 10}`), v?.reason);
  });
});

describe("slot items the truth expects: an item with no slot passes only when the truth has none (2611.33402v1)", () => {
  const id = "2611.33402v1";
  const main = JSON.parse(readFileSync(join(fixtures, "ground-truth", `${id}.json`), "utf8")) as { arxiv: SlotContext["arxiv"]; references: SlotContext["references"] };
  const grids = (JSON.parse(readFileSync(join(fixtures, "ground-truth", "tables", `${id}.json`), "utf8")) as { tables: TableGridTruth[] }).tables;
  const t = textTruth(id);
  const ctx: SlotContext = { id, pages: t.pages, arxiv: main.arxiv, references: main.references, grids, text: t, running: [], dir: null };
  const items = (md: string) => new Map(checkSlots(readPaper(reg, md), ctx).map((v) => [v.item, v]));
  const eq = (head: string) => `${head}\n\n\`\`\`text\nx = 1\n\`\`\`\n`;

  it("fail each fact the truth has when paper.md declares no block", () => {
    const v = items("Plain text and nothing else.\n");
    for (const k of ["pages", "authors", "arxiv-id", "submitted", "categories", "licence", "arxiv-comment", "figure-number", "figure-label", "figure-page", "table-number", "table-label", "equation-number"]) {
      equal(v.get(k)?.pass, false, k);
      match(v.get(k)?.reason ?? "", /^expected block missing: /, k);
    }
    equal(v.get("submitted")?.reason, "expected block missing: the truth has its submission date 2026-11-24");
    equal(v.get("figure-number")?.reason, "expected block missing: 5 of 5 with no slot (Figure 1, Figure 2, Figure 3, Figure 4, Figure 5)");
    // the PDF's 28 references are author-year: it prints no key, so paper.md writes none
    equal(v.get("cite-label")?.pass, true);
    equal(v.get("cite-label")?.reason, "none in paper.md, and the PDF's list is author-year: it prints no key");
  });
  it("pass an item with no slot where the truth has none, and say so", () => {
    const v = items("Plain text and nothing else.\n");
    equal(v.get("updated")?.reason, "none in paper.md, and arXiv lists no update");
    equal(v.get("source-file")?.reason, "none in paper.md, and the paper has an arXiv record, which the header names instead");
    equal(v.get("table-page")?.reason, "none in paper.md, and the PDF prints no table across pages");
  });
  it("pass an item the truth doesn't record, saying it isn't covered", () => {
    const v = items("Plain text and nothing else.\n");
    for (const k of ["arxiv-title", "page", "page-list", "figure-phrase", "plot-header", "plot-value", "cell", "column", "column-number"]) {
      equal(v.get(k)?.pass, true, k);
      match(v.get(k)?.reason ?? "", /^none in paper\.md; not covered: /, k);
    }
  });
  it("fail the one figure paper.md leaves out, and the equation no head's range covers", () => {
    const figs = [1, 2, 3, 5].map((n) => `**Figure ${n}.** A caption.`).join("\n\n");
    const v = items(`${figs}\n\n${eq("**Eq. (1) to (3).**")}\n${eq("**Eq. (5).**")}`);
    equal(v.get("figure-number")?.reason, "expected block missing: 1 of 5 with no slot (Figure 4)");
    equal(v.get("equation-number")?.reason, "expected block missing: 1 of 5 with no slot ((4))");
    equal(items(`${eq("**Eq. (1) to (5).**")}`).get("equation-number")?.reason, "all 2 read as the truth says");
  });
  it("count a figure's image block in the TeX form, which names its files instead of its printed label", () => {
    const md = [1, 2, 3, 4, 5]
      .map((n) => `**Figure ${n}.** A caption.\n\n*Image (the figure is drawn in LaTeX; cropped from the PDF, vector copy \`work/figsrc/fig${n}.pdf\`): \`figures/fig${n}.png\` (page ${t.figures[n - 1]?.page} of the PDF). The transcription below was written during extraction; it is not text from the paper.*`)
      .join("\n\n");
    const v = items(md);
    equal(v.get("figure-label")?.pass, true, v.get("figure-label")?.reason);
    equal(v.get("figure-label")?.reason, "none in paper.md; each of the 5 has its image block in the TeX form, which names the figure's files instead of its printed label");
    equal(v.get("figure-page")?.reason, "all 5 read as the truth says");
    const four = items(md.split("\n\n").slice(0, 8).join("\n\n"));
    equal(four.get("figure-label")?.reason, "expected block missing: 1 of 5 with no slot (Figure 5)");
  });
  it("read no key over an author-year list: an author-year key matches no form, and a number fails", () => {
    const list = (key: (i: number) => string) => `## References\n\n${Array.from({ length: 28 }, (_, i) => `- **[${key(i)}]** Entry ${i + 1}.`).join("\n")}\n`;
    const cite = (md: string) => checkSlots(readPaper(reg, md), ctx).find((x) => x.item === "cite-label");
    // "[Byron, 1843]" is no cite-label, so the line is a plain list item: the text family reads its words
    equal(readPaper(reg, list(() => "Byron, 1843")).segments.filter((x) => x.form === "reference-key").length, 0);
    equal(cite(list(() => "Byron, 1843"))?.reason, "none in paper.md, and the PDF's list is author-year: it prints no key");
    equal(cite(list((i) => String(i + 1)))?.pass, false);
    equal(cite(list((i) => String(i + 1)))?.reason, "1 of 28 wrong: 28 keys from L3, and the PDF's list is author-year: it prints no key");
  });
});

describe("reference keys in running text: a numbered list prints its keys, an author-year list prints none", () => {
  // one page that prints its reference list; paper.md writes it with the reference-key form
  const truth = (words: string): TextTruth => ({ id: "test", pages: 1, tables: [], figures: [], displays: [], equation_numbers: [], runs: [{ p: 1, c: "r", t: words }] });
  const md = (keys: string[]): string => `## References\n\n${keys.map((k, i) => `- **[${k}]** ${["Ada Byron. Notes, 1843.", "Alan Turing. Machines, 1950."][i]}`).join("\n")}\n`;
  const page = (t: TextTruth, m: string) => checkRunningText(t, readPaperText(reg, m, t))[0];
  const numbered = truth("references 1 ada byron notes 1843 2 alan turing machines 1950");
  const authorYear = truth("references ada byron notes 1843 alan turing machines 1950");

  it("a numbered list's keys read as the [n] the PDF prints before each entry", () => {
    equal(page(numbered, md(["1", "2"]))?.pass, true, page(numbered, md(["1", "2"]))?.reason);
  });
  it("numbered keys written over an author-year list are words the PDF doesn't print", () => {
    const v = page(authorYear, md(["1", "2"]));
    equal(v?.pass, false);
    ok(v?.reason.includes('L3 "1"') && v.reason.includes('L4 "2"'), v?.reason);
  });
  it("numbered keys over an author-year list fail both families, even where the page prints 1 and 2 elsewhere", () => {
    const words = "we follow table 1 and figure 2 references ada byron notes 1843 alan turing machines 1950";
    const t = truth(words);
    const m = `We follow Table 1 and Figure 2.\n\n${md(["1", "2"])}`;
    const ctx = { id: t.id, pages: 1, arxiv: null, references: { count: 2, numbered: false }, grids: [], text: t, running: words.split(" "), dir: null };
    const slot = checkSlots(readPaper(reg, m), ctx).find((x) => x.item === "cite-label");
    equal(slot?.pass, false);
    equal(slot?.reason, "1 of 2 wrong: 2 keys from L5, and the PDF's list is author-year: it prints no key");
    // the text family reads each word where it stands: the keys sit in the list, where the page prints no number
    const v = page(t, m);
    equal(v?.pass, false);
    ok(v?.reason.includes('L5 "1"') && v.reason.includes('L6 "2"'), v?.reason);
  });
  it("an author-year key is paper text the PDF doesn't print there", () => {
    const v = page(authorYear, md(["Byron, 1843", "Turing, 1950"]));
    equal(v?.pass, false);
    ok(v?.reason.includes('L3 "byron 1843"') && v.reason.includes('L4 "turing 1950"'), v?.reason);
  });
  it("an alpha-style key is paper text, and reads as the key the PDF prints", () => {
    const v = page(truth("references byr43 ada byron notes 1843 tur50 alan turing machines 1950"), md(["Byr43", "Tur50"]));
    equal(v?.pass, true, v?.reason);
  });
});

describe("pgfplots data blocks (2611.33402v1 Figures 2 to 5, TeX route): labels the figure prints, restated and checked", () => {
  const id = "2611.33402v1";
  const truth = textTruth(id);
  const md = paperMd("tex", id);
  const FIGS = ["Figure 2", "Figure 3", "Figure 4", "Figure 5"];
  const grade = (m: string) => {
    const r = readPaperText(reg, m, truth);
    const ctx = { id, pages: truth.pages, arxiv: null, references: null, grids: [], text: truth, running: r.pdf.words, dir: null };
    const vs = [...checkFigureText(truth, r), ...checkSlots(r.reading, ctx)];
    return (family: string, item: string) => vs.find((v) => v.family === family && v.item === item) ?? fail(`${family} ${item}`);
  };
  const fail = (m: string): never => {
    throw new Error(m);
  };
  /** The 1-based number of the first line from `after` that is exactly `l`. */
  const at = (l: string, after = 0): number => {
    const n = md.split("\n").findIndex((x, i) => i >= after && x === l);
    ok(n >= 0, l);
    return n + 1;
  };
  const head2 = "| Cost per build ($) | series 1 | Single model | Lead + subtask plan | series 4 | Oracle router | Jev router | Unguided | Partial routing | series 9 | series 10 |";
  const base = grade(md);

  it("read the labels and header cells as phrases each figure prints, adding nothing to its text", () => {
    for (const f of FIGS) equal(base("figure-text", f).pass, true, `${f}: ${base("figure-text", f).reason}`);
    equal(base("slot", "figure-phrase").reason, "all 8 read as the truth says");
    equal(base("slot", "plot-header").reason, "all 27 read as the truth says");
  });
  it("fail Figure 2 when its figure-text list leaves out a label the data block repeats", () => {
    const n = at("- Cost per build ($)", at(head2));
    const g = grade(editLine(md, n, () => "- ViBench"));
    equal(g("figure-text", "Figure 2").pass, false);
    match(g("figure-text", "Figure 2").reason, /leaves out \("cost per build"\)/);
  });
  it("fail an axis label or a header cell the figure doesn't print, the writer's \"x\" included", () => {
    const axis = grade(editLine(md, at("x-axis: Cost per build ($) · y-axis: ViBench score"), (l) => l.replace("Cost per build", "Cost per run")));
    match(axis("slot", "figure-phrase").reason, /^1 of 8 wrong: L248 label: "Cost per run \(\$\)" is not a phrase Figure 2 prints$/);
    const cell = grade(editLine(md, at(head2), (l) => l.replace("| Single model |", "| Solo model |")));
    match(cell("slot", "plot-header").reason, /^1 of 27 wrong: L250 header: "Solo model" is not a phrase Figure 2 prints$/);
    const x = grade(editLine(md, at(head2), (l) => l.replace("| Cost per build ($) |", "| x |")));
    match(x("slot", "plot-header").reason, /"x" is not a phrase Figure 2 prints/);
  });
  it("read \"series {k}\" only as the header of the k-th plot column", () => {
    const off = grade(editLine(md, at(head2), (l) => l.replace("| series 4 |", "| series 5 |")));
    match(off("slot", "plot-header").reason, /"series 5" heads plot column 4; "series \{k\}" names only the k-th plot column/);
    const x = grade(editLine(md, at(head2), (l) => l.replace("| Cost per build ($) |", "| series 1 |")));
    match(x("slot", "plot-header").reason, /"series 1" heads the x column/);
  });
  it("read \"series {k}\" anywhere else as figure text, which fails as unprinted", () => {
    const n = at("- ViBench score", at(head2));
    const g = grade(editLine(md, n, (l) => `${l}\n- series 3`));
    equal(g("figure-text", "Figure 2").pass, false);
    match(g("figure-text", "Figure 2").reason, /doesn't print \(L\d+ "series 3"\)/);
  });
  it("read every data cell as a number, or empty where that plot has no point at the row's x", () => {
    match(base("slot", "plot-value").reason, /^all \d+ read as the truth says$/);
    const row = at(head2) + 2; // the first data row: | 0.198 | 46.87 | 46.87 |  | 46.87 | ...
    const p = readPaper(reg, editLine(md, row, (l) => l.replace("| 46.87 |", "| about forty-seven |"))).problems.filter((x) => x.form === "pgfplots-data");
    deepEqual(p.map((x) => x.problem), [`then[1] (table) doesn't match: L${row} column 2: "about forty-seven" is not a plot-value`]);
    const noX = grade(editLine(md, row, (l) => l.replace("| 0.198 |", "|  |")));
    match(noX("slot", "plot-value").reason, /^1 of \d+ wrong: L\d+ cell: row 1 has no x$/);
    const noPoint = grade(editLine(md, row, () => `| 0.198 |${"  |".repeat(10)}`));
    match(noPoint("slot", "plot-value").reason, /^1 of \d+ wrong: L\d+ cell: row 1 \(x = 0\.198\) has a point in no plot column$/);
  });
  it("fail a data table with a header and no rows, which holds none of the points the figure plots", () => {
    const head = at(head2);
    const lines = md.split("\n");
    let end = head + 1; // the delimiter row, 0-based head + 1; rows follow until the table ends
    while (lines[end + 1]?.startsWith("|")) end++;
    ok(end - head >= 3, "Figure 2's table has data rows");
    const emptied = [...lines.slice(0, head + 1), ...lines.slice(end + 1)].join("\n");
    const g = grade(emptied);
    equal(g("slot", "plot-value").pass, false);
    equal(g("slot", "plot-value").reason, `a table with a header and no rows (L${head})`);
    // a paper whose one data table is empty has no plot-value at all, which would read as "none in paper.md"
    const block = lines.slice(head - 5, head + 1); // "Data points copied …", the axes, the header and delimiter rows
    ok(block[0]?.startsWith("Data points copied exactly"), block[0]);
    const lone = grade(`${block.join("\n")}\n`);
    match(lone("slot", "plot-value").reason, /^a table with a header and no rows \(L\d+\)$/);
  });
  it("don't yet catch \"series {k}\" over a plot the figure gives a legend entry (not covered: the truth doesn't tie entries to plots)", () => {
    const g = grade(editLine(md, at(head2), (l) => l.replace("| Single model |", "| series 2 |")));
    equal(g("slot", "plot-header").pass, true);
  });
});
