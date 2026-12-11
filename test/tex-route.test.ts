import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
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

test("\\text{... $v$ ...} inside a display environment and in prose does not stop stage 2 (lab 2611.34624)", { skip }, () => {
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

test("validate finds the chart of a trimmed figure from a panel's source file (lab 1706.03762, meaning.py)", { skip }, () => {
  const dir = mkdtempSync(join(tmpdir(), "tex-route-"));
  try {
    const r = runPython([join(ROOT, "test/support/meaning-segments.py"), HARNESS, dir]);
    assert.equal(r.status, 0, r.stderr);
    const out = JSON.parse(r.stdout) as { trimmed: [string, boolean]; missing: [string, boolean] };
    assert.equal(out.trimmed[1], true, out.trimmed[0]);
    assert.match(out.trimmed[0], /1 line segments matched/);
    assert.equal(out.missing[1], false, "a panel whose chart cannot be found fails the check");
    assert.match(out.missing[0], /no chart/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
