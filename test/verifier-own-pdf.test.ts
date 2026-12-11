import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";
import { hasPython, runPython } from "./support/python";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const HARNESS = join(ROOT, "agent/subagents/extractor/sandbox/workspace/paper_extract/harness");
const PY = process.env.PAPER_EXTRACT_PYTHON;
const RUN_PATH = process.env.PAPER_EXTRACT_PATH ?? (PY ? `${dirname(PY)}:/usr/bin:/bin` : "");
const TESSERACT = RUN_PATH.split(":").map((d) => join(d, "tesseract")).find((p) => p.startsWith("/") && existsSync(p));
const src = (f: string) => readFileSync(join(HARNESS, f), "utf8");
const count = (s: string, part: string) => s.split(part).length - 1;
const sha256 = (b: Buffer | string) => createHash("sha256").update(b).digest("hex");

/** The harness modules a script imports, itself included, followed through each module's own imports. */
function closure(start: string): string[] {
  const seen = new Set<string>();
  const todo = [start];
  while (todo.length) {
    const f = todo.pop()!;
    if (seen.has(f)) continue;
    seen.add(f);
    for (const m of src(f).matchAll(/^\s*(?:import\s+([\w, .]+)|from\s+(\w+)\s+import\b)/gm)) {
      for (const name of (m[1] ?? m[2]!).split(",").map((n) => n.trim().split(/[\s.]/)[0]!)) {
        if (existsSync(join(HARNESS, `${name}.py`))) todo.push(`${name}.py`);
      }
    }
  }
  return [...seen].sort();
}

test("the verifier reads raw/paper.pdf once, through paper_pdf.bound, and grades only those bytes", () => {
  const mods = closure("validate.py");
  assert.deepEqual(mods, ["agent_data.py", "claims_check.py", "confusable_letters.py", "meaning.py", "paper_pdf.py",
    "pdftext.py", "prose_rules.py", "report_guard.py", "safe_exec.py", "texmath.py", "validate.py"]);
  const v = src("validate.py");
  // not dumpable before anything but safe_exec is imported (safe_exec.py: a leftover stage can't ptrace it)
  assert.match(v, /^#!\/usr\/bin\/env python3\n"""[\s\S]*?"""\nimport safe_exec\n(?:#.*\n)*safe_exec\.not_dumpable\(\)\n/);
  // one read, held to the hash the run was started with, before the manifest or any other file is read
  assert.equal(count(v, "paper_pdf.bound("), 1);
  assert.ok(v.includes('\n    PDF_BYTES = paper_pdf.bound(P / "raw/paper.pdf", os.environ.get(paper_pdf.ENV))\nexcept paper_pdf.Refused as e:\n'));
  assert.ok(v.indexOf("paper_pdf.bound(") < v.indexOf(".read_text()"));
  assert.match(v, /except paper_pdf\.Refused as e:\n(?: {4}.*\n)*? {4}sys\.exit\(1\)\n/);
  // every PDF opened in the closure: the graded bytes (validate, meaning) or a figure file (meaning._fig_pdf)
  const opens = mods.flatMap((f) => [...src(f).matchAll(/pymupdf\.open\(([^)]*\)?)/g)].map((m) => `${f}: ${m[1]}`));
  assert.deepEqual(opens, [
    "meaning.py: _fig_pdf(P, man, src)", "meaning.py: _fig_pdf(P, man, src)", 'meaning.py: stream=pdf, filetype="pdf")',
    "meaning.py: _fig_pdf(P, man, s)", 'validate.py: stream=PDF_BYTES, filetype="pdf")',
  ]);
  assert.deepEqual(mods.filter((f) => /\bfitz\b|\/ "raw\/paper\.pdf"/.test(src(f)) && f !== "validate.py"), []);
  assert.equal(count(v, '/ "raw/paper.pdf"'), 1);
  // the manifest's text_pdf is read once, to fail the run when it names another file; no other module names a layer
  assert.equal(count(v, "text_pdf"), 1);
  assert.match(v, /\nif not OWN_PDF:\n {4}report \+= \["## Text layer".*\n.*\n {4}failures\.append\("text layer"\)\n/);
  for (const f of mods.filter((m) => m !== "validate.py")) {
    for (const name of ["text_pdf", "work/text.pdf", "work/ocr.pdf"]) assert.ok(!src(f).includes(name), `${f} names ${name}`);
  }
  // meaning.py gets the bytes, and OCR in the validator runs with no cache folder
  assert.ok(v.includes("meaning.run(P, O, man, PDF_BYTES)"));
  const m = src("meaning.py");
  assert.deepEqual([...m.matchAll(/_ocr_words\(([^)]*)\)/g)].map((x) => x[1]), ["img, cache=None", "img", "img"]);
  for (const f of mods) assert.ok(!src(f).includes("cache/ocr"), `${f} names cache/ocr`);
});

