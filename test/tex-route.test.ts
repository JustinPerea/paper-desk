import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { crc32, deflateSync } from "node:zlib";
import { hasPython, runPython } from "./support/python";

/**
 * The harness's TeX route on small synthetic papers. Each case here once crashed a stage on a real arXiv source
 * (named in the test); the papers are written from scratch to the same shape, so no paper text is copied.
 * prepare_tex.py runs as a script on a paper folder with an empty .aux, the way stage 2 runs it.
 */
const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const HARNESS = join(ROOT, "agent/subagents/extractor/sandbox/workspace/paper_extract/harness");
const skip = !hasPython && "no python3 on this machine";
const hasPandoc = spawnSync("pandoc", ["--version"]).status === 0;

function paper(files: Record<string, string>): string {
  const dir = mkdtempSync(join(tmpdir(), "tex-route-"));
  for (const [name, text] of Object.entries(files)) {
    const p = join(dir, "raw/src", name);
    mkdirSync(dirname(p), { recursive: true });
    writeFileSync(p, text);
  }
  mkdirSync(join(dir, "build"), { recursive: true });
  writeFileSync(join(dir, "build/main.aux"), "\\relax\n");
  return dir;
}

function prepare(dir: string) {
  const r = runPython([join(ROOT, "test/support/run-stage.py"), HARNESS, "prepare_tex.py", dir]);
  const body = r.status === 0 ? readFileSync(join(dir, "work/body.tex"), "utf8") : "";
  return { ...r, body };
}

const doc = (body: string, preamble = "") =>
  `\\documentclass{article}\n${preamble}\\begin{document}\n${body}\n\\end{document}\n`;

/** Paragraph breaks inside a brace group, which pandoc 3.7 rejects inside \mbox{...} or {\begingroup ...}. */
function blankLinesInGroups(tex: string): string[] {
  const found: string[] = [];
  let depth = 0;
  for (let i = 0; i < tex.length; i++) {
    const c = tex[i];
    if (c === "\\") { i++; continue; }
    if (c === "{") depth++;
    else if (c === "}") depth--;
    else if (c === "\n" && depth > 0 && /^\n[ \t]*\n/.test(tex.slice(i))) found.push(tex.slice(Math.max(0, i - 40), i + 20));
  }
  return found;
}

