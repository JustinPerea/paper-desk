import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { afterEach, test } from "node:test";
import { fileURLToPath } from "node:url";
import { hasPython, runPython } from "./support/python";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const HARNESS = join(ROOT, "agent/subagents/extractor/sandbox/workspace/paper_extract/harness");
const temps: string[] = [];
afterEach(() => {
  for (const d of temps.splice(0)) rmSync(d, { recursive: true, force: true });
});

/**
 * meaning._ocr_words keeps what Tesseract reads in a cache folder its caller names (the template's smoke run does; the
 * validator names none), under a SHA-256 of the image, Tesseract's
 * --version text, its language data (eng.traineddata and configs/tsv) and meaning.OCR_SETTINGS, which holds the
 * thread limit Tesseract runs with. Any change to one of them misses; a key part it can't read means no cache; a bad
 * entry is a miss and is written again; a write that fails leaves no file and the words still count. Every part of the
 * key can be worked out from the image, so an entry or a folder that is not this user's own alone (a symlink, a FIFO,
 * one that a group or other users can write) is a miss, and nothing is written through it.
 */
test("an OCR cache entry is read only under the same image, Tesseract, language data and settings", { skip: !hasPython }, () => {
  const dir = mkdtempSync(join(tmpdir(), "paper-desk-ocr-cache-"));
  temps.push(dir);
  const r = runPython([join(ROOT, "test/support/ocr_cache_cases.py"), HARNESS, dir]);
  assert.equal(r.status, 0, r.stderr);
  const out = JSON.parse(r.stdout) as Record<string, unknown>;
  const words = { accuracy: 96.3, validation: 91 };
  const ran = (entries: number, wrote = 1) => ({ words, ran: true, "new entries": wrote, entries, tmp: [] });
  const hit = (entries: number) => ({ words, ran: false, "new entries": 0, entries, tmp: [] });
  assert.deepEqual(out, {
    "first run": ran(1),
    "the command line": "<image> stdout -l eng --oem 1 --psm 11 tsv | OMP_THREAD_LIMIT=1",
    "the same image again": hit(1),
    "the entry": words,
    "another image": ran(2),
    "no cache folder": ran(2, 0),
    "changed eng.traineddata": ran(3),
    "changed configs/tsv": ran(4),
    "a new Tesseract": ran(5),
    "a new Leptonica": ran(6),
    "changed settings": { ...ran(7), words: { accuracy: 96.3, noise: 42, validation: 91 } },
    "a changed thread limit": ran(8),
    "the thread limit Tesseract got": "OMP_THREAD_LIMIT=2",
    "the settings restored": hit(8),
    "an unreadable entry": ran(8, 0),
    "an unreadable entry, rewritten": words,
    "an entry holding a list": ran(8, 0),
    "an entry holding a string confidence": ran(8, 0),
    "an entry holding a true confidence": ran(8, 0),
    "an entry holding NaN": ran(8, 0),
    "no language folder listed": ran(8, 0),
    "no eng.traineddata": ran(8, 0),
    "--version fails": ran(8, 0),
    "all parts known again": hit(8),
    "a write that fails": ran(8, 0),
    "a cache folder that can't be written": ran(8, 0),
    "the same image, writable again": ran(9),
    "a symlinked entry": ran(9, 0),
    "the symlink's target after it": { planted: 99 },
    "the entry after it": { symlink: false, mode: "0o600", words },
    "a group-writable entry": ran(9, 0),
    "the group-writable entry after it": { symlink: false, mode: "0o600", words },
    "a FIFO entry": ran(9, 0),
    "a symlinked cache folder": { words, ran: true, "folder as planted": true },
    "a group-writable cache folder": { words, ran: true, "folder as planted": true },
    "a new cache folder": { words, ran: true, mode: "0o700", entries: 1 },
  });
});

/**
 * The real harness on its own synthetic chart PDF, with a transcription of its one figure, so the vector figure's OCR
 * check runs. Tesseract is the real one behind a script that logs each OCR call. It needs the harness's Python
 * environment: PAPER_EXTRACT_PYTHON names its interpreter, TIKTOKEN_CACHE_DIR the cache, and PAPER_EXTRACT_PATH the
 * PATH it runs with (poppler and tesseract on it; the default is the interpreter's folder, /usr/bin and /bin).
 */