test("PAPER_PDF_SHA256 comes from the run's environment or from the bytes cli.py writes, never from the paper folder", () => {
  const c = src("cli.py");
  const p = src("paper_pdf.py");
  // the name is paper_pdf.ENV; no other harness file spells it out
  assert.match(p, /^ENV = "PAPER_PDF_SHA256"$/m);
  for (const f of ["cli.py", "validate.py", "fetch.py", "meaning.py"]) assert.ok(!src(f).includes("PAPER_PDF_SHA256"), f);
  assert.equal(count(src("validate.py"), "paper_pdf.ENV"), 1);
  // a local input: one read; raw/paper.pdf is written from those bytes and their hash is set only when none is given,
  // both before fetch.py runs
  assert.ok(c.includes(
    "                data = paper_pdf.read_input(spec_path)\n" +
    "            except paper_pdf.Refused as e:\n" +
    "                raise SystemExit(f\"cannot read {spec_path} as the paper's PDF: {e}\")\n" +
    '            (P / "raw").mkdir(parents=True, exist_ok=True)\n' +
    '            paper_pdf.place(P / "raw/paper.pdf", data)\n' +
    "            env.setdefault(paper_pdf.ENV, paper_pdf.sha256(data))\n"));
  assert.equal(count(c, "paper_pdf.read_input("), 1);
  assert.ok(c.indexOf("env.setdefault(paper_pdf.ENV") < c.indexOf('str(HARNESS / "fetch.py")'));
  // any other input: raw/paper.pdf as it stands after fetch, only when none is given, before the first later stage
  assert.ok(c.includes("    if paper_pdf.ENV not in env:\n        # an arXiv ID or a URL"));
  assert.ok(c.includes('            env[paper_pdf.ENV] = paper_pdf.sha256(paper_pdf.read(P / "raw/paper.pdf", follow=False))\n'));
  assert.equal(count(c, "env[paper_pdf.ENV]"), 1);
  assert.equal(count(c, "paper_pdf.ENV"), 3);
  assert.ok(c.indexOf("if paper_pdf.ENV not in env:") < c.indexOf("ocr_cmd = ") && c.indexOf("ocr_cmd = ") < c.indexOf("for label, cmd in stages:"));
  // cli.py is not dumpable from its first statement
  assert.match(c, /\ndef main\(argv=None\):\n(?: {4}#.*\n)*? {4}safe_exec\.not_dumpable\(\)\n/);
});

test("not_dumpable marks the process not dumpable on Linux and does nothing elsewhere", { skip: !hasPython }, () => {
  const r = runPython(["-c", [
    "import ctypes, sys",
    "sys.path.insert(0, sys.argv[1])",
    "import safe_exec",
    "ok = safe_exec.not_dumpable()",
    "print(ok, ctypes.CDLL(None).prctl(3, 0, 0, 0, 0) if sys.platform.startswith('linux') else '-')",
  ].join("\n"), HARNESS]);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stdout.trim(), process.platform === "linux" ? "True 0" : "False -");
});

const temps: string[] = [];
after(() => {
  for (const d of temps) rmSync(d, { recursive: true, force: true });
});

/** A scratch folder with the harness's environment, the PDF a case makes, the harness's run and its validator. */
function setup(kind: "paper" | "figure") {
  const dir = mkdtempSync(join(tmpdir(), "paper-desk-own-pdf-"));
  temps.push(dir);
  mkdirSync(join(dir, "in"));
  mkdirSync(join(dir, "home"));
  const env: Record<string, string> = {
    PATH: RUN_PATH,
    HOME: join(dir, "home"),
    TMPDIR: join(dir, "home"),
    LANG: "en_US.UTF-8",
    ...(process.env.TIKTOKEN_CACHE_DIR ? { TIKTOKEN_CACHE_DIR: process.env.TIKTOKEN_CACHE_DIR } : {}),
  };
  const input = join(dir, "in", "2611.00001v1.pdf");
  const paper = join(dir, "out", "2611.00001v1");
  const made = runPython([join(ROOT, "test/support/text_layer_cases.py"), kind, input], { python: PY!, env });
  assert.equal(made.status, 0, made.stdout + made.stderr);
  const read = (log: string, status: number | null) => {
    const file = join(paper, "out/validation_report.md");
    const report = existsSync(file) ? readFileSync(file, "utf8") : "";
    const v = /^\*\*Verdict: (PASS|FAIL)\*\*(?: \(failures: ([^)]*)\))?/m.exec(report);
    return { status, report, log, verdict: v?.[1], failures: v?.[2] ? v[2].split(", ") : [] };
  };
  // paper-extract run, as the extractor runs it; extra holds what the run's environment adds
  const harness = (extra: Record<string, string> = {}) => {
    const r = runPython(
      ["-c", 'import sys; sys.path.insert(0, sys.argv[1]); sys.argv = ["paper-extract", "run", sys.argv[2], "--route", "pdf", "--out", sys.argv[3]]; from harness.cli import main; sys.exit(main())',
        dirname(HARNESS), input, join(dir, "out")],
      { python: PY!, env: { ...env, ...extra }, timeout: 300_000 },
    );
    return read(r.stdout + r.stderr, r.status);
  };
  // validate.py alone, as cli.py runs it, with the expected hash or none
  const validate = (expected?: string) => {
    const r = runPython(
      ["-c", 'import runpy, sys; sys.path.insert(0, sys.argv[1]); sys.argv = sys.argv[2:]; runpy.run_path(sys.argv[0], run_name="__main__")',
        HARNESS, join(HARNESS, "validate.py"), paper],
      { python: PY!, env: expected === undefined ? env : { ...env, PAPER_PDF_SHA256: expected }, timeout: 300_000 },
    );
    return read(r.stdout + r.stderr, r.status);
  };
  const make = (c: string) => {
    const r = runPython([join(ROOT, "test/support/text_layer_cases.py"), paper, c], { python: PY!, env });
    assert.equal(r.status, 0, r.stdout + r.stderr);
    return r.stdout.trim();
  };
  return { input, paper, harness, validate, make };
}

