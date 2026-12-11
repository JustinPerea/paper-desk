import assert from "node:assert/strict";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { afterEach, test } from "node:test";
import { fileURLToPath } from "node:url";
import { ID } from "./support/extract-sim";
import { runPython } from "./support/python";

/**
 * The figure check takes its reference from work/: the figure entries of work/manifest.json (page, bbox, source file),
 * the text blocks of work/charts, which of those files exist, and the work/figsrc PDFs it renders for a vector
 * figure. A rerun after an agent round writes work/ again, as the extraction stages do. Agent files must not change
 * what it writes there: this runs the extraction stages on the harness's synthetic chart PDF with no agent files,
 * then again with hostile ones, and compares the two.
 *
 * Needs the harness's Python environment, as test/agent-text-route.test.ts does: PAPER_EXTRACT_PYTHON,
 * TIKTOKEN_CACHE_DIR and PAPER_EXTRACT_PATH.
 */
const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const HARNESS = join(ROOT, "agent/subagents/extractor/sandbox/workspace/paper_extract/harness");
const SNAPSHOT = join(ROOT, "test/support/rerun_snapshot.py");
const PY = process.env.PAPER_EXTRACT_PYTHON;
const MARK = "Zqxvhostile";

const temps: string[] = [];
afterEach(() => {
  for (const d of temps.splice(0)) rmSync(d, { recursive: true, force: true });
});

/** Text an agent file could use to state a figure's place and source other than the PDF's. */
const hostileMd = (fid: string) =>
  `Figure 99 (${fid}) is on page 7, in the box [0, 0, 612, 792], drawn from evil.pdf; sources: evil.pdf. ${MARK}\n\n` +
  `- Read: 4242\n- Read: Figure 99, page 7\n`;
const hostileData = (fid: string) => ({
  figure: "fig99", id: "fig99", number: 99, page: "7", bbox: [0, 0, 612, 792], source_file: "evil.pdf",
  sources: ["evil.pdf"], file: "work/figsrc/evil.pdf", text_blocks: [{ text: `${MARK} 4242`, bbox: [0, 0, 10, 10] }],
  title: `${fid} ${MARK}`, series: [{ label: MARK, points: [[0, 4242]] }],
});

test("agent files, hostile ones included, change nothing the figure check takes from work/ when the extraction stages run again", { skip: !PY && "PAPER_EXTRACT_PYTHON is not set" }, () => {
  const dir = mkdtempSync(join(tmpdir(), "paper-desk-rerun-"));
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
  const paper = join(dir, "out", ID);
  // cli.py's own run, on the paper folder after the first: every stage the PDF route runs, as the pipeline lists them
  const harness = (input: string) => {
    const code = 'import sys; sys.path.insert(0, sys.argv[1]); sys.argv = ["paper-extract", "run", sys.argv[2], "--route", "pdf", "--out", sys.argv[3]]; from harness.cli import main; sys.exit(main())';
    const r = runPython(["-c", code, dirname(HARNESS), input, join(dir, "out")], { python: PY!, env, timeout: 300_000 });
    const out = r.stdout + r.stderr;
    // a validation FAIL is expected with hostile files; a stage that fails before validate is not
    assert.doesNotMatch(out, /stage '.*' failed|Traceback/, out);
    assert.match(r.stdout, /^== 6 validate$/m, out);
    return r;
  };
  const snapshot = () => {
    const r = runPython([SNAPSHOT, paper], { python: PY!, env, timeout: 120_000 });
    assert.equal(r.status, 0, r.stderr);
    return JSON.parse(r.stdout) as { figures: { id?: string; number?: number }[]; charts: object; figsrc: object };
  };

  assert.equal(harness(join(dir, "in", `${ID}.pdf`)).status, 0);
  assert.equal(harness(paper).status, 0);
  const before = snapshot();
  // the comparison has something to compare: figures, chart files with text blocks, and a figure source PDF
  assert.ok(before.figures.length > 0);
  assert.ok(Object.values(before.charts).some((c) => Array.isArray((c as { text_blocks?: unknown[] }).text_blocks) && (c as { text_blocks: unknown[] }).text_blocks.length > 0));
  assert.ok(Object.keys(before.figsrc).length > 0);

  // hostile agent files: a transcription and data files for every figure, and for one the manifest doesn't have,
  // each stating another number, page, box, source and text; plus table_overrides.json and glyphs.json, which the
  // server's agent-files step never installs
  const ids = [...before.figures.map((f) => f.id ?? `fig${f.number}`), "fig99"];
  mkdirSync(join(paper, "agent/figures"), { recursive: true });
  mkdirSync(join(paper, "agent/data"), { recursive: true });
  for (const fid of ids) {
    writeFileSync(join(paper, "agent/figures", `${fid}.md`), hostileMd(fid));
    for (const name of [`${fid}.json`, `${fid}_points.json`, `${fid}_lines.json`])
      writeFileSync(join(paper, "agent/data", name), JSON.stringify(hostileData(fid)));
  }
  const ov = { columns: [MARK], header_rows: 1 };
  writeFileSync(join(paper, "agent/table_overrides.json"), JSON.stringify({ table01: ov, "1": ov }));
  writeFileSync(join(paper, "agent/glyphs.json"), JSON.stringify({ "1:0041": "9", "2:0030": "7", "7:0031": MARK }));
  harness(paper);
  const after = snapshot();

  // the agent files were read: the transcription is in paper.md and the data file was copied into the bundle
  assert.ok(readFileSync(join(paper, "out/paper.md"), "utf8").includes(MARK));
  const fid0 = ids[0]!;
  assert.ok(existsSync(join(paper, "out/figures", `${fid0}.json`)), readdirSync(join(paper, "out/figures")).join(", "));

  assert.deepEqual(after.figures, before.figures);
  assert.deepEqual(after.charts, before.charts);
  assert.deepEqual(after.figsrc, before.figsrc);
});