test("a TikZ figure's setup inside \\resizebox leaves no group or blank line for pandoc (2611.33791v1, stage 5)", { skip }, () => {
  const dir = paper({
    "main.tex": doc(
      "Intro text before the figure.\n\n\\input{sections/loop}\n\nText after the figure.",
      "\\usepackage{tikz}\n",
    ),
    "sections/loop.tex":
      "\\begin{figure}[t]\n\\centering\n\\resizebox{\\columnwidth}{!}{\\input{figures/loop}}\n" +
      "\\caption{The loop that builds the set.}\n\\label{fig:loop}\n\\end{figure}\n",
    "figures/loop.tex":
      "\\begingroup%\n\\input{figures/style}%\n\\newcommand{\\stepnode}[2]{%\n  \\node at (0,#1) {#2};}%\n" +
      "\\begin{tikzpicture}[my picture]\n\\stepnode{1}{Mine}\n\\end{tikzpicture}\n\\endgroup\n",
    "figures/style.tex":
      "\\definecolor{myInk}{HTML}{1E2530}%\n\\newcommand{\\myfont}{\\fontsize{6}{6}\\selectfont}%\n" +
      "\\frenchspacing%\n\\tikzset{\n  my picture/.style={x=1pt,y=-1pt,\n    every node/.style={inner sep=0pt,text=myInk}},\n" +
      "  card/.style={draw=myInk,rounded corners=2pt,fill=white}}%\n",
  });
  try {
    const r = prepare(dir);
    assert.equal(r.status, 0, r.stderr);
    assert.doesNotMatch(r.body, /\\tikzset|\\begingroup|\\endgroup|\\frenchspacing|picture\/\.style/);
    assert.deepEqual(blankLinesInGroups(r.body), []);
    assert.match(r.body, /Intro text before the figure\.[\s\S]*ZZFIGUREfig\w+ZZ[\s\S]*Text after the figure\./);
    if (hasPandoc) {
      const pd = spawnSync("pandoc", ["--sandbox", "-f", "latex", "-t", "markdown", join(dir, "work/body.tex")], { encoding: "utf8" });
      assert.equal(pd.status, 0, pd.stderr);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a figure note that keeps its words keeps them, with its paragraph break outside any group", { skip }, () => {
  const dir = paper({
    "main.tex": doc(
      "\\begin{figure}[t]\n\\centering\n\\mbox{\\begingroup Source: survey data.\n\nCollected in 2026.\\endgroup}\n" +
      "\\caption{Counts.}\n\\end{figure}\n",
    ),
  });
  try {
    const r = prepare(dir);
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.body, /Source: survey data\./);
    assert.match(r.body, /Collected in 2026\./);
    assert.deepEqual(blankLinesInGroups(r.body), []);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a .sty comment with an unbalanced brace does not stop stage 2 (2611.26897v1, fancyhdr.sty)", { skip }, () => {
  const dir = paper({
    "main.tex": doc("We use \\toolname{} here.", "\\usepackage{mystyle}\n"),
    "mystyle.sty":
      "% version 1.9: The proposed \\renewcommand{\\headrulewidth}{\\iffloatpage...\n" +
      "% construction in the doc did not work.\n\\newcommand{\\toolname}{ProbeKit}\n",
  });
  try {
    const r = prepare(dir);
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.body, /We use ProbeKit/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a definition with unbalanced braces in a .sty is skipped, and the others are still read", { skip }, () => {
  const dir = paper({
    "main.tex": doc("Run \\toolname{} now.", "\\usepackage{mystyle}\n"),
    "mystyle.sty": "\\newcommand{\\toolname}{ProbeKit}\n\\def\\openbrace{\\iffalse}\\fi\n\\newcommand{\\broken}{{x}\n",
  });
  try {
    const r = prepare(dir);
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.body, /Run ProbeKit/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("\\text{... $v$ ...} inside a display environment and in prose does not stop stage 2 (2611.34624)", { skip }, () => {
  const dir = paper({
    "main.tex": doc(
      "\\begin{equation}\n  e(v) = \\begin{cases} 0 & \\text{if $v$ has no recorded error} \\\\ 1 & \\text{otherwise} \\end{cases}\n" +
      "\\end{equation}\n\nIn prose we write \\text{some $x$ text} and \\text{plain words}.",
      "\\usepackage{amsmath}\n",
    ),
  });
  try {
    const r = prepare(dir);
    assert.equal(r.status, 0, r.stderr);
    // math mode keeps its \text{}, with the inline math inside it (the equation goes to the manifest)
    const man = JSON.parse(readFileSync(join(dir, "work/manifest.json"), "utf8")) as { equations: { latex: string }[] };
    assert.equal(man.equations.length, 1);
    assert.match(man.equations[0]?.latex ?? "", /\\text\{if \$v\$ has no recorded error\}/);
    assert.match(man.equations[0]?.latex ?? "", /\\text\{otherwise\}/);
    // prose \text{} is unwrapped, with its inline math kept
    assert.match(r.body, /In prose we write some \$x\$ text and plain words\./);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("validate finds the chart of a trimmed figure from a panel's source file (1706.03762, meaning.py)", { skip }, () => {
  const dir = mkdtempSync(join(tmpdir(), "tex-route-"));
  try {
    const r = runPython([join(ROOT, "test/support/meaning-segments.py"), HARNESS, dir]);
    assert.equal(r.status, 0, r.stderr);
    const out = JSON.parse(r.stdout) as {
      trimmed: [string, boolean]; missing: [string, boolean]; foreign: [string, boolean]; refused: [string, boolean][];
      lookups: Record<string, boolean>;
    };
    assert.equal(out.trimmed[1], true, out.trimmed[0]);
    assert.match(out.trimmed[0], /1 line segments matched/);
    assert.equal(out.missing[1], false, "a panel whose chart cannot be found fails the check");
    assert.match(out.missing[0], /no chart/);
    assert.equal(out.foreign[1], false, "another figure's chart is not this figure's, even when it exists");
    assert.match(out.foreign[0], /no chart/);
    // a backslash, a ".." segment or a leading "/" in the name is refused, as agent_data's gate refuses it
    for (const [line, ok] of out.refused) { assert.equal(ok, false, line); assert.match(line, /no chart/); }
    // the manifest's name for a TeX copy: only when code took it from this figure's manifest entry, matched whole
    // against the copy pattern, and a regular file in this paper's own work/pages
    assert.deepEqual(out.lookups, {
      "manifest copy": true,
      "agent naming the copy": false,
      "agent naming the file": true,
      "agent escape": false,
      "manifest escape": false,
      "manifest other paper": false,
      "manifest symlink out": false,
      "manifest missing copy": false,
      "another figure's copy": false,
      "agent naming another figure's file": false,
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

/**
 * Stage 2 on about 400 KB of TeX built to be slow: groups and math that never close, and deep nesting. Each once
 * took a minute or more (or crashed), because each unclosed opener made a scan to the end of the text. The stage
 * must stay linear, so a hostile source can't use up the time the PDF route needs after it.
 */
const HOSTILE = 400_000;
const LIMIT_MS = 10_000;

function timedPrepare(files: Record<string, string>) {
  const dir = paper(files);
  const t = performance.now();
  const r = prepare(dir);
  const ms = performance.now() - t;
  rmSync(dir, { recursive: true, force: true });
  return { ...r, ms };
}

const hostile: [string, Record<string, string>, (body: string) => void][] = [
  ["\\text{ that never closes, repeated", { "main.tex": doc("Some prose " + "\\text{a ".repeat(HOSTILE / 8) + " end.") },
    (body) => assert.ok(body.includes("\\text{a "), "an unclosed \\text{ is left for pandoc as written")],
  ["5,000 nested \\text{ groups", { "main.tex": doc("Some prose " + "\\text{a ".repeat(5000) + "b" + "}".repeat(5000) + " end.") },
    (body) => { assert.ok(!body.includes("\\text{")); assert.ok(body.includes("a a a b end")); }],
  ["a .sty full of \\newcommand bodies that never close", {
    "main.tex": doc("Hello \\good{} world.", "\\usepackage{hostile}\n"),
    "hostile.sty": "\\newcommand{\\good}{GOOD}\n" + "\\newcommand{\\a}{".repeat(HOSTILE / 16),
  }, (body) => assert.ok(body.includes("GOOD"), "a closed definition before the unclosed ones is still read")],
  ["\\tikzset{ that never closes, repeated in a figure", {
    "main.tex": doc("Before.\n\n\\begin{figure}\n" + "\\tikzset{".repeat(HOSTILE / 9) + "\n\\caption{Cap.}\n\\end{figure}\n\nAfter."),
  }, (body) => { assert.ok(!body.includes("\\tikzset")); assert.ok(body.includes("After.")); }],
  ["display environments that never close", { "main.tex": doc("Prose \\text{word} " + "\\begin{displaymath} x ".repeat(HOSTILE / 23)) },
    (body) => assert.ok(body.includes("Prose word"), "\\text{} in prose before them is still unwrapped")],
  ["\\( that never closes, repeated", { "main.tex": doc("Prose \\text{word} " + "\\( x ".repeat(HOSTILE / 5)) },
    (body) => assert.ok(body.includes("Prose word"))],
];

for (const [name, files, check] of hostile) {
  test(`stage 2 stays linear on hostile TeX: ${name}`, { skip }, () => {
    const r = timedPrepare(files);
    assert.equal(r.status, 0, r.stderr);
    assert.ok(r.ms < LIMIT_MS, `took ${Math.round(r.ms)} ms`);
    check(r.body);
  });
}

test("a figure's \\pgfmath...macro and \\pgfplotstableread leave no macro or expression behind", { skip }, () => {
  const dir = paper({
    "main.tex": doc(
      "Before.\n\n\\begin{figure}\n\\pgfmathsetmacro\\ymax{2*3}\n\\pgfmathtruncatemacro{\\n}{7/2}\n" +
        "\\pgfplotstableread{data.dat}\\loadedtable\nSource: our own measurements.\n\\caption{Cap.}\n\\end{figure}\n\nAfter.",
      "\\usepackage{pgfplots}\n",
    ),
  });
  try {
    const r = prepare(dir);
    assert.equal(r.status, 0, r.stderr);
    for (const left of ["2*3", "7/2", "ymax", "loadedtable", "data.dat"]) assert.ok(!r.body.includes(left), `${left} left in:\n${r.body}`);
    assert.ok(r.body.includes("Source: our own measurements."), "the note's own words stay");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("the TeX stages record the commands neither converter knew in work/tex_leaks.json, one entry per stage", { skip }, () => {
  // texmath writes such a command's name into the text; pandoc drops it together with the arguments it consumed
  if (!hasPandoc) return;
  const dir = mkdtempSync(join(tmpdir(), "tex-leaks-"));
  try {
    const r = runPython([join(ROOT, "test/support/tex-leaks.py"), HARNESS, dir]);
    assert.equal(r.status, 0, r.stderr);
    const o = JSON.parse(r.stdout);
    assert.deepEqual(o.recorded, { zzmathcmd: 1, zzcellcmd: 1 });
    assert.deepEqual(Object.keys(o.skipped).sort(), ["begin{zzdefinition}", "end{zzdefinition}", "zznumprint"]);
    assert.match(o.skipped.zznumprint.examples[0], /^line 1: \\zznumprint\{2622\}$/);
    assert.doesNotMatch(o.markdown, /2622|Probe/, "pandoc drops the argument text too");
    assert.deepEqual(Object.keys(o.file), ["2 prepare TeX", "5 assemble"]);
    assert.deepEqual(Object.keys(o.file["2 prepare TeX"]).sort(), ["zzcellcmd", "zzmathcmd"]);
    assert.deepEqual(Object.keys(o.file["5 assemble"]).sort(),
                     ["pandoc: begin{zzdefinition}", "pandoc: end{zzdefinition}", "pandoc: zznumprint", "zzother"]);
    assert.equal(o.cleared, true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("stage 2 records a command it had no rule for in a caption", { skip }, () => {
  const dir = paper({ "main.tex": doc("\\begin{figure}\\caption{A \\zzcaptioncmd{b} figure.}\\end{figure}\n") });
  try {
    const r = prepare(dir);
    assert.equal(r.status, 0, r.stderr);
    const leaks = JSON.parse(readFileSync(join(dir, "work/tex_leaks.json"), "utf8"));
    assert.equal(leaks["2 prepare TeX"].zzcaptioncmd.count, 1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("algorithms set side by side inside a figure are Algorithms 1 and 2, not a second Figure 1 and 2 (2611.33896v1)", { skip }, () => {
  const dir = paper({
    "main.tex": doc(
      "\\begin{figure}[t]\\centering\\includegraphics{teaser.png}\\caption{Teaser.}\\label{fig:teaser}\\end{figure}\n" +
      "Before.\n\n\\begin{figure}[t!]\n\\begin{minipage}[t]{0.47\\textwidth}\n\\begin{algorithm}[H]\n\\caption{Training}\n" +
      "\\label{alg:train}\n\\begin{algorithmic}[1]\n\\State train\n\\end{algorithmic}\n\\end{algorithm}\n\\end{minipage}\\hfill\n" +
      "\\begin{minipage}[t]{0.47\\textwidth}\n\\begin{algorithm}[H]\n\\caption{Decoding step}\n\\label{alg:decode}\n" +
      "\\begin{algorithmic}[1]\n\\State decode\n\\end{algorithmic}\n\\end{algorithm}\n\\end{minipage}\n\\end{figure}\n\nAfter.",
      "\\usepackage{graphicx,algorithm,algpseudocode}\n",
    ),
    "teaser.png": "",
  });
  writeFileSync(join(dir, "build/main.aux"), "\\relax\n\\newlabel{fig:teaser}{{1}{1}}\n\\newlabel{alg:train}{{1}{2}}\n" +
    "\\newlabel{alg:decode}{{2}{2}}\n");
  try {
    const r = prepare(dir);
    assert.equal(r.status, 0, r.stderr);
    const m = JSON.parse(readFileSync(join(dir, "work/manifest.json"), "utf8")) as { figures: { id: string; label: string | null }[] };
    assert.deepEqual(m.figures.map((f) => [f.id, f.label]), [["fig1", "fig:teaser"]]);
    assert.equal(r.body.match(/ZZFIGUREfig1ZZ/g)?.length, 1);
    assert.match(r.body, /Before\.[\s\S]*\\textbf\{Algorithm 1:\} Training[\s\S]*\\textbf\{Algorithm 2:\} Decoding step[\s\S]*After\./);
    assert.doesNotMatch(r.body, /\[t!\]|\\begin\{minipage\}|Figure \(unnumbered\)/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("stage 5 stops when two floats share an id, instead of printing one in the other's place", { skip }, () => {
  const dir = mkdtempSync(join(tmpdir(), "tex-route-"));
  mkdirSync(join(dir, "work"), { recursive: true });
  writeFileSync(join(dir, "work/manifest.json"), JSON.stringify({
    figures: [{ id: "fig1", number: "1", page: "1" }, { id: "fig1", number: "1", page: "4" }], tables: [],
  }));
  try {
    const r = runPython([join(ROOT, "test/support/run-stage.py"), HARNESS, "assemble.py", dir]);
    assert.notEqual(r.status, 0);
    assert.match(r.stderr, /float ids used twice: fig1/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("\\paragraph runs into its text as the class prints it, and stays a heading where LaTeX sets it alone (2611.27139v1)", { skip }, () => {
  const body =
    "Intro.\n\\paragraph{Models.} We use two.\n\n\\paragraph{Data.}\n\nThe set.\n\n" +
    "\\paragraph{Judge.}\n\\begin{quote}\nYou are the judge.\n\\end{quote}\n\\subparagraph*{Note}\\label{p:n} Last.";
  const cases: [string, Record<string, string>, RegExp[], RegExp[]][] = [
    ["article", { "main.tex": doc(body) },
      [/Intro\.\n\n+\\textbf\{Models\.\} We use two\./, /\\textbf\{Data\.\} The set\./, /\\textbf\{Note\}\s*Last\./,
        /\\paragraph\{Judge\.\}\n\\begin\{quote\}/], [/\\paragraph\{Models|\\paragraph\{Data/]],
    ["a class whose \\paragraph is a display heading", {
      "main.tex": doc(body).replace("{article}", "{disp}"),
      "disp.cls": "\\LoadClass{article}\n\\renewcommand\\paragraph{\\@startsection{paragraph}{4}{\\z@}{3ex}{1.5ex}{\\bfseries}}\n",
    }, [/\\paragraph\{Models\.\}/, /\\paragraph\{Data\.\}/, /\\textbf\{Note\}/], []],
    ["titlesec runin after a display", {
      "main.tex": doc(body, "\\usepackage{mysec}\n"),
      "mysec.sty": "\\RequirePackage{titlesec}\n\\titleformat{\\paragraph}{\\bfseries}{}{0pt}{}\n" +
        "\\titleformat{\\paragraph}[runin]{\\bfseries}{}{0pt}{}\n",
    }, [/\\textbf\{Models\.\} We use two\./], [/\\paragraph\{Models/]],
    ["titlesec with no shape (hang)", {
      "main.tex": doc(body, "\\usepackage{titlesec}\n\\titleformat{\\paragraph}{\\bfseries}{}{0pt}{}\n"),
    }, [/\\paragraph\{Models\.\}/], []],
  ];
  for (const [name, files, has, hasNot] of cases) {
    const dir = paper(files);
    try {
      const r = prepare(dir);
      assert.equal(r.status, 0, `${name}: ${r.stderr}`);
      for (const re of has) assert.match(r.body, re, name);
      for (const re of hasNot) assert.doesNotMatch(r.body, re, name);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

test("an abstract the class takes as an argument is the bundle's abstract (2611.33896v1, 2611.33791v1)", { skip }, () => {
  const cases: [string, Record<string, string>, string | null][] = [
    ["\\abstract{..} in the preamble", {
      "main.tex": "\\documentclass{lab}\n\\abstract{We decode faster.\\\\[2pt]\n\\textbf{Code:} \\url{https://example.org/x}}\n" +
        "\\begin{document}\n\\maketitle\nBody.\n\\end{document}\n",
      "lab.cls": "\\LoadClass{article}\n\\renewcommand{\\abstract}[1]{\\def\\abstracttext{#1}}\n" +
        "\\renewcommand{\\maketitle}{{\\sffamily\\bfseries Abstract.\\quad}{\\normalsize\\abstracttext\\par}}\n",
    }, "Abstract."],
    ["\\LIAbstract{\\input{..}} in a branch TeX took", {
      "main.tex": "\\documentclass{article}\n\\def\\branded{}\n\\ifdefined\\branded\n\\usepackage{lpaper}\n\\fi\n" +
        "\\ifdefined\\branded\n\\LIAbstract{\\input{abs}}\n\\fi\n\\begin{document}\n\\maketitle\nBody.\n\\end{document}\n",
      "lpaper.sty": "\\newcommand{\\LIAbstract}[1]{\\long\\gdef\\li@abstract{#1}}\n\\LIAbstract{}\n" +
        "\\renewcommand{\\maketitle}{{\\small\\bfseries Abstract\\par}\\noindent\\li@abstract\\par}\n",
      "abs.tex": "We decode faster.\\\\[2pt]\n\\textbf{Code:} \\url{https://example.org/x}\n",
    }, null],
    ["an abstract environment the class runs in", {
      "main.tex": "\\documentclass{runin}\n\\begin{document}\n\\begin{abstract}We decode faster.\\\\[2pt]\n" +
        "\\textbf{Code:} \\url{https://example.org/x}\\end{abstract}\nBody.\n\\end{document}\n",
      "runin.cls": "\\LoadClass{article}\n\\renewenvironment{abstract}{\\noindent\\textbf{Abstract:}\\ }{\\par}\n",
    }, "Abstract:"],
    ["an abstract environment centred above the text (ACL)", {
      "main.tex": "\\documentclass{article}\n\\usepackage{acl}\n\\begin{document}\n\\begin{abstract}We decode faster.\\\\[2pt]\n" +
        "\\textbf{Code:} \\url{https://example.org/x}\\end{abstract}\nBody.\n\\end{document}\n",
      "acl.sty": "\\renewenvironment{abstract}{\\begin{center}\\large\\textbf{\\abstractname}\\end{center}" +
        "\\begin{list}{}{}\\item[]\\ignorespaces}{\\unskip\\end{list}}\n",
    }, null],
    ["an abstract label on a centred line of its own", {
      "main.tex": "\\documentclass{cl}\n\\begin{document}\n\\begin{abstract}We decode faster.\\\\[2pt]\n" +
        "\\textbf{Code:} \\url{https://example.org/x}\\end{abstract}\nBody.\n\\end{document}\n",
      "cl.cls": "\\LoadClass{article}\n\\renewenvironment{abstract}{\\centerline{\\bfseries Abstract}}{}\n",
    }, null],
  ];
  for (const [name, files, runIn] of cases) {
    const dir = paper(files);
    try {
      const r = prepare(dir);
      assert.equal(r.status, 0, `${name}: ${r.stderr}`);
      const m = JSON.parse(readFileSync(join(dir, "work/manifest.json"), "utf8")) as { abstract: string; abstract_run_in: string | null };
      assert.equal(m.abstract.replace(/\s+/g, " "), "We decode faster. **Code:** https://example.org/x", name);
      // the label the class runs into the abstract, printed as **Abstract.** in place of the ## Abstract heading
      assert.equal(m.abstract_run_in, runIn, name);
      assert.doesNotMatch(r.body, /LIAbstract|We decode faster/, name);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

test("\\cref names an appendix section Appendix, with the options the class loads cleveref with (2611.33896v1)", { skip }, () => {
  const dir = paper({
    "main.tex": "\\documentclass{lab}\n\\begin{document}\nSee \\Cref{sec:probe}, \\cref{sec:probe} and \\cref{fig:a}.\n" +
      "\\begin{figure}\\includegraphics{a.png}\\caption{A.}\\label{fig:a}\\end{figure}\n" +
      "\\appendix\n\\section{More}\\label{sec:more}\n\\subsection{Probe}\\label{sec:probe}\nText.\n\\end{document}\n",
    "lab.cls": "\\LoadClass{article}\n\\RequirePackage{graphicx}\n\\RequirePackage[noabbrev,nameinlink]{cleveref}\n",
    "a.png": "",
  });
  writeFileSync(join(dir, "build/main.aux"), "\\relax\n\\newlabel{fig:a}{{1}{1}}\n\\newlabel{fig:a@cref}{{[figure][1][]1}{[1][1][]1}}\n" +
    "\\newlabel{sec:more}{{A}{2}}\n\\newlabel{sec:more@cref}{{[appendix][1][2147483647]A}{[1][2][]2}}\n" +
    "\\newlabel{sec:probe}{{A.1}{2}}\n\\newlabel{sec:probe@cref}{{[subappendix][1][2147483647,1]A.1}{[1][2][]2}}\n");
  try {
    const r = prepare(dir);
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.body, /See Appendix A\.1, appendix A\.1 and figure 1\./);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("page-1 margin lines are the class's small print, not a body paragraph that says accepted (2611.27106v1)", { skip }, () => {
  const body: [number, number, string][] = [[100, 11, "Body text on page two, set at the body size."], [130, 11, "More body text."]];
  const cases = {
    paragraph: [[[100, 9.9, "Abstract text in a smaller size."], [700, 11, "Reliable deployment requires checks; a value is accepted only when it validates."]], body],
    venue: [[[100, 9.9, "Abstract."], [700, 11, "Body paragraph at the foot of the page."], [760, 8, "Preprint. Accepted at the Workshop on Agents."]], body],
    copyright: [[[740, 7, "© 2026 Copyright held by the authors."]], body],
  };
  const dir = mkdtempSync(join(tmpdir(), "tex-route-"));
  writeFileSync(join(dir, "cases.json"), JSON.stringify(cases));
  try {
    const r = runPython([join(ROOT, "test/support/venue-lines.py"), HARNESS, join(dir, "cases.json")]);
    assert.equal(r.status, 0, r.stderr);
    assert.deepEqual(JSON.parse(r.stdout), {
      paragraph: [], venue: ["Preprint. Accepted at the Workshop on Agents."], copyright: ["© 2026 Copyright held by the authors."],
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a style file's \\newblock glue neither expands into the references nor leaves its words (2611.33402v1)", { skip }, () => {
  const dir = paper({
    "main.tex": doc(
      "Text \\citep{a}.\n\\begin{thebibliography}{1}\n\\bibitem[{Almeida(2026)}]{a}\nDiogo Almeida. 2026.\n" +
        "\\newblock Introducing models.\n\\newblock \\url{https://example.org/jev}.\n\\end{thebibliography}",
      "\\usepackage{acl}\n\\usepackage{natbib}\n",
    ),
    "acl.sty": "\\def\\newblock{\\hskip .11em plus .33em minus -.07em}\n",
  });
  try {
    const r = prepare(dir);
    assert.equal(r.status, 0, r.stderr);
    const m = JSON.parse(readFileSync(join(dir, "work/manifest.json"), "utf8")) as { bibliography: { printed: string[] }[] };
    assert.deepEqual(m.bibliography.map((b) => b.printed), [["Diogo Almeida. 2026.", "Introducing models.", "https://example.org/jev."]]);
    const g = runPython(["-c", "import sys; sys.path.insert(0, sys.argv[1]); from texmath import cell_to_text as c; print('|'.join(" +
      "c(t) for t in sys.argv[2:]))", HARNESS, "a \\hskip .11em plus .33em minus -.07em b", "a\\hskip 0pt plus 1fil b",
      "m\\hskip .11em\\@plus.33em\\@minus.07em n", "x\\kern-.1em y", "plus and minus stay"]);
    assert.equal(g.status, 0, g.stderr);
    assert.equal(g.stdout.trim().replace(/ +/g, " "), "a b|a b|m n|x y|plus and minus stay");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// Commands that change only how text looks print their text and nothing of their own, in every place the TeX route
// converts text with cell_to_text: the abstract, a caption, a reference and a table cell. The forms are the six papers'.
const STYLE: [string, string, string][] = [
  ["\\underline", "\\underline{59.0}", "59.0"],
  ["\\cellcolor", "\\cellcolor{keepc!30}K", "K"],
  ["\\cellcolor with a colour model", "\\cellcolor[HTML]{ABCDEF}K", "K"],
  ["\\rowcolor with its overhangs", "\\rowcolor{delc!10}[2pt][2pt] Partial", "Partial"],
  ["\\rotatebox", "\\rotatebox[origin=c]{90}{Turned}", "Turned"],
  ["\\smash", "\\smash[b]{Low}", "Low"],
  ["\\raisebox", "\\raisebox{0pt}[\\height][0pt]{Raised}", "Raised"],
  ["the font switches", "{\\rmfamily\\sffamily\\ttfamily\\bfseries\\mdseries\\itshape\\slshape\\upshape\\scshape\\normalfont Plain}", "Plain"],
  ["\\leavevmode and \\color with a model", "{\\leavevmode\\color[rgb]{0.5,0.5,0.5}Grey}", "Grey"],
  ["\\fbox and \\parbox", "\\fbox{\\parbox[t]{0.25\\textwidth}{\\centering Boxed}}", "Boxed"],
  ["\\textcent", "5\\textcent{} per page", "5¢ per page"],
  ["\\enspace", "Xie\\enspace Zhang", "Xie Zhang"],
];

let styled: { places: Record<string, string[]>; leaks: Record<string, unknown> } | undefined;
function styledPaper() {
  if (styled) return styled;
  const abs = STYLE.map(([, tex], k) => `m${k} ${tex} e${k}.`).join("\n");
  const figs = STYLE.map(([, tex], k) => `\\begin{figure}\\caption{m${k} ${tex} e${k}.}\\end{figure}`).join("\n");
  const cites = STYLE.map((_, k) => `r${k}`).join(",");
  const items = STYLE.map(([, tex], k) => `\\bibitem{r${k}} m${k} ${tex} e${k}.`).join("\n");
  const dir = paper({
    "main.tex": doc(`\\begin{abstract}\n${abs}\n\\end{abstract}\n${figs}\nText \\cite{${cites}}.\n` +
      `\\begin{thebibliography}{99}\n${items}\n\\end{thebibliography}`),
  });
  try {
    const r = prepare(dir);
    assert.equal(r.status, 0, r.stderr);
    const m = JSON.parse(readFileSync(join(dir, "work/manifest.json"), "utf8")) as {
      abstract: string; figures: { caption: string }[]; bibliography: { printed: string[] }[];
    };
    const rows = STYLE.map(([, tex], k) => `m${k} & ${tex} & e${k} \\\\`).join("\n");
    const t = runPython(["-c", "import sys, json; sys.path.insert(0, sys.argv[1]); from latex_tables import parse_tabular; " +
      "print(json.dumps([' '.join(c['text'] for c in r) for r in parse_tabular(sys.argv[2])[0]]))", HARNESS, rows]);
    assert.equal(t.status, 0, t.stderr);
    const leaks = JSON.parse(readFileSync(join(dir, "work/tex_leaks.json"), "utf8"))["2 prepare TeX"] ?? {};
    styled = {
      places: {
        abstract: [m.abstract],
        caption: m.figures.map((f) => f.caption),
        reference: m.bibliography.map((b) => b.printed.join(" ")),
        cell: JSON.parse(t.stdout) as string[],
      },
      leaks,
    };
    return styled;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

for (const [name, tex, text] of STYLE) {
  test(`${name} prints its text alone in an abstract, a caption, a reference and a table cell (${tex})`, { skip }, () => {
    const k = STYLE.findIndex(([n]) => n === name);
    const { places, leaks } = styledPaper();
    for (const [where, texts] of Object.entries(places)) {
      const flat = texts.map((s) => s.replace(/\s+/g, " "));
      assert.ok(flat.some((s) => s.includes(`m${k} ${text} e${k}`)), `${where}: ${flat.find((s) => s.includes(`m${k} `)) ?? flat.join(" | ")}`);
    }
    assert.deepEqual(leaks, {});
  });
}

test("each one-character text command prints the character LaTeX's own Unicode maps give it", { skip }, () => {
  const r = runPython(["-c", `
import json, re, shutil, subprocess, sys
sys.path.insert(0, sys.argv[1])
from texmath import TEXT_SYMBOLS, cell_to_text
out = {"cent": cell_to_text(r"5\\textcent{} and \\textdegree C, \\textellipsis{} \\texttimes{} \\textasciicircum"), "dfu": None}
if shutil.which("kpsewhich"):
    m = {}
    for f in ("ts1enc.dfu", "t1enc.dfu", "omsenc.dfu", "ot1enc.dfu"):
        p = subprocess.run(["kpsewhich", f], capture_output=True, text=True).stdout.strip()
        for line in open(p, encoding="latin-1"):
            g = re.match(r"\\\\DeclareUnicodeCharacter\\{([0-9A-F]{4,5})\\}\\{\\\\(text[A-Za-z]+)\\}\\s*(?:%.*)?$", line.strip())
            if g:
                m.setdefault(g.group(2), set()).add(chr(int(g.group(1), 16)))
    out["dfu"] = {"missing": sorted(k for k in m if k not in TEXT_SYMBOLS),
                  "differs": sorted(k for k, v in m.items() if k in TEXT_SYMBOLS and TEXT_SYMBOLS[k] not in v and k != "textcompwordmark"),
                  "names": len(m)}
print(json.dumps(out))
`, HARNESS]);
  assert.equal(r.status, 0, r.stderr);
  const o = JSON.parse(r.stdout) as { cent: string; dfu: { missing: string[]; differs: string[]; names: number } | null };
  assert.equal(o.cent, "5¢ and °C, … × ^");
  if (o.dfu) {
    assert.ok(o.dfu.names >= 70, String(o.dfu.names));
    assert.deepEqual([o.dfu.missing, o.dfu.differs], [[], []]);
  }
});

test("stage 5 writes the header from the metadata and labels a figure's panels by number alone", { skip: skip || (!hasPandoc && "no pandoc") }, () => {
  const dir = paper({
    "main.tex": doc("Text.\n\\begin{figure}\\includegraphics{a.pdf}\\includegraphics{b.pdf}\\caption{Two panels.}\\end{figure}"),
  });
  try {
    assert.equal(prepare(dir).status, 0);
    writeFileSync(join(dir, "raw/metadata.json"), JSON.stringify({ id: "2611.00001v1", title: "Real Title", authors: ["A. Writer"], published: "2026-11-01", updated: "2026-11-01" }));
    mkdirSync(join(dir, "agent"), { recursive: true });
    writeFileSync(join(dir, "agent/header.md"), "# Agent Title\n");
    mkdirSync(join(dir, "work/charts"), { recursive: true });
    for (const n of ["a", "b"]) writeFileSync(join(dir, `work/charts/${n}.json`), JSON.stringify({ text_blocks: [{ text: `inside ${n}` }] }));
    // the header reads page 1's margin lines with pymupdf: a stand-in gives an empty page
    mkdirSync(join(dir, "stub"));
    writeFileSync(join(dir, "stub/pymupdf.py"), "class _Rect:\n    height = 792.0\n\n\nclass _Page:\n    rect = _Rect()\n\n" +
      "    def get_text(self, kind):\n        return {'blocks': []}\n\n\ndef open(path):\n    return [_Page()]\n");
    const r = runPython(["-c", "import runpy, sys; sys.path.insert(0, sys.argv[1]); sys.argv = sys.argv[2:]; " +
      "runpy.run_path(sys.argv[0], run_name='__main__')", join(dir, "stub"), join(ROOT, "test/support/run-stage.py"), HARNESS, "assemble.py", dir]);
    assert.equal(r.status, 0, r.stderr);
    const md = readFileSync(join(dir, "out/paper.md"), "utf8");
    assert.match(md, /^# Real Title\n/);
    assert.doesNotMatch(md, /Agent Title/);
    assert.match(md, /^Panel 1:\n- inside a\nPanel 2:\n- inside b$/m);
    assert.doesNotMatch(md, /a\.pdf|b\.pdf/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("\\numprint prints as the paper's numprint style sets, and stays a recorded leak where the style can't be read (2611.33791v1)", { skip }, () => {
  const macro = "\\newcommand{\\statnum}[1]{\\numprint{#1}}\n";
  const body = (extra = "") => (extra === "NOABS" ? "" : extra + "\\begin{abstract}We parse \\statnum{15242} values.\\end{abstract}\n") +
    "\\begin{figure}\\caption{Values: \\numprint{121287}, \\numprint{1347}, \\numprint{875}, \\numprint{3.25}, \\numprint{-5}.}\\end{figure}";
  const cases: [string, string, string, [string, string] | null][] = [
    ["\\npstyleenglish", "\\usepackage{numprint}\n\\npstyleenglish\n", "", ["Values: 121,287, 1,347, 875, 3.25, −5.", "We parse 15,242 values."]],
    ["the package's own style", "\\usepackage{numprint}\n", "", ["Values: 121 287, 1 347, 875, 3,25, −5.", "We parse 15 242 values."]],
    ["nosepfour and a separator", "\\usepackage[nosepfour]{numprint}\n\\npthousandsep{.}\n", "", ["Values: 121.287, 1347, 875, 3,25, −5.", "We parse 15.242 values."]],
    ["autolanguage without babel", "\\usepackage[autolanguage]{numprint}\n\\npthousandsep{.}\n", "", ["Values: 121,287, 1,347, 875, 3.25, −5.", "We parse 15,242 values."]],
    ["\\npfourdigitnosep, and an abstract in the preamble", "\\usepackage{numprint}\n\\npstyleenglish\n\\npfourdigitnosep\n" +
      "\\begin{abstract}We parse \\numprint{15242} and \\numprint{1347} values.\\end{abstract}\n", "NOABS",
      ["Values: 121,287, 1347, 875, 3.25, −5.", "We parse 15,242 and 1347 values."]],
    ["autolanguage with babel", "\\usepackage[english]{babel}\n\\usepackage[autolanguage]{numprint}\n", "", null],
    ["a setting in the body", "\\usepackage{numprint}\n", "\\npstylegerman\n", null],
  ];
  for (const [name, pre, extra, want] of cases) {
    const dir = paper({ "main.tex": doc(body(extra), pre + macro) });
    try {
      const r = prepare(dir);
      assert.equal(r.status, 0, `${name}: ${r.stderr}`);
      const m = JSON.parse(readFileSync(join(dir, "work/manifest.json"), "utf8")) as { abstract: string; figures: { caption: string }[] };
      const leaks = JSON.parse(readFileSync(join(dir, "work/tex_leaks.json"), "utf8"))["2 prepare TeX"] ?? {};
      if (want) {
        assert.deepEqual([m.figures[0]!.caption, m.abstract], want, name);
        assert.equal(leaks.numprint, undefined, name);
      } else {
        assert.ok(leaks.numprint?.count >= 2, `${name}: ${JSON.stringify(leaks)}`);
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

test("the worklist never asks for agent/header.md: the header is code's, on either route", { skip }, () => {
  for (const route of ["tex", "pdf"]) {
    const dir = mkdtempSync(join(tmpdir(), "paper-desk-worklist-"));
    try {
      for (const d of ["work", "out", "raw"]) mkdirSync(join(dir, d));
      writeFileSync(join(dir, "work/manifest.json"), JSON.stringify({ route, figures: [{ id: "fig1", number: 1, caption: "A plot." }], equations: [] }));
      writeFileSync(join(dir, "out/paper.md"), "# A Paper\n");
      writeFileSync(join(dir, "raw/metadata.json"), JSON.stringify({ id: "2611.00001v1", title: "A Paper" }));
      if (route === "pdf") writeFileSync(join(dir, "raw/no_tex_source"), "");
      const r = runPython(["-c", "import sys, json; sys.path.insert(0, sys.argv[1]); import cli; " +
        "print(json.dumps({'items': [i['target'] for i in cli.build_worklist(sys.argv[2])['items']], " +
        "'missing': cli._find_missing_agent_files(__import__('pathlib').Path(sys.argv[2]))}))", HARNESS, dir]);
      assert.equal(r.status, 0, r.stderr);
      const w = JSON.parse(r.stdout) as { items: string[]; missing: string[] };
      for (const list of [w.items, w.missing]) {
        assert.ok(list.includes("agent/overview.md") && list.includes("agent/figures/fig1.md"), `${route}: ${JSON.stringify(w)}`);
        assert.ok(!list.some((t) => /header/.test(t)), `${route}: ${JSON.stringify(w)}`);
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

/** A PNG chunk, with its CRC. */
const pngChunk = (type: string, data: Buffer) => {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length);
  const body = Buffer.concat([Buffer.from(type, "latin1"), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(body));
  return Buffer.concat([len, body, crc]);
};
/** Each chunk type of a PNG, in order. */
const pngChunks = (b: Buffer) => {
  const out: string[] = [];
  for (let i = 8; i + 8 <= b.length; i += 12 + b.readUInt32BE(i)) out.push(b.subarray(i + 4, i + 8).toString("latin1"));
  return out;
};

test("a figure PNG keeps only IHDR, PLTE, IDAT and IEND, and an image's size is read before it is decoded", { skip }, () => {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(3, 0);
  ihdr.writeUInt32BE(2, 4);
  ihdr[8] = 8;
  ihdr[9] = 3;
  const png = Buffer.concat([Buffer.from("89504e470d0a1a0a", "hex"), pngChunk("IHDR", ihdr), pngChunk("tEXt", Buffer.from("Comment\0SENTINEL-T")),
    pngChunk("PLTE", Buffer.from("ff0000", "hex")), pngChunk("zTXt", Buffer.from("k\0\0SENTINEL-Z")), pngChunk("pHYs", Buffer.alloc(9)),
    pngChunk("IDAT", deflateSync(Buffer.alloc(9))), pngChunk("iTXt", Buffer.from("k\0\0\0\0\0SENTINEL-I")), pngChunk("eXIf", Buffer.from("SENTINEL-E")),
    pngChunk("tIME", Buffer.alloc(7)), pngChunk("IEND", Buffer.alloc(0))]);
  // a JPEG's start: a comment and an EXIF segment, then the frame header (8 bits, 7 rows, 5 columns)
  const seg = (m: number, d: Buffer) => Buffer.concat([Buffer.from([0xff, m, (d.length + 2) >> 8, (d.length + 2) & 255]), d]);
  const jpeg = Buffer.concat([Buffer.from([0xff, 0xd8]), seg(0xfe, Buffer.from("SENTINEL-C")), seg(0xe1, Buffer.from("Exif\0\0SENTINEL-X")),
    seg(0xc4, Buffer.alloc(20)), seg(0xc2, Buffer.from([8, 0, 7, 0, 5, 1, 1, 0x11, 0]))]);
  const scratch = mkdtempSync(join(tmpdir(), "fresh-png-"));
  const r = runPython(["-c", "import sys, json; sys.path.insert(0, sys.argv[1]); import fresh_png as f; png = bytes.fromhex(sys.argv[2]); out = {}\n" +
    "out['png'] = f.critical_png(png).hex()\n" +
    "for name, b in (('truncated', png[:-5]), ('no IHDR first', png[:8] + png[33:]), ('trailing bytes', png + b'x'), ('not a PNG', b'GIF89a')):\n" +
    "    try:\n        f.critical_png(b); out[name] = 'kept'\n    except ValueError:\n        out[name] = 'refused'\n" +
    "out['sizes'] = [f.pixel_size(png), f.pixel_size(bytes.fromhex(sys.argv[3])), f.pixel_size(b'GIF89a'), f.pixel_size(b'\\xff\\xd8\\xff\\xd9')]\n" +
    // refused from the header alone, before pymupdf is imported (this python has none)
    "import os, struct; d = sys.argv[4]; big = png[:16] + struct.pack('>II', 20000, 20000) + png[24:]\n" +
    "out['written'] = []\n" +
    "for name, b in (('big.png', big), ('anim.gif', b'GIF89a' + bytes(20))):\n" +
    "    open(os.path.join(d, name), 'wb').write(b); out['written'].append([f.write(os.path.join(d, name), os.path.join(d, name + '.out')), os.path.exists(os.path.join(d, name + '.out'))])\n" +
    "print(json.dumps(out))", HARNESS, png.toString("hex"), jpeg.toString("hex"), scratch]);
  assert.equal(r.status, 0, r.stderr);
  const out = JSON.parse(r.stdout) as Record<string, unknown>;
  const kept = Buffer.from(out.png as string, "hex");
  assert.deepEqual(pngChunks(png), ["IHDR", "tEXt", "PLTE", "zTXt", "pHYs", "IDAT", "iTXt", "eXIf", "tIME", "IEND"]);
  assert.deepEqual(pngChunks(kept), ["IHDR", "PLTE", "IDAT", "IEND"]);
  assert.ok(!kept.includes("SENTINEL"));
  assert.deepEqual([out.truncated, out["no IHDR first"], out["trailing bytes"], out["not a PNG"]], ["refused", "refused", "refused", "refused"]);
  assert.deepEqual(out.sizes, [[3, 2], [5, 7], null, null]);
  assert.deepEqual(out.written, [[false, false], [false, false]]);
  rmSync(scratch, { recursive: true, force: true });
});

const IMAGE_PY = process.env.PAPER_EXTRACT_PYTHON;
// two images with text in their metadata, and the one-page PDF the header reads, made with the harness's own pymupdf
const MAKE_IMAGES = `import sys, struct, zlib, pymupdf
raw = sys.argv[1]
pix = pymupdf.Pixmap(pymupdf.csRGB, pymupdf.IRect(0, 0, 40, 30), 0)
pix.clear_with(120)
jpg = pix.tobytes("jpeg")
seg = lambda m, d: b"\\xff" + m + struct.pack(">H", len(d) + 2) + d
open(raw + "/src/photo.jpg", "wb").write(jpg[:2] + seg(b"\\xfe", b"SENTINEL-COMMENT") + seg(b"\\xe1", b"Exif\\x00\\x00SENTINEL-EXIF") + jpg[2:])
png = pymupdf.Pixmap(pymupdf.csRGB, pymupdf.IRect(0, 0, 30, 20), 1).tobytes("png")
chunk = lambda t, d: struct.pack(">I", len(d)) + t + d + struct.pack(">I", zlib.crc32(t + d) & 0xffffffff)
open(raw + "/src/plot.png", "wb").write(png[:33] + chunk(b"tEXt", b"Comment\\x00SENTINEL-TEXT") + png[33:])
d = pymupdf.open()
d.new_page()
d.save(raw + "/paper.pdf")
`;

test("raster figures from the source reach out/ as fresh PNGs with no text from their metadata, and source comments stay in work/", {
  skip: skip || (!hasPandoc && "no pandoc") || (!IMAGE_PY && "PAPER_EXTRACT_PYTHON is not set"),
}, () => {
  const dir = paper({
    "main.tex": doc("Text.\n% SENTINEL-SOURCE this commented-out passage has well over twelve words, so stage five keeps it as prose\n" +
      "\\begin{figure}\\includegraphics{photo.jpg}\\includegraphics{plot.png}\\caption{Two images.}\\end{figure}"),
  });
  try {
    const mk = runPython(["-c", MAKE_IMAGES, join(dir, "raw")], { python: IMAGE_PY! });
    assert.equal(mk.status, 0, mk.stderr);
    for (const [f, s] of [["photo.jpg", "SENTINEL-EXIF"], ["photo.jpg", "SENTINEL-COMMENT"], ["plot.png", "SENTINEL-TEXT"]]) {
      assert.ok(readFileSync(join(dir, "raw/src", f!)).includes(s!), `${f} carries ${s}`);
    }
    assert.equal(prepare(dir).status, 0);
    writeFileSync(join(dir, "raw/metadata.json"), JSON.stringify({ id: "2611.00001v1", title: "Real Title", authors: ["A. Writer"], published: "2026-11-01", updated: "2026-11-01" }));
    const env: Record<string, string> = { PATH: `${dirname(IMAGE_PY!)}:/usr/bin:/bin:${dirname(spawnSync("which", ["pandoc"], { encoding: "utf8" }).stdout.trim())}`,
      HOME: dir, LANG: "en_US.UTF-8", ...(process.env.TIKTOKEN_CACHE_DIR ? { TIKTOKEN_CACHE_DIR: process.env.TIKTOKEN_CACHE_DIR } : {}) };
    const r = runPython([join(ROOT, "test/support/run-stage.py"), HARNESS, "assemble.py", dir], { python: IMAGE_PY!, env });
    assert.equal(r.status, 0, r.stdout + r.stderr);
    const figures = readdirSync(join(dir, "out/figures")).filter((f) => !f.endsWith(".json")).sort();
    assert.equal(figures.length, 2, String(figures));
    for (const f of figures) {
      assert.match(f, /\.png$/);
      assert.deepEqual(pngChunks(readFileSync(join(dir, "out/figures", f))), ["IHDR", "IDAT", "IEND"], f);
    }
    const all = (sub: string): string[] => readdirSync(join(dir, sub), { withFileTypes: true })
      .flatMap((e) => (e.isDirectory() ? all(join(sub, e.name)) : [join(sub, e.name)]));
    for (const f of all("out")) assert.ok(!readFileSync(join(dir, f)).includes("SENTINEL"), f);
    assert.ok(!existsSync(join(dir, "out/source_comments.md")));
    assert.match(readFileSync(join(dir, "work/source_comments.md"), "utf8"), /SENTINEL-SOURCE/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