const NOT_GRADED = (why: string) => new RegExp(`^- FAIL: raw/paper\\.pdf was not graded: ${why}$`, "m");

test("the verifier grades only the bytes the run was started with: no hash, a malformed one, other bytes, a symlink or a FIFO fails the run", { skip: !PY && "PAPER_EXTRACT_PYTHON is not set" }, () => {
  const { paper, input, harness, validate, make } = setup("paper");
  const first = harness();
  assert.equal(first.status, 0, first.log);
  const sha = sha256(readFileSync(input));
  // cli.py wrote raw/paper.pdf from the bytes it read and graded them under their own hash
  assert.equal(sha256(readFileSync(join(paper, "raw/paper.pdf"))), sha);
  assert.equal(first.verdict, "PASS", first.report.slice(0, 600));

  make("own");
  const own = validate(sha);
  assert.equal(own.status, 0, own.log);
  assert.equal(own.verdict, "PASS");
  assert.doesNotMatch(own.report, /## Text layer|## Paper PDF/);

  const failsWith = (r: ReturnType<typeof validate>, why: RegExp) => {
    assert.equal(r.status, 1, r.log);
    assert.deepEqual([r.verdict, r.failures], ["FAIL", ["paper PDF"]], r.report);
    assert.match(r.report, why);
    // nothing was graded: the report holds no other section
    assert.doesNotMatch(r.report, /^## (?!Paper PDF)/m);
  };
  failsWith(validate(), NOT_GRADED("no expected SHA-256 was passed \\(PAPER_PDF_SHA256\\)"));
  failsWith(validate(sha.toUpperCase()), NOT_GRADED("the expected SHA-256 \\(PAPER_PDF_SHA256\\) is not 64 lowercase hex digits"));
  failsWith(validate(""), NOT_GRADED("the expected SHA-256 \\(PAPER_PDF_SHA256\\) is not 64 lowercase hex digits"));

  const pdf = join(paper, "raw/paper.pdf");
  const kept = join(paper, "work/kept.pdf");
  // a doctored copy: the paper with one line taken out (the case "dropped" makes it as work/text.pdf)
  make("dropped");
  renameSync(pdf, kept);
  copyFileSync(join(paper, "work/text.pdf"), pdf);
  const other = sha256(readFileSync(pdf));
  failsWith(validate(sha), NOT_GRADED(`its SHA-256 is ${other.slice(0, 16)}…, not the expected ${sha.slice(0, 16)}…`));
  rmSync(pdf);
  // a symlink to the very bytes the hash names
  symlinkSync("../work/kept.pdf", pdf);
  failsWith(validate(sha), NOT_GRADED("it is a symlink"));
  rmSync(pdf);
  // a FIFO no one writes: refused at once, not held open until the time limit
  const fifo = runPython(["-c", "import os, sys; os.mkfifo(sys.argv[1])", pdf]);
  assert.equal(fifo.status, 0, fifo.stderr);
  const started = Date.now();
  failsWith(validate(sha), NOT_GRADED("it is not a regular file"));
  assert.ok(Date.now() - started < 60_000);
  rmSync(pdf);
  renameSync(kept, pdf);

  // the hash a run is started with is the one the verifier holds raw/paper.pdf to: cli.py never replaces it
  const wrong = sha256("another paper");
  const keptHash = harness({ PAPER_PDF_SHA256: wrong });
  assert.equal(keptHash.status, 1, keptHash.log);
  assert.deepEqual([keptHash.verdict, keptHash.failures], ["FAIL", ["paper PDF"]]);
  assert.match(keptHash.report, NOT_GRADED(`its SHA-256 is ${sha.slice(0, 16)}…, not the expected ${wrong.slice(0, 16)}…`));
  const given = harness({ PAPER_PDF_SHA256: sha });
  assert.equal(given.status, 0, given.log);
  assert.equal(given.verdict, "PASS");
});

test("a manifest that names another text layer fails the run, and a line missing from paper.md is unaccounted against the paper's own PDF", { skip: !PY && "PAPER_EXTRACT_PYTHON is not set" }, () => {
  const { input, harness, validate, make } = setup("paper");
  assert.equal(harness().status, 0);
  const sha = sha256(readFileSync(input));

  make("ocr");
  const ocr = validate(sha);
  assert.equal(ocr.status, 1, ocr.log);
  assert.deepEqual([ocr.verdict, ocr.failures], ["FAIL", ["text layer"]]);
  assert.match(ocr.report, /^- FAIL: the manifest names a text layer other than the paper's own PDF; the verifier grades only `raw\/paper\.pdf`$/m);
  // the manifest's OCR note never reaches the report: validate says in its own words that OCR made the text layer
  assert.ok(!ocr.report.includes("ocr spoof note") && !ocr.report.includes("every check"), ocr.report);
  assert.match(ocr.report, /^Route: PDF text layer \(.*\)\. Extraction text layer \(not graded\): an OCR text layer the extraction made\. Equation LaTeX engine: /m);

  // work/text.pdf lacks one line the paper prints, and so do paper.md and its slim view: graded against the paper's
  // own PDF, the line is unaccounted
  const line = make("dropped");
  assert.ok(line.split(/\s+/).length >= 5, line);
  const dropped = validate(sha);
  assert.equal(dropped.status, 1, dropped.log);
  assert.ok(dropped.failures.includes("text layer"), dropped.report.slice(0, 600));
  assert.ok(dropped.failures.includes("unaccounted text"), dropped.report.slice(0, 600));

  make("own");
  assert.equal(validate(sha).verdict, "FAIL", "paper.md still lacks the line");
});

test("a raster figure is cropped from, and its OCR words held to, the paper's own PDF; a planted OCR cache entry is never read", {
  skip: (!PY && "PAPER_EXTRACT_PYTHON is not set") || (!TESSERACT && "no tesseract on PAPER_EXTRACT_PATH"),
}, () => {
  const { paper, input, harness, validate, make } = setup("figure");
  assert.equal(harness().status, 0);
  const sha = sha256(readFileSync(input));
  const man = JSON.parse(readFileSync(join(paper, "work/manifest.json"), "utf8")) as { figures: { id: string; page: string; bbox: number[] }[] };
  assert.deepEqual(man.figures.map((f) => [f.id, f.page, f.bbox.length]), [["fig1", "1", 4]]);
  // the transcription marks its labels as read off the image and leaves out MEADOW, which the paper prints too
  mkdirSync(join(paper, "agent/figures"), { recursive: true });
  writeFileSync(join(paper, "agent/figures/fig1.md"), "Labels read off the image: GRAVEL.\n");
  const OCR_LINE = /^- Figure 1: raster image; labels marked as read off the image; 1 of 2 words OCR reads in the image .*; FAIL: missing at OCR confidence 80\+: \['meadow'\]$/m;

  const own = validate(sha);
  assert.deepEqual([own.verdict, own.failures], ["FAIL", ["figure 1 OCR words"]], own.report);
  assert.match(own.report, OCR_LINE);

  // the manifest names a layer with neither the image nor the word: the crop and the words still come from the
  // paper's own PDF, so the figure still fails beside the text layer
  make("figure_layer");
  const layer = validate(sha);
  assert.deepEqual([layer.verdict, [...layer.failures].sort()], ["FAIL", ["figure 1 OCR words", "text layer"]], layer.report);
  assert.match(layer.report, OCR_LINE);
  make("own");

  // an entry under the key the crop's OCR would have, saying the image holds only gravel: a validator that read
  // <paper>/cache/ocr would pass the figure
  const planted = JSON.parse(make("plant")) as { entries: number; read_back: Record<string, number> };
  assert.deepEqual(planted, { entries: 1, read_back: { gravel: 95 } });
  const later = validate(sha);
  assert.deepEqual([later.verdict, later.failures], ["FAIL", ["figure 1 OCR words"]], later.report);
  assert.match(later.report, OCR_LINE);
});
