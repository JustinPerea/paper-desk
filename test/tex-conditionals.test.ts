import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";
import { hasPython, runPython } from "./support/python";

/**
 * A paper's own conditionals (`\ifpreprint ... \else ... \fi` on a \newif flag, `\ifdefined\name`, `\iffalse`) are
 * decided by TeX, not guessed. build_tex.py compiles a marked copy of the build once; the markers report each flag's
 * value and TeX's nesting level where the conditional stands, and prepare_tex.py keeps the branch TeX took. Anything
 * TeX does not confirm is left as written, where the leak record catches it. test/support/tex-conditionals.py writes
 * the cases.
 */
const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const HARNESS = join(ROOT, "agent/subagents/extractor/sandbox/workspace/paper_extract/harness");
const hasTeX = spawnSync("pdflatex", ["--version"]).status === 0 && spawnSync("pdfinfo", ["-v"]).status === 0;
const tmp = mkdtempSync(join(tmpdir(), "tex-conditionals-"));
after(() => rmSync(tmp, { recursive: true, force: true }));

type Cond = { name: string; kind: string; test: string; parent: number | null; moved: boolean; in_def: boolean; prefixed: boolean; why: string | null };
type Out = {
  nesting: Cond[]; skipped_text: Cond[]; contexts: Cond[]; interval: Cond[];
  marked: string; roles: Record<string, [number, string]>; set_inside: [string, string];
  decide: Record<string, [string | null, string | null][]>;
  resolved: string; mismatch: boolean; setters: string;
  guard: Record<string, string | null>;
  timing: Record<string, number>; deep_nesting: { unchanged: boolean; left: number; seconds: number };
  probe_fails: { summary: { decided: number; probe_failed: string | null }; files: string[]; forged_gone: boolean; whys: string[]; probe_dir_gone: boolean };
  tex?: Paper;
  tex_flips?: Paper;
};
type Paper = {
  runs: Record<string, { code: number; last: string; err: string }>; probe: { ran: boolean; failed: string | null }; flags: string[];
  decisions: Record<string, [string | null, string | null]>; body: string; captions: string[]; table_captions: string[];
  bibliography: { venue: string }[]; probe_dir_gone: boolean; forged_gone: boolean;
};
let cached: Out | undefined;
const results = () => {
  if (!cached) {
    const r = runPython([join(ROOT, "test/support/tex-conditionals.py"), HARNESS, tmp], { timeout: 600_000 });
    assert.equal(r.status, 0, r.stderr);
    cached = JSON.parse(r.stdout) as Out;
  }
  return cached;
};
const skip = { skip: !hasPython && "no python3 on this machine" };
const skipTeX = { skip: (!hasPython && "no python3 on this machine") || (!hasTeX && "no pdflatex and pdfinfo on this machine") };

test("the scan pairs each test with its \\else and \\fi, and skips comments, \\verb, verbatim and macros named \\if...{", skip, () => {
  const o = results();
  assert.deepEqual(o.nesting.map((c) => [c.name, c.kind, c.parent]), [["ifpre", "flag", null], ["ifx", "primitive", 0]]);
  assert.equal(o.nesting[0]?.test, "\\ifpre A \\ifx\\a\\b B\\else C\\fi \\else D\\fi ");
  assert.deepEqual(o.skipped_text.map((c) => [c.name, c.kind, c.test]), [["name", "def", "\\ifdefined\\name X\\fi"]]);
});

test("a conditional in a text argument is marked where it stands; one in a table, a length or an optional argument is marked around it", skip, () => {
  const c = results().contexts;
  assert.deepEqual(c.map((x) => [x.test.trim(), x.moved, x.in_def, x.prefixed]), [
    ["\\ifpre B\\fi", false, false, false], // \caption{...}
    ["\\ifpre 1em\\fi", true, false, false], // \hspace{...}
    ["\\ifpre\\hline\\fi", true, false, false], // a tabular
    ["\\ifpre x\\fi", true, false, false], // \item[...]
    ["\\ifpre z\\fi", true, true, false], // \newcommand's body
    ["\\ifpre w\\fi", true, true, false], // \AtBeginDocument
    ["\\ifpre u\\fi", false, false, true], // after \unless
    ["\\ifpre v\\fi", false, false, true], // after \expandafter
  ]);
  for (const x of c.slice(4)) assert.ok(x.why, x.test);
  const iv = results().interval;
  assert.match(String(iv[0]?.why), /does not close/, "inside the unclosed [ of an interval");
  assert.equal(iv[1]?.why, null, "the paragraph break ends the interval's [");
});