const PY = process.env.PAPER_EXTRACT_PYTHON;
const RUN_PATH = process.env.PAPER_EXTRACT_PATH ?? (PY ? `${dirname(PY)}:/usr/bin:/bin` : "");
const TESSERACT = RUN_PATH.split(":").map((d) => join(d, "tesseract")).find((p) => p.startsWith("/") && existsSync(p));
test("the validator keeps no OCR cache: each validation runs Tesseract on the figure's render and writes the same out/, byte for byte", {
  skip: (!PY && "PAPER_EXTRACT_PYTHON is not set") || (!TESSERACT && "no tesseract on PAPER_EXTRACT_PATH"),
}, () => {
  const dir = mkdtempSync(join(tmpdir(), "paper-desk-ocr-cache-"));
  temps.push(dir);
  for (const d of ["in", "home", "shim"]) mkdirSync(join(dir, d));
  const id = "2611.00001v1";
  writeFileSync(join(dir, "in", `${id}.pdf`), readFileSync(join(HARNESS, "tests/chart_panels/synth.pdf")));
  const log = join(dir, "ocr-calls");
  writeFileSync(join(dir, "shim/tesseract"), `#!/bin/sh\ncase "$1" in --*) ;; *) printf '%s\\n' "$*" >> '${log}' ;; esac\nexec '${TESSERACT}' "$@"\n`, { mode: 0o755 });
  const env: Record<string, string> = {
    PATH: `${join(dir, "shim")}:${RUN_PATH}`,
    HOME: join(dir, "home"),
    TMPDIR: join(dir, "home"),
    LANG: "en_US.UTF-8",
    ...(process.env.TIKTOKEN_CACHE_DIR ? { TIKTOKEN_CACHE_DIR: process.env.TIKTOKEN_CACHE_DIR } : {}),
  };
  const harness = (input: string) => {
    const code = 'import sys; sys.path.insert(0, sys.argv[1]); sys.argv = ["paper-extract", "run", sys.argv[2], "--route", "pdf", "--out", sys.argv[3]]; from harness.cli import main; sys.exit(main())';
    // as the extractor runs it: with the SHA-256 of the PDF it fetched (a paper folder's raw/paper.pdf on a rerun)
    const pdf = statSync(input).isDirectory() ? join(input, "raw/paper.pdf") : input;
    const hash = createHash("sha256").update(readFileSync(pdf)).digest("hex");
    const r = runPython(["-c", code, dirname(HARNESS), input, join(dir, "out")], { python: PY!, env: { ...env, PAPER_PDF_SHA256: hash }, timeout: 300_000 });
    assert.equal(r.status, 0, r.stdout + r.stderr);
  };
  const files = (root: string, sub = ""): Record<string, Buffer> => {
    const out: Record<string, Buffer> = {};
    for (const e of readdirSync(join(root, sub), { withFileTypes: true })) {
      const rel = sub ? `${sub}/${e.name}` : e.name;
      if (e.isDirectory()) Object.assign(out, files(root, rel));
      else out[rel] = readFileSync(join(root, rel));
    }
    return out;
  };
  const calls = () => (existsSync(log) ? readFileSync(log, "utf8").split("\n").filter(Boolean).length : 0);
  const paper = join(dir, "out", id);
  const cache = join(paper, "cache/ocr");

  harness(join(dir, "in", `${id}.pdf`));
  const blocks = JSON.parse(readFileSync(join(paper, "work/charts/unnumbered1.json"), "utf8")).text_blocks as { text: string }[];
  mkdirSync(join(paper, "agent/figures"), { recursive: true });
  // a blank line between labels: the number rule reads digit groups split by one line end as one number too, so the
  // tick labels 100, 200 and 300 on consecutive lines would also read as 100200300, which the PDF doesn't print
  writeFileSync(join(paper, "agent/figures/unnumbered1.md"), `Labels read off the figure:\n\n${blocks.map((b) => b.text).join("\n\n")}\n`);
  rmSync(join(paper, "cache"), { recursive: true, force: true });
  const before = calls();

  harness(paper);
  const first = files(join(paper, "out"));
  assert.equal(calls(), before + 1, "the first validation runs Tesseract on the figure's render");
  assert.ok(!existsSync(cache), "and writes no cache");
  assert.match(first["validation_report.md"]!.toString("utf8"), /^### Figure text/m);

  harness(paper);
  assert.equal(calls(), before + 2, "the second runs it again");
  assert.ok(!existsSync(cache));
  assert.deepEqual(files(join(paper, "out")), first);
  assert.deepEqual(Object.keys(first).filter((p) => p.includes("cache")), []);
  // test/verifier-own-pdf.test.ts plants an entry under the key a cached reading would use: the validator never reads it
});
