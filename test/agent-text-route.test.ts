import assert from "node:assert/strict";
import { copyFileSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import { afterEach, test } from "node:test";
import { fileURLToPath } from "node:url";
import { FakeExtractSandbox, ID, runExtract, syntheticBundle } from "./support/extract-sim";
import type { FakeGitHub } from "./support/fake-github";
import { hasPython, runPython } from "./support/python";

/**
 * agent/claims.json and agent/measure_disputes.json feed the validator's checks and are never published: assemble_pdf
 * copies only agent/data and agent/code into out/, and extract_pdf uploads only allowed paths under out/. The one way
 * out is validation_report.md, which a PASS bundle publishes. These tests hold that the report gives claims and
 * disputes as counts (each claim's verdict goes to check/, beside out/, for the worklist), that a line which may quote
 * agent text is written only beside a failure, and, with the harness's own Python, that a real bundle built from a
 * paper whose agent files hold a sentinel publishes it nowhere.
 */
const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const HARNESS = join(ROOT, "agent/subagents/extractor/sandbox/workspace/paper_extract/harness");
const S = "Zqxvsentinel";
const NUMBER = "7.31337";
const EXPR = "300 * 7.5 - 0.4";

const sandboxes: FakeExtractSandbox[] = [];
const temps: string[] = [];
afterEach(() => {
  for (const s of sandboxes.splice(0)) s.dispose();
  for (const d of temps.splice(0)) rmSync(d, { recursive: true, force: true });
});
const sandbox = () => {
  const s = new FakeExtractSandbox();
  sandboxes.push(s);
  return s;
};

/** Every text GitHub holds after a run: each blob, each PR's title and body. */
function published(github: FakeGitHub): string[] {
  return [...[...github.blobs.values()].map((b) => b.toString("utf8")), ...[...github.pulls.values()].flatMap((p: any) => [String(p.title ?? ""), String(p.body ?? "")])];
}
const holds = (texts: readonly string[], needle: string) => texts.filter((t) => t.toLowerCase().includes(needle.toLowerCase()));

let cases: any;
const run = () => {
  if (!cases) {
    const r = runPython([join(ROOT, "test/support/agent_text_route.py"), HARNESS]);
    assert.equal(r.status, 0, r.stderr);
    cases = JSON.parse(r.stdout);
  }
  return cases;
};

test("section 4 gives counts only; each claim's verdict goes to check/, and an error's reason is the harness's own text", { skip: !hasPython }, () => {
  type Case = { lines: string[]; failed: boolean; verdicts: string[]; errors: string[] };
  const c = run().claims as Record<string, Case>;
  for (const [name, v] of Object.entries(c)) {
    assert.deepEqual(holds(v.lines, S), [], name);
    assert.deepEqual(holds(v.lines, NUMBER), [], name);
    assert.deepEqual(holds(v.errors, S), [], name);
  }
  const ok = ["- claims: 1 checked; OK"];
  const one = ["- FAIL; claims: 1 checked, 1 does not check"];
  const lines = (name: string) => [c[name]!.lines, c[name]!.failed, c[name]!.verdicts];
  assert.deepEqual(lines("OK"), [ok, false, ["OK"]]);
  assert.deepEqual(lines("OK, several values"), [ok, false, ["OK"]]);
  assert.deepEqual(lines("DIFF"), [one, true, ["DIFF"]]);
  // the printed values disagree: a count in the report like any claim that checks, the sentence on the worklist only
  assert.deepEqual(lines("PAPER"), [ok, false, ["PAPER"]]);
  assert.deepEqual(lines("STALE"), [one, true, ["STALE"]]);
  assert.deepEqual(lines("unprinted"), [one, true, ["UNPRINTED"]]);
  for (const name of ["unknown name", "stated as text", "unknown op", "syntax error", "not an object", "no expr"])
    assert.deepEqual(lines(name), [one, true, ["ERROR"]], name);
  assert.deepEqual(lines("two claims"), [["- FAIL; claims: 2 checked, 1 does not check"], true, ["OK", "ERROR"]]);
  assert.deepEqual(lines("not a list"), [["- FAIL; `agent/claims.json` is not a list of claims"], true, []]);
  assert.deepEqual(lines("repeated key"), [["- FAIL; `agent/claims.json`: repeated key"], true, []]);
  assert.deepEqual(lines("NaN"), [["- FAIL; `agent/claims.json`: NaN or Infinity"], true, []]);
  assert.deepEqual(lines("not JSON"), [["- FAIL; `agent/claims.json` is not readable JSON"], true, []]);
  assert.deepEqual(lines("empty"), [["- none (`agent/claims.json` lists no claims)"], false, []]);
});

test("a measure dispute is a count in the report, on an OK line as well", { skip: !hasPython }, () => {
  const d = run().disputes as Record<string, { line: string; ok: boolean }>;
  assert.deepEqual(Object.keys(d).sort(), ["bars", "lines", "markers"]);
  for (const [name, v] of Object.entries(d)) {
    assert.equal(v.ok, true, name);
    assert.match(v.line, /; 2 measured values disputed in agent\/measure_disputes\.json \(excuses nothing\)$/, name);
    assert.deepEqual(holds([v.line], S), [], name);
    assert.deepEqual(holds([v.line], NUMBER), [], name);
  }
});

test("every report line that may quote agent text is one report_guard knows, and a passing report holds none", { skip: !hasPython }, () => {
  const g = run().guard as { templates: string[]; each: Record<string, string[]>; pass_lines: string[] };
  assert.deepEqual(g.templates, ["agent text excerpt", "agent-text checks stopped", "ambiguous JSON", "meaning checks stopped", "pgfplots coordinates", "unreadable data file"]);
  for (const name of g.templates) assert.deepEqual(g.each[name], [name], name);
  assert.deepEqual(g.pass_lines, []);

  // Each template is a line the harness writes. Every use of an exception's variable in the modules that write the
  // report (read from their syntax tree, so str(e), e.args, "%s" % e and an alias all count; type(e) and isinstance
  // do not), and every read of the current exception without one (traceback, sys.exc_info), is one of the stopped-on
  // and pgfplots templates, or an AmbiguousJSON reason, which the code writes: a new one fails here until
  // report_guard.py lists it or it is shown to quote no agent text.
  const src = (f: string) => readFileSync(join(HARNESS, f), "utf8");
  const scan = runPython([join(ROOT, "test/support/exception_uses.py"), HARNESS, "validate.py", "meaning.py", "prose_rules.py", "claims_check.py", "agent_data.py", "report_guard.py"]);
  assert.equal(scan.status, 0, scan.stderr);
  assert.deepEqual(JSON.parse(scan.stdout), {
    "validate.py": [
      'mrep, mfail = [f"- FAIL; the meaning checks stopped on {type(e).__name__}: {str(e)[:120]}"], ["meaning checks stopped"]',
      'f"- FAIL; the agent-text checks stopped on {type(e).__name__}: {str(e)[:120]}"]',
    ],
    "meaning.py": [
      'f"({e.reason if isinstance(e, agent_data.AmbiguousJSON) else type(e).__name__})")',
      'line, ok = f"- Figure {n}: FAIL; pgfplots coordinates are not numbers ({e})", False',
    ],
    "prose_rules.py": ['ambiguous.append(f"{rel} ({e.reason})")'],
    // a claim's ERROR reason goes to check/claim_verdicts.json, never the report, and is one of claims_check's own
    // fixed phrases (Bad is raised only with them; see below)
    "claims_check.py": ['return {"verdict": "ERROR", "why": str(e)}', 'return [f"- FAIL; `agent/claims.json`: {e.reason}"], True, []'],
    "agent_data.py": [],
    "report_guard.py": [],
  });
  // Bad's reasons are fixed strings, or name one of the functions claims_check allows
  assert.deepEqual([...src("claims_check.py").matchAll(/raise Bad\((?!"[^"{}]*"\)|f"\{name\} [^"{}]*"\))/g)].length, 0);
  assert.ok([...src("claims_check.py").matchAll(/raise Bad\(/g)].length > 20);
  // AmbiguousJSON's reasons are fixed strings
  assert.deepEqual([...src("agent_data.py").matchAll(/raise AmbiguousJSON\(([^)]*)\)/g)].map((m) => m[1]), ['"repeated key"', '"NaN or Infinity"', '"number past a float\'s range"']);
  assert.match(src("meaning.py"), /FAIL; `\{rel\}` is not a readable JSON file "/);
  // the excerpt template quotes a hit, not an exception
  assert.ok(src("prose_rules.py").includes('rep += [f"  - `{rel}`: {rule}: `{ex}`" for rel, rule, ex in found[:30]]'));
  assert.match(src("prose_rules.py"), /"- FAIL; JSON that readers may take two ways /);
  // validate.py runs the guard on the finished report, before it sets the verdict
  const v = src("validate.py");
  assert.ok(v.indexOf("report_guard.stray(report)") > 0 && v.indexOf("report_guard.stray(report)") < v.indexOf('head = [f"**Verdict:'));
});

test("agent files beside out/ are never published, and a file in out/code stops the upload", async () => {
  const beside = () => ({
    "agent/claims.json": JSON.stringify([{ claim: `${S} claim`, where: S, expr: NUMBER, stated: Number(NUMBER) }]),
    "agent/measure_disputes.json": JSON.stringify({ fig1: [S] }),
    "agent/ocr_misreads.json": JSON.stringify({ fig1: [S.toLowerCase()] }),
    "work/notes.json": JSON.stringify({ note: S }),
  });
  const box = sandbox();
  box.beside = beside;
  const { result, github } = await runExtract({ sandbox: box });
  assert.equal(result.pr, 1, result.summary);
  assert.deepEqual(holds([...published(github), result.summary], S), []);
  assert.deepEqual(holds([...published(github), result.summary], NUMBER), []);

  const box2 = sandbox();
  box2.beside = beside;
  box2.bundle = (stem) => ({ ...syntheticBundle(stem), "code/fit.py": `print("${S}")\n` });
  const r2 = await runExtract({ sandbox: box2 });
  assert.equal(r2.result.pr, null);
  assert.match(r2.result.summary, /\(bundle_rejected\)/);
  assert.deepEqual(holds([...published(r2.github), r2.result.summary], S), []);
});

/**
 * The real harness on its own synthetic chart PDF (tests/chart_panels/synth.pdf, which carries no paper's licence),
 * with sentinel agent files, then the real bundle through extract_pdf and the root's PR step. It needs the harness's
 * Python environment (pymupdf, tiktoken with o200k_base cached): PAPER_EXTRACT_PYTHON names its interpreter,
 * TIKTOKEN_CACHE_DIR the cache, and PAPER_EXTRACT_PATH the PATH it runs with (poppler's pdfinfo on it; the default is
 * the interpreter's folder, /usr/bin and /bin). The template's smoke run checks the same on every build.
 */
const PY = process.env.PAPER_EXTRACT_PYTHON;
test("a real bundle from a paper whose agent files hold a sentinel publishes it nowhere; an echo that may quote it fails the run", { skip: !PY && "PAPER_EXTRACT_PYTHON is not set" }, async () => {
  const dir = mkdtempSync(join(tmpdir(), "paper-desk-route-"));
  temps.push(dir);
  mkdirSync(join(dir, "in"));
  mkdirSync(join(dir, "home"));
  copyFileSync(join(HARNESS, "tests/chart_panels/synth.pdf"), join(dir, "in", `${ID}.pdf`));
  const env: Record<string, string> = {
    PATH: process.env.PAPER_EXTRACT_PATH ?? `${dirname(PY!)}:/usr/bin:/bin`,
    HOME: join(dir, "home"),
    TMPDIR: join(dir, "home"),
    LANG: "en_US.UTF-8",
    ...(process.env.TIKTOKEN_CACHE_DIR ? { TIKTOKEN_CACHE_DIR: process.env.TIKTOKEN_CACHE_DIR } : {}),
  };
  const harness = (input: string) => {
    const code = 'import sys; sys.path.insert(0, sys.argv[1]); sys.argv = ["paper-extract", "run", sys.argv[2], "--route", "pdf", "--out", sys.argv[3]]; from harness.cli import main; sys.exit(main())';
    return runPython(["-c", code, dirname(HARNESS), input, join(dir, "out")], { python: PY!, env, timeout: 300_000 });
  };
  const paper = join(dir, "out", ID);
  const files = (root: string, sub = ""): Record<string, Buffer> => {
    const out: Record<string, Buffer> = {};
    for (const e of readdirSync(join(root, sub), { withFileTypes: true })) {
      const rel = sub ? `${sub}/${e.name}` : e.name;
      if (e.isDirectory()) Object.assign(out, files(root, rel));
      else out[rel] = readFileSync(join(root, rel));
    }
    return out;
  };
  const first = harness(join(dir, "in", `${ID}.pdf`));
  assert.equal(first.status, 0, first.stdout + first.stderr);

  // A PASS run with the sentinel in every unpublished agent file: nothing under out/ holds it, nor does GitHub after
  // extract_pdf uploads the bundle and the root opens the PR.
  mkdirSync(join(paper, "agent"));
  // claims over numbers synth.pdf prints (7.5, 300, 0.4): one that holds and one whose printed values disagree, whose
  // expr goes to check/claim_verdicts.json; that expr is the sentinel, since every number in a claim is the paper's
  writeFileSync(join(paper, "agent/claims.json"), JSON.stringify([
    { claim: `${S} claim`, where: `${S} where`, expr: "7.5 * 0.4", stated: 0.4, op: ">" },
    { claim: `${S} claim`, where: `${S} where`, expr: EXPR, stated: 0.4, expect: "mismatch" },
  ]));
  writeFileSync(join(paper, "agent/measure_disputes.json"), JSON.stringify({ unnumbered1: [`${S} bar`] }));
  writeFileSync(join(paper, "agent/ocr_misreads.json"), JSON.stringify({ unnumbered1: [S.toLowerCase()] }));
  const pass = harness(paper);
  assert.equal(pass.status, 0, pass.stdout + pass.stderr);
  const out = files(join(paper, "out"));
  const report = out["validation_report.md"]!.toString("utf8");
  assert.match(report, /\*\*Verdict: PASS\*\*/);
  assert.match(report, /^- claims: 2 checked; OK$/m);
  const verdicts = JSON.parse(readFileSync(join(paper, "check/claim_verdicts.json"), "utf8"));
  assert.deepEqual(verdicts.claims.map((r: { verdict: string }) => r.verdict), ["OK", "PAPER"]);
  assert.deepEqual(verdicts.claims[1].expr, [EXPR]);
  // section 5 read both excuse files, under the synthetic paper's one figure, and gives only their counts
  assert.match(report, /^- `agent\/measure_disputes\.json`: 1 entry, 1 under a figure of this paper$/m);
  assert.match(report, /^- `agent\/ocr_misreads\.json`: 1 entry, 1 under a figure of this paper$/m);
  for (const needle of [S, EXPR])
    assert.deepEqual(Object.entries(out).filter(([, b]) => b.toString("utf8").toLowerCase().includes(needle.toLowerCase())).map(([p]) => p), [], needle);
  const beside = () => Object.fromEntries(["agent", "work", "raw", "check"].flatMap((d) => Object.entries(files(paper, d)).map(([p, b]) => [`${d}/${p}`, b])));
  const box = sandbox();
  box.bundle = () => out;
  box.beside = beside;
  const { result, github } = await runExtract({ sandbox: box });
  assert.equal(result.pr, 1, result.summary);
  for (const needle of [S, EXPR]) assert.deepEqual(holds([...published(github), result.summary], needle), [], needle);

  // A link in overview.md is quoted in its FAIL line: the run fails, and the FAIL bundle is never uploaded.
  writeFileSync(join(paper, "agent/overview.md"), `Mirror at https://${S}.example/x\n`);
  const fail = harness(paper);
  assert.equal(fail.status, 1);
  const failOut = files(join(paper, "out"));
  const failReport = failOut["validation_report.md"]!.toString("utf8");
  assert.match(failReport, /\*\*Verdict: FAIL\*\*/);
  assert.match(failReport, new RegExp(`^  - \`agent/overview\\.md\`: link: \`https://${S}`, "m"));
  const box2 = sandbox();
  box2.bundle = () => failOut;
  box2.beside = beside;
  const r2 = await runExtract({ sandbox: box2 });
  assert.equal(r2.result.pr, null);
  assert.match(r2.result.summary, /\(verdict_fail\)/);
  assert.deepEqual(holds([...published(r2.github), r2.result.summary], S), []);

  // agent/data is published as JSON (out/figures) and named in paper.md, but no Markdown file holds its strings:
  // prose_rules.shown_as_markdown skips its Markdown-only rules for agent/data on that ground.
  rmSync(join(paper, "agent/overview.md"));
  mkdirSync(join(paper, "agent/data"));
  mkdirSync(join(paper, "agent/figures"), { recursive: true });
  writeFileSync(join(paper, "agent/figures/unnumbered1.md"), "A transcription of the chart.\n");
  writeFileSync(join(paper, "agent/data/unnumbered1.json"), JSON.stringify({ title: `${S}data`, series: [{ label: `${S}data`, points: [[0, 1]] }] }));
  const withData = harness(paper);
  assert.ok(withData.status === 0 || withData.status === 1, withData.stdout + withData.stderr);
  const dataOut = files(join(paper, "out"));
  assert.match(dataOut["figures/unnumbered1.json"]!.toString("utf8"), new RegExp(`${S}data`));
  // the slim view's pointer to the transcription names the data file
  assert.ok(Object.entries(dataOut).some(([p, b]) => p.endsWith(".md") && b.toString("utf8").includes("data: `figures/unnumbered1.json`")));
  assert.deepEqual(Object.entries(dataOut).filter(([p, b]) => p.endsWith(".md") && b.toString("utf8").includes(`${S}data`)).map(([p]) => p), []);
  assert.deepEqual(relative(dir, paper), join("out", ID));
});

test("no harness module puts the strings of agent/data or agent/claims.json into Markdown", () => {
  // prose_rules.shown_as_markdown skips the rules on HTML first on a line and on tags other than the bare ones allowed
  // for these two, on this ground. The checkers read them (their report lines are report_guard's); the two
  // assemblers only test, list and copy the files, and print their names; cli names claims.json in a docstring and
  // in the heading it prints over the worklist's claims (the worklist is JSON and terminal text, never Markdown, and
  // test/claims-check.test.ts pins what cli reads). A new reader fails here until the rule is looked at again.
  const MENTION = /agent\/data|A \/ "data"|\("data",|claims\.json/;
  const CHECKERS = new Set(["agent_data.py", "claims_check.py", "meaning.py", "prose_rules.py", "validate.py"]);
  const PATH_ONLY = /\.exists\(\)|\.glob\(|^for sub, dest in \(\("data", O \/ "figures"\), \("code", O \/ "code"\)\):$/;
  const mentions = readdirSync(HARNESS).filter((f) => f.endsWith(".py")).flatMap((f) =>
    readFileSync(join(HARNESS, f), "utf8").split("\n").filter((l) => MENTION.test(l)).map((l) => [f, l.trim()] as const));
  assert.deepEqual([...new Set(mentions.map(([f]) => f).filter((f) => !CHECKERS.has(f)))].sort(), ["assemble.py", "assemble_pdf.py", "cli.py"]);
  assert.deepEqual(mentions.filter(([f]) => f === "cli.py").map(([, l]) => l), [
    `"""Each claim's record from check/claim_verdicts.json, in claims.json's order, or [] when the file is absent or`,
    `print(f"Claims in agent/claims.json ({len(wl['claims'])}):")`,
  ]);
  assert.deepEqual(mentions.filter(([f, l]) => !CHECKERS.has(f) && f !== "cli.py" && !PATH_ONLY.test(l)), []);
});