test("markers: a value, each branch and the \\fi where a conditional stands; a value before and after a table", skip, () => {
  const o = results();
  assert.equal(o.marked, "x \\PDCONDflag{0}{ifpre}\\ifpre \\PDCONDbr{1}A\\else \\PDCONDbr{2}B\\fi \\PDCONDbr{3}y "
    + "\\PDCONDflag{4}{ifpre}\\begin{tabular}{l}\\ifpre\\hline\\fi\\end{tabular}\\PDCONDflag{5}{ifpre} z");
  assert.deepEqual(o.roles, { 0: [0, "at"], 1: [0, "then"], 2: [0, "else"], 3: [0, "end"], 4: [1, "before"], 5: [1, "after"] });
  assert.equal(o.set_inside[0], "\\begin{tabular}{l}\\pretrue\\ifpre\\hline\\fi\\end{tabular}", "no marker when the flag is set inside the table");
  assert.match(o.set_inside[1], /sets the flag/);
});

test("a value counts only when the levels show TeX paired the test as the scan did and took the branch the value gives", skip, () => {
  const d = results().decide;
  assert.deepEqual(d.true, [["T", null]]);
  assert.deepEqual(d.false, [["F", null]]);
  assert.match(String(d.never_ran?.[0]?.[1]), /never reached/);
  assert.match(String(d.other_nonce?.[0]?.[1]), /never reached/, "a log line without this run's nonce is not read");
  assert.match(String(d.wrong_branch?.[0]?.[1]), /another branch/);
  assert.match(String(d.closed_elsewhere?.[0]?.[1]), /did not close it/);
  assert.match(String(d.disagree?.[0]?.[1]), /disagree \(F, T\)/);
  assert.match(String(d.not_a_flag?.[0]?.[1]), /not a true\/false flag/);
  for (const v of Object.values(d)) assert.ok(v[0]?.[0] === null || v[0]?.[1] === null);
});

test("in a table or an argument, a conditional is decided only when nothing in the paper could change its flag out of the markers' sight", skip, () => {
  const g = results().guard;
  assert.match(String(g.plain), /did not run the markers/, "no hidden setter: it goes to the probe (no log here)");
  assert.match(String(g.top_level_setter), /did not run the markers/, "a setter at the top level is seen where it stands");
  assert.match(String(g.set_in_macro), /a macro in the paper sets/);
  assert.match(String(g.set_in_hook), /a macro in the paper sets/);
  assert.match(String(g.csname), /spells the name out/);
  assert.match(String(g.setboolean), /spells the name out/);
  assert.match(String(g.undeclared), /does not declare itself/);
});

test("the scan is linear on hostile text, and conditionals nested past the cap leave the file as written", skip, () => {
  const o = results();
  for (const [k, s] of Object.entries(o.timing)) assert.ok(s < 15, `${k}: ${s}s for about 1 MB`);
  assert.ok(o.deep_nesting.unchanged);
  assert.equal(o.deep_nesting.left, 5000);
});

test("resolving keeps the branch TeX took, as TeX reads the spaces around it, and drops a flag's setters", skip, () => {
  const o = results();
  assert.equal(o.resolved, "a \\hline cell Yz end", "\\hline does not run into the next word; the line end after \\fi is skipped");
  assert.ok(o.mismatch, "an entry whose end differs from the scan's is not applied");
  assert.equal(o.setters, "A\nB C \\premise");
});

