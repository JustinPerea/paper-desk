import assert from "node:assert/strict";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { BLOCKS } from "../agent/lib/blocks";
import { hasPython, runPython } from "./support/python";

/**
 * The figure step writes text a model wrote into agent/figures/<id>.md, each run of it on a line of its own: one of
 * blocks.json's model_text prefixes, the open string, the text and the close string. Those two strings are HTML
 * comments, which the hidden-markup rule fails anywhere else. They stand only in a figure transcription, only in that
 * exact line form; and in paper.md only inside the transcription's own copy, which validate.py finds itself: once,
 * whole, at its figure. index.json's range for the figure may only agree with it.
 */
const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const HARNESS = join(ROOT, "agent/subagents/extractor/sandbox/workspace/paper_extract/harness");
const { open: OPEN, close: CLOSE } = BLOCKS.model_text;

let cached: any;
function run() {
  if (cached) return cached;
  const dir = mkdtempSync(join(tmpdir(), "paper-desk-model-text-"));
  try {
    const r = runPython([join(ROOT, "test/support/model_text_cases.py"), HARNESS, dir]);
    assert.equal(r.status, 0, r.stderr);
    cached = JSON.parse(r.stdout);
    return cached;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test("a figure transcription may hold model text markers only as a whole line: a declared prefix, open, text, close", { skip: !hasPython }, () => {
  const f = run()["figure file"] as Record<string, string[]>;
  for (const ok of ["type", "read", "reading", "all three, with other lines", "empty text", "a bare tag inside"])
    assert.deepEqual(f[ok], [], ok);
  for (const bad of ["text before the prefix", "a space before the prefix", "text after close", "a space after close",
    "another prefix", "open inside", "close inside", "comment open inside", "comment close inside",
    "two blocks on a line", "carriage return", "markers spelled otherwise", "open only", "close only"])
    assert.deepEqual(f[bad], ["comment"], bad);
  assert.deepEqual(f["no prefix"], ["HTML first on a line", "comment"]);
  // the text between the markers is read by every other rule
  assert.deepEqual(f["a tag with attributes inside"], ["other tag", "tag with attributes"]);
});

test("the markers stand in no file but a figure transcription", { skip: !hasPython }, () => {
  const p = run()["other paths"] as Record<string, string[]>;
  assert.deepEqual(Object.keys(p).length, 7);
  for (const [path, kinds] of Object.entries(p)) assert.deepEqual(kinds, ["comment"], path);
});

test("declared_pair_spans gives the two marker strings and nothing between them", { skip: !hasPython }, () => {
  const r = run();
  assert.deepEqual(r.lengths, [OPEN.length, CLOSE.length]);
  const a = "Type: ".length;
  const b = a + OPEN.length + "abc".length;
  assert.deepEqual(r.spans, [[a, a + OPEN.length], [b, b + CLOSE.length]]);
});

test("in paper.md the markers stand only inside a transcription's own copy: once, whole, at its figure, where index.json agrees", { skip: !hasPython }, () => {
  const b = run().blocks as Record<string, { problems: [string, string][]; spans: number; comments: number }>;
  const at = (problems: [string, string][], spans: number, left: number) => ({ problems, spans, "comments left": left });
  assert.deepEqual(b, {
    // fig1 has two model text lines and unnumbered1 two: eight marker strings stand
    "in place": at([], 8, 0),
    "in place, index.json agrees": at([], 8, 0),
    "no index.json": at([], 8, 0),
    // a range index.json gives only narrows: one that differs from the copy validate.py found fails, and the copy's
    // markers then count as comments
    "index.json widens the range": at([["fig1", "index.json gives it another range"]], 4, 4),
    "index.json moves the start": at([["fig1", "index.json gives it another range"]], 4, 4),
    "not copied": at([["fig1", "not in paper.md whole"]], 4, 0),
    "copied in part": at([["fig1", "not in paper.md whole"]], 4, 2),
    "copied twice": at([["fig1", "in paper.md more than once"]], 4, 8),
    "at another figure": at([["fig1", "not at its figure"]], 4, 4),
    "before its heading": at([["fig1", "not at its figure"]], 4, 4),
    "after a section heading": at([["fig1", "not at its figure"]], 4, 4),
    "at another unnumbered figure": at([["unnumbered1", "not at its figure"]], 4, 4),
    // a marker line outside every copy is a comment, whatever its form
    "a marker line elsewhere in paper.md": at([], 8, 2),
    // the report never quotes a file name the agent chose
    "a file that names no figure": at([["a file under agent/figures that names no figure", "not in paper.md whole"]], 8, 0),
    "a file without model text, not copied": at([], 8, 0),
    // inside a copy, only lines in the exact form stand
    "a line in the copy not in marker form": at([], 8, 2),
  });
});

/**
 * The real harness on its synthetic chart PDF (one unnumbered figure), as test/agent-text-route.test.ts runs it: a
 * transcription with model text passes end to end, and paper.md still fails a marker line outside its copy (from
 * overview.md, which section 6 fails too), a second copy, and an index.json that widens the figure's range.
 */
const PY = process.env.PAPER_EXTRACT_PYTHON;
test("a transcription with model text passes the real harness; paper.md fails a marker line elsewhere, a second copy and a wider index.json range", { skip: !PY && "PAPER_EXTRACT_PYTHON is not set" }, () => {
  const dir = mkdtempSync(join(tmpdir(), "paper-desk-model-text-route-"));
  try {
    const ID = "2611.00001";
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
    // validate.py alone, as the run's last stage starts it (cli.py): its folder first on the path
    const validate = () => runPython(["-c", 'import runpy, sys; sys.path.insert(0, sys.argv[1]); sys.argv = sys.argv[2:]; runpy.run_path(sys.argv[0], run_name="__main__")',
      HARNESS, join(HARNESS, "validate.py"), paper], { python: PY!, env, timeout: 300_000 });
    const paper = join(dir, "out", ID);
    const report = () => readFileSync(join(paper, "out/validation_report.md"), "utf8");
    const first = harness(join(dir, "in", `${ID}.pdf`));
    assert.equal(first.status, 0, first.stdout + first.stderr);

    // every line the figure prints, as the assembler lists them under it, then model text in each declared form
    const md = readFileSync(join(paper, "out/paper.md"), "utf8").split("\n");
    const k = md.findIndex((l) => l.startsWith("**Figure (unnumbered).**"));
    const printed: string[] = [];
    for (let i = k + 1; i < md.length && !md[i]!.startsWith("**"); i++) if (md[i]!.startsWith("- ")) printed.push(md[i]!);
    assert.ok(printed.length > 10);
    const [TYPE, READ, READING] = BLOCKS.model_text.prefixes;
    const line = (pre: string, t: string) => `${pre}${OPEN}${t}${CLOSE}`;
    mkdirSync(join(paper, "agent/figures"), { recursive: true });
    writeFileSync(join(paper, "agent/figures/unnumbered1.md"), [line(TYPE!, "Three panels of bars and markers"), "",
      "**Text printed in the figure**, line by line as the PDF's text layer holds it:", "", ...printed, "",
      line(READ!, "score"), "", line(READING!, "The bars differ by panel."), ""].join("\n"));
    const pass = harness(paper);
    assert.equal(pass.status, 0, pass.stdout + pass.stderr);
    assert.match(report(), /\*\*Verdict: PASS\*\*/);
    assert.match(report(), /^- figure transcriptions with model text, each copied once into paper\.md at its own figure: OK$/m);
    assert.match(report(), /^- leftover html comments: 0 \[\]$/m);
    const good = readFileSync(join(paper, "out/paper.md"), "utf8");
    const index = readFileSync(join(paper, "out/index.json"), "utf8");
    assert.equal(good.split(OPEN).length - 1, 3);

    // a marker line in overview.md: section 6 fails it, and its copy in paper.md is a comment like any other
    writeFileSync(join(paper, "agent/overview.md"), `**Paper in one paragraph.** Bars.\n\n${line(TYPE!, "Bars")}\n`);
    const elsewhere = harness(paper);
    assert.notEqual(elsewhere.status, 0);
    assert.match(report(), /^- leftover html comments: 2 /m);
    assert.match(report(), /^- figure transcriptions with model text, each copied once into paper\.md at its own figure: OK$/m);
    assert.match(report(), /- FAIL; HTML a viewer hides in agent files .*`agent\/overview\.md` \(comment\)/);
    rmSync(join(paper, "agent/overview.md"));

    // paper.md and index.json as validate.py reads them, changed after the run: a second copy of the transcription,
    // then index.json giving the figure a range that runs to the end of paper.md
    const body = readFileSync(join(paper, "agent/figures/unnumbered1.md"), "utf8").trim();
    writeFileSync(join(paper, "out/paper.md"), good + "\n" + body + "\n");
    assert.notEqual(validate().status, 0);
    assert.match(report(), /^- figure transcriptions with model text, each copied once into paper\.md at its own figure: FAIL \(unnumbered1: in paper\.md more than once\)$/m);
    // neither copy's markers stand: three lines in each, two markers a line
    assert.match(report(), /^- leftover html comments: 12 /m);

    writeFileSync(join(paper, "out/paper.md"), good);
    const idx = JSON.parse(index);
    // an object of the shape views.Views.write gives, from the figure's heading as it should, to the end of paper.md
    const head = good.indexOf("**Figure (unnumbered).**");
    idx.objects.push({ kind: "figure", number: null, section: null, part: "parts/unnumbered1.md", sidecars: [],
      line_start: good.slice(0, head).split("\n").length, line_end: good.split("\n").length, tokens: 1,
      byte_start: Buffer.byteLength(good.slice(0, head)), byte_end: Buffer.byteLength(good) });
    writeFileSync(join(paper, "out/index.json"), JSON.stringify(idx));
    assert.notEqual(validate().status, 0);
    assert.match(report(), /^- figure transcriptions with model text, each copied once into paper\.md at its own figure: FAIL \(unnumbered1: index\.json gives it another range\)$/m);
    assert.match(report(), /^- leftover html comments: 6 /m);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
