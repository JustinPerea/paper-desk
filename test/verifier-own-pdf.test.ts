import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";
import { runPython } from "./support/python";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const HARNESS = join(ROOT, "agent/subagents/extractor/sandbox/workspace/paper_extract/harness");
const PY = process.env.PAPER_EXTRACT_PYTHON;
const src = (f: string) => readFileSync(join(HARNESS, f), "utf8");

test("the verifier reads the paper's own PDF: validate and meaning open raw/paper.pdf, whatever text layer the manifest names", () => {
  const v = src("validate.py");
  assert.match(v, /^PDF = P \/ "raw\/paper\.pdf"$/m);
  assert.match(v, /^OWN_PDF = man\.get\("text_pdf", "raw\/paper\.pdf"\) == "raw\/paper\.pdf"$/m);
  // the manifest's text_pdf is read once, to fail the run when it names another file
  assert.equal(v.split("text_pdf").length - 1, 1);
  assert.match(v, /\nif not OWN_PDF:\n {4}report \+= \["## Text layer".*\n.*\n {4}failures\.append\("text layer"\)\n/);
  assert.equal(v.split("pymupdf.open(").length - 1, 1);
  assert.match(v, /_doc = pymupdf\.open\(PDF\)/);
  // meaning.py, and the other modules validate imports, open no text layer the extraction made
  for (const f of ["meaning.py", "prose_rules.py", "claims_check.py", "agent_data.py", "report_guard.py"]) {
    const s = src(f);
    for (const name of ["text_pdf", "work/text.pdf", "work/ocr.pdf"]) assert.ok(!s.includes(name), `${f} names ${name}`);
  }
  const m = src("meaning.py");
  assert.equal(m.split('pdf = P / "raw/paper.pdf"').length - 1, 2);
});

const temps: string[] = [];
after(() => {
  for (const d of temps) rmSync(d, { recursive: true, force: true });
});

test("a manifest that names another text layer fails the run, and a line missing from paper.md is unaccounted against the paper's own PDF", { skip: !PY && "PAPER_EXTRACT_PYTHON is not set" }, () => {
  const dir = mkdtempSync(join(tmpdir(), "paper-desk-own-pdf-"));
  temps.push(dir);
  mkdirSync(join(dir, "in"));
  mkdirSync(join(dir, "home"));
  const env: Record<string, string> = {
    PATH: process.env.PAPER_EXTRACT_PATH ?? `${dirname(PY!)}:/usr/bin:/bin`,
    HOME: join(dir, "home"),
    TMPDIR: join(dir, "home"),
    LANG: "en_US.UTF-8",
    ...(process.env.TIKTOKEN_CACHE_DIR ? { TIKTOKEN_CACHE_DIR: process.env.TIKTOKEN_CACHE_DIR } : {}),
  };
  const paper = join(dir, "out", "2611.00001v1");
  const made = runPython([join(ROOT, "test/support/text_layer_cases.py"), "paper", join(dir, "in", "2611.00001v1.pdf")], { python: PY!, env });
  assert.equal(made.status, 0, made.stdout + made.stderr);
  const extract = runPython(
    ["-c", 'import sys; sys.path.insert(0, sys.argv[1]); sys.argv = ["paper-extract", "run", sys.argv[2], "--route", "pdf", "--out", sys.argv[3]]; from harness.cli import main; sys.exit(main())',
      dirname(HARNESS), join(dir, "in", "2611.00001v1.pdf"), join(dir, "out")],
    { python: PY!, env, timeout: 300_000 },
  );
  assert.equal(extract.status, 0, extract.stdout + extract.stderr);
  const make = (c: string) => {
    const r = runPython([join(ROOT, "test/support/text_layer_cases.py"), paper, c], { python: PY!, env });
    assert.equal(r.status, 0, r.stdout + r.stderr);
    return r.stdout.trim();
  };
  const validate = () => {
    const r = runPython(
      ["-c", 'import runpy, sys; sys.path.insert(0, sys.argv[1]); sys.argv = sys.argv[2:]; runpy.run_path(sys.argv[0], run_name="__main__")',
        HARNESS, join(HARNESS, "validate.py"), paper],
      { python: PY!, env, timeout: 300_000 },
    );
    return { status: r.status, report: readFileSync(join(paper, "out/validation_report.md"), "utf8"), log: r.stdout + r.stderr };
  };
  const verdict = (report: string) => /^\*\*Verdict: (PASS|FAIL)\*\*(?: \(failures: ([^)]*)\))?/m.exec(report);

  make("own");
  const own = validate();
  assert.equal(own.status, 0, own.log);
  assert.equal(verdict(own.report)?.[1], "PASS");
  assert.doesNotMatch(own.report, /## Text layer/);

  make("ocr");
  const ocr = validate();
  assert.equal(ocr.status, 1, ocr.log);
  assert.deepEqual(verdict(ocr.report)?.slice(1), ["FAIL", "text layer"]);
  assert.match(ocr.report, /^- FAIL: the manifest names a text layer other than the paper's own PDF; the verifier grades only `raw\/paper\.pdf`$/m);

  // work/text.pdf lacks one line the paper prints, and so do paper.md and its slim view: graded against the paper's
  // own PDF, the line is unaccounted
  const line = make("dropped");
  assert.ok(line.split(/\s+/).length >= 5, line);
  const dropped = validate();
  assert.equal(dropped.status, 1, dropped.log);
  const failures = (verdict(dropped.report)?.[2] ?? "").split(", ");
  assert.ok(failures.includes("text layer"), dropped.report.slice(0, 600));
  assert.ok(failures.includes("unaccounted text"), dropped.report.slice(0, 600));

  make("own");
  assert.equal(verdict(validate().report)?.[1], "FAIL", "paper.md still lacks the line");
});