test("when the marked copy does not compile like the build, nothing is decided, and a conditionals.json the paper ships is replaced", skip, () => {
  const p = results().probe_fails;
  assert.equal(p.summary.decided, 0);
  assert.match(String(p.summary.probe_failed), /did not compile like the build/);
  assert.deepEqual(p.files, ["main.tex", "sub/x.tex"]);
  assert.deepEqual(p.whys, [p.summary.probe_failed]);
  assert.ok(p.forged_gone);
  assert.ok(p.probe_dir_gone);
});

test("pdflatex decides a paper's flags and \\ifdefined tests, and prepare_tex keeps the branches it took (2611.26897v1, 2611.33791v1 shapes)", skipTeX, () => {
  const t = results().tex!;
  for (const [script, r] of Object.entries(t.runs)) assert.equal(r.code, 0, `${script}: ${r.err}`);
  assert.deepEqual(t.probe, { ran: true, failed: null });
  assert.deepEqual(t.flags, ["ifpre"]);
  assert.ok(t.forged_gone, "the build's conditionals.json is the probe's");
  assert.ok(t.probe_dir_gone);
  const by = (name: string) => Object.entries(t.decisions).filter(([k]) => k.split(":")[1] === name).map(([, v]) => v);
  assert.deepEqual(by("brand"), [["T", null]], "\\providecommand before \\documentclass");
  assert.deepEqual(by("cleanbuild"), [["F", null]], "a name nothing defines");
  assert.deepEqual(by("cvprbuild"), [["F", null]], "in the shipped .bbl");
  assert.deepEqual(by("iffalse"), [["F", null]]);
  const pre = by("ifpre");
  assert.equal(pre.filter(([v]) => v === "T").length, 6,
    "the body, two \\input files, the caption, the table row and the floats' branch");
  assert.ok(pre.some(([, why]) => /inside a definition/.test(String(why))));
  assert.ok(pre.some(([, why]) => /\\unless/.test(String(why))));
  assert.ok(pre.some(([, why]) => /never reached/.test(String(why))), "inside the \\iffalse block");

  const b = t.body;
  for (const s of ["PRE-ON{} end.", "BRANDED.", "NOTCLEAN.", "SEC-ON", "\\hline cell"]) assert.ok(b.includes(s), s);
  for (const s of ["PRE-OFF", "PLAIN", "HIDDEN-BLOCK", "SEC-OFF", "\\pretrue", "APPENDIX-ELSE", "961-failure"]) assert.ok(!b.includes(s), s);
  assert.match(b, /The main text reports the repeated evaluations\.\s+With the same cache\./, "2611.26897v1's appendix");
  assert.doesNotMatch(b, /^CLEAN\./m);
  assert.ok(b.includes("\\unless\\ifpre UNLESS-YES\\else UNLESS-NO\\fi"), "undecided: left as written for the leak record");
  assert.deepEqual(t.captions, ["Cap CAP-ON.", "Figure PRE-FIG."]);
  // the floats of the branch TeX did not take are not extracted, and none is printed twice (2611.26897v1's Table 2)
  assert.deepEqual(t.table_captions, ["Table PRE-TAB."]);
  assert.equal(t.bibliography[0]?.venue, "Available at the web.");
});

test("a macro that sets the flag inside a table cell, globally or only for the cell, leaves the table's conditionals undecided, not wrong", skipTeX, () => {
  const t = results().tex_flips!;
  for (const [script, r] of Object.entries(t.runs)) assert.equal(r.code, 0, `${script}: ${r.err}`);
  const d = Object.values(t.decisions);
  assert.equal(d.filter(([v, why]) => v === null && /a macro in the paper sets/.test(String(why))).length, 3);
  assert.deepEqual(d.filter(([v]) => v !== null), [["T", null]], "the one outside any table");
  // TeX prints LOCAL-OFF there: \flipl's \prefalse holds inside the cell, and the cell's group restores \ifpre before
  // the marker after the table, which would read T
  assert.ok(t.body.includes("\\ifpre LOCAL-ON\\else LOCAL-OFF\\fi"));
  assert.ok(t.body.includes("\\ifpre FLIPPED-ON\\else FLIPPED-OFF\\fi"));
  assert.ok(t.body.includes("Top TOP-ON."));
});
