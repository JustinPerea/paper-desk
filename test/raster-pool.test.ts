import assert from "node:assert/strict";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { hasPython, runPython } from "./support/python";

/**
 * Stage 4b (raster_chart.py --paper) measures a paper's images in worker processes, a fresh one per image, started
 * through safe_exec, and copies each image's files into work/charts in the original order. Nine tenths of the stage's
 * time was spent waiting on tesseract, one image after another; on 2611.33791v1's TeX route that took most of the
 * extract step's 600 s limit. These cases run the stage's scheduling with a scripted stand-in worker
 * (test/support/raster-pool.py): the files, printed output and failures are those of the loop it replaces, images
 * start only within the memory budget, workers run tesseract on one thread, and the stage measures the images one after
 * another when it has one CPU, can't start a worker, or loses one.
 */
const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const HARNESS = join(ROOT, "agent/subagents/extractor/sandbox/workspace/paper_extract/harness");

type Row = [string, [string, number, number, number][], string | null];
type Ran = { image: string; start: number; end: number; pid: number; omp: string | null };
type Case = {
  rows: Row[];
  placed: string[];
  files: Record<string, string>;
  by_hand: string[];
  ran: Ran[];
  stdout: string;
  stderr: string;
  folders_left: string[];
  job_roots: string[];
  work_left: string[];
};
type Out = {
  order: Case;
  memory: Case & { estimates: Record<string, number>; budget: number };
  dies: Case;
  killed_alone: Case;
  again_dies_ab: Case;
  again_dies_ba: Case;
  again_ok_ab: Case;
  again_ok_ba: Case;
  decode: Case & { listed_at: Record<string, number> };
  cap: {
    max_image_px: number;
    sandbox_mb: number;
    at_limit: string | null;
    over_limit: string | null;
    decoded: number;
    [run: string]: unknown;
  };
  one_cpu: Case;
  cant_start: Case;
  leftovers: Record<string, { rows: Row[]; work_left: string[]; outside: string[] }>;
  tesseract: { rows: Row[]; stdout: string; started: boolean; again: { tesseract_running: boolean } | null } | null;
  parent_omp: string | null;
  pixels: Record<string, number | null>;
  budget_mb: number;
  cpus: number;
  stopped_term: Stopped;
  stopped_kill: Stopped;
};
type Stopped = { started: string[]; left: string[]; returncode: number | string; work_left: string[] };

// A run that fails or runs out of time is kept as well, so each test after the first fails at once instead of waiting
// out the time limit again (a stage that never finishes would otherwise cost every test in this file its own limit).
let cached: Out | Error | undefined;
function run(): Out {
  if (cached === undefined) {
    const r = runPython([join(ROOT, "test/support/raster-pool.py"), HARNESS], { timeout: 120_000 });
    cached = r.status === 0 ? (JSON.parse(r.stdout) as Out)
      : new Error(`raster-pool.py ${r.error ? `stopped: ${r.error.message}` : `exited ${r.status}`}\n${r.stderr}`);
  }
  if (cached instanceof Error) throw cached;
  return cached;
}

/** The line the stage prints first, for the run log: how many figures, and how it measured them. */
function first(figures: number, workers: number): string {
  const how = workers > 1 ? `in ${workers} worker processes` : "one after another in this process";
  return `raster_chart: ${figures} figures, measured ${how} (${run().cpus} CPUs for this process)\n`;
}

/** The images running when each one started (itself included). */
function together(ran: Ran[]): Ran[][] {
  return ran.map((a) => ran.filter((b) => b.start <= a.start && a.start < b.end));
}

const skip = !hasPython && "no python3 on this machine";

test("figures come back in order, with the loop's files, output and failures, though their images finish out of order", { skip }, () => {
  const o = run().order;
  assert.deepEqual(o.rows, [
    ["f1", [["f1-1", 1, 0, 0], ["f1-2", 1, 0, 0]], null],
    ["f2", [["f2", 1, 0, 0]], null],
    // a measurement that raises keeps the images written before it and stops the figure there
    ["f3", [], "no axes in y"],
    // an image that would not decode stops the figure before anything is written, as decoding came first
    ["f4", [], "cannot decode q"],
    // an image with no panel writes nothing and removes its files from an earlier run
    ["f5", [], null],
  ]);
  assert.deepEqual(o.placed, ["f1-1", "f1-2", "f2", "f3-1", "f5"]);
  assert.deepEqual(o.files, {
    "f1-1_raster.json": '{"figure": "f1", "image": "a"}',
    "f1-1_raster.png": "a",
    "f1-2_raster.json": '{"figure": "f1", "image": "b"}',
    "f1-2_raster.png": "b",
    "f2_raster.json": '{"figure": "f2", "image": "c"}',
    "f2_raster.png": "c",
    "f3-1_raster.json": '{"figure": "f3", "image": "x"}',
    "f3-1_raster.png": "x",
  });
  // a worker's stderr is printed for the images the loop measured: not z (after y failed) nor p (q did not decode)
  assert.equal(o.stderr, "tesseract complained about c\n");
  assert.deepEqual(o.by_hand, []);
  assert.equal(o.stdout, first(5, 3));
  assert.deepEqual(o.folders_left, []);
  // the job folders were made in the paper's work folder, and are gone with the stage's run
  assert.deepEqual(o.job_roots, ["work"]);
  assert.deepEqual(o.work_left, []);
  const most = Math.max(...together(o.ran).map((s) => s.length));
  assert.ok(most >= 2 && most <= 3, `at most 3 workers, and they ran together: ${most}`);
});

test("each image gets a fresh worker that runs tesseract on one thread; the stage's own setting is left alone", { skip }, () => {
  const out = run();
  const ran = [...out.order.ran, ...out.memory.ran, ...out.dies.ran];
  assert.ok(ran.length >= 15);
  assert.deepEqual([...new Set(ran.map((r) => r.omp))], ["1"]);
  assert.equal(new Set(ran.map((r) => r.pid)).size, ran.length);
  assert.equal(out.parent_omp, null);
});

test("an image starts only while the estimates of the images running fit the memory budget", { skip }, () => {
  const m = run().memory;
  assert.deepEqual(m.placed, ["g1-1", "g1-2", "g1-3", "g1-4", "g2-1", "g2-2", "g2-3"]);
  assert.equal(m.ran.length, 7);
  for (const set of together(m.ran)) {
    assert.ok(set.length <= 4, "at most 4 workers");
    if (set.length > 1) {
      const sum = set.reduce((t, r) => t + (m.estimates[r.image] ?? Infinity), 0);
      assert.ok(sum <= m.budget, `${set.map((r) => r.image).join(", ")} ran together: ${sum} MB > ${m.budget} MB`);
    }
  }
  // the budget still lets images share the CPUs
  assert.ok(together(m.ran).some((set) => set.length > 1), "no two images ran together");
  // an image over the budget by itself still runs, alone
  const huge = m.ran.find((r) => r.image === "huge");
  assert.ok(huge && (m.estimates.huge ?? 0) > m.budget);
  assert.deepEqual(m.ran.filter((r) => r !== huge && r.start < huge.end && huge.start < r.end), []);
});

test("an image over the size limit fails its figure, its size read from its header or its page, without decoding it", { skip }, () => {
  const c = run().cap;
  const files = [
    ["b1", [], "image too large to measure: 30000\u00d730000"],
    ["b2", [], "image too large to measure: 20000\u00d720000"],
  ];
  const embedded = [["e1", [], "image too large to measure: 40000\u00d730000"]];
  assert.deepEqual(c.files_workers, files);
  assert.deepEqual(c.files_one_by_one, files);
  assert.deepEqual(c.embedded_workers, embedded);
  assert.deepEqual(c.embedded_one_by_one, embedded);
  assert.equal(c.decoded, 0);
  // nothing printed beyond the stage's first line
  assert.equal(c.files_workers_printed, first(2, 2));
  assert.equal(c.files_one_by_one_printed, first(2, 1));
  assert.equal(c.embedded_workers_printed, first(1, 2));
  assert.equal(c.embedded_one_by_one_printed, first(1, 1));
  assert.equal(c.at_limit, null);
  assert.equal(c.over_limit, `image too large to measure: ${c.max_image_px + 1}\u00d71`);
});

test("the size limit is worked out from the extract sandbox's memory, 2 GB for each vCPU sandbox.ts asks for", { skip }, () => {
  const ts = readFileSync(join(ROOT, "agent/subagents/extractor/sandbox/sandbox.ts"), "utf8");
  const vcpus = Number(/resources:\s*\{\s*vcpus:\s*(\d+)/.exec(ts)?.[1]);
  assert.ok(vcpus > 0);
  assert.equal(run().cap.sandbox_mb, vcpus * 2048);
});

test("when a worker dies, the figures not yet written are measured one after another in the stage's process", { skip }, () => {
  const d = run().dies;
  assert.deepEqual(d.rows, [
    ["h1", [["h1", 1, 0, 0]], null],
    ["h2", [["h2 in this process", 1, 0, 0]], null],
    ["h3", [["h3 in this process", 1, 0, 0]], null],
  ]);
  assert.deepEqual(d.placed, ["h1"]);
  assert.deepEqual(d.folders_left, []);
  assert.deepEqual(d.by_hand, ["h2", "h3"]);
  assert.equal(
    d.stdout,
    first(3, 2) + "WARNING raster_chart: a worker process ended without a result (exit 3); measuring the other figures one after another\n",
  );
});

test("the stage lists a figure, which on the PDF route decodes its image here, only once that decode fits the budget", { skip }, () => {
  const d = run().decode;
  assert.deepEqual(d.placed, ["r1", "r2"]);
  const r1 = d.ran.find((r) => r.image === "r1a");
  const at = d.listed_at.r2;
  assert.ok(r1 && at !== undefined);
  assert.ok(at >= r1.end, `r2 was listed ${(r1.end - at).toFixed(2)} s before r1's worker ended`);
});

test("a worker stopped by a signal fails its figure when it ran alone; beside other workers, its image is measured again alone", { skip }, () => {
  const out = run();
  const a = out.killed_alone;
  assert.deepEqual(a.rows, [
    ["n1", [["n1", 1, 0, 0]], null],
    // measuring it again in the stage's process would stop the stage, as it stopped the worker
    ["n2", [], "a worker process ended without a result (stopped by signal 9)"],
    ["n3", [["n3", 1, 0, 0]], null],
  ]);
  assert.deepEqual(a.by_hand, []);
  assert.deepEqual(a.placed, ["n1", "n3"]);
  // Beside other workers it may have been short of memory because of them, so its image runs again with none beside
  // it. Each paper ran with its figures in both orders, so different images ran beside the one stopped: the files and
  // failures are the same either way, and a figure fails only when its image is stopped running alone.
  const killed = "a worker process ended without a result (stopped by signal 9)";
  const again = (name: string) => `WARNING raster_chart: ${killed} beside other workers; measuring ${name} again on its own\n`;
  const byFigure = (c: Case) => Object.fromEntries(c.rows.map(([id, rows, msg]) => [id, [rows, msg]]));
  for (const [ab, ba, figures] of [[out.again_dies_ab, out.again_dies_ba, 2], [out.again_ok_ab, out.again_ok_ba, 3]] as const) {
    assert.deepEqual(ab.files, ba.files);
    assert.deepEqual(byFigure(ab), byFigure(ba));
    for (const c of [ab, ba]) {
      assert.deepEqual(c.by_hand, []);
      assert.deepEqual(c.folders_left, []);
      assert.deepEqual(c.job_roots, ["work"]);
      assert.equal(c.stdout.slice(0, first(figures, 2).length), first(figures, 2));
    }
  }
  // o1a is stopped beside o1b (one order) or o2a (the other), then alone: o1 fails, and o2 is measured by a worker
  assert.deepEqual(byFigure(out.again_dies_ab), { o1: [[], killed], o2: [[["o2", 1, 0, 0]], null] });
  assert.deepEqual(out.again_dies_ab.files, { "o2_raster.json": '{"figure": "o2", "image": "o2a"}', "o2_raster.png": "o2a" });
  assert.equal(out.again_dies_ab.stdout, first(2, 2) + again("o1-1"));
  assert.equal(out.again_dies_ba.stdout, first(2, 2) + again("o1-1"));
  // q1a is stopped only while another worker runs: alone it is measured, and nothing ran beside that run
  assert.deepEqual(byFigure(out.again_ok_ab), {
    q1: [[["q1", 1, 0, 0]], null],
    q2: [[["q2", 1, 0, 0]], null],
    q3: [[["q3", 1, 0, 0]], null],
  });
  for (const c of [out.again_ok_ab, out.again_ok_ba]) {
    assert.equal(c.stdout, first(3, 2) + again("q1"));
    // the runs that overlap q1a's measured run: only itself (a stopped run writes no log line)
    assert.deepEqual(together(c.ran).filter((s) => s.some((r) => r.image === "q1a")).map((s) => s.map((r) => r.image)), [["q1a"]]);
  }
});

test("with one CPU, or where no worker process can start, the images are measured one after another", { skip }, () => {
  const out = run();
  assert.deepEqual(out.one_cpu.by_hand, ["k1", "k2"]);
  assert.deepEqual(out.one_cpu.ran, []);
  assert.equal(out.one_cpu.stdout, first(2, 1));
  assert.deepEqual(out.cant_start.by_hand, ["m1", "m2"]);
  assert.deepEqual(out.cant_start.ran, []);
  assert.equal(
    out.cant_start.stdout,
    first(2, 2) + "WARNING raster_chart: could not start a worker process (no processes); measuring the other figures one after another\n",
  );
});

test("an image's size is read from its PNG or JPEG header without decoding it", { skip }, () => {
  const out = run();
  assert.deepEqual(out.pixels, {
    png: 300 * 200,
    jpeg: 640 * 480,
    jpeg_dht_first: 64 * 48,
    truncated_jpeg: null,
    // a size of 0 is not known (the JPEG gives its height after the image data), so the image runs alone
    jpeg_height_later: null,
    png_no_width: null,
    text: null,
    missing: null,
  });
  assert.ok(out.budget_mb > 0);
  assert.ok(out.cpus >= 1);
});

test("stopped as the harness stops a stage, by a signal to its process group, the stage leaves no worker or tesseract running", { skip }, () => {
  const out = run();
  for (const [name, r, code] of [["SIGTERM", out.stopped_term, -15], ["SIGKILL", out.stopped_kill, -9]] as const) {
    // three images, each a worker with a tesseract child, all running when the signal came
    assert.equal(r.started.length, 6, name);
    assert.deepEqual(r.left, [], name);
    assert.equal(r.returncode, code, name);
    // the stage had no chance to remove its job folder: it is left in the paper's work folder, not the system's
    // temporary folder, and goes with the paper
    assert.deepEqual(r.work_left, ["raster-chart-"], name);
  }
});

test("before it measures, the stage removes the job folders a stopped stage left in work/, following no link", { skip }, () => {
  for (const [how, c] of Object.entries(run().leftovers)) {
    // the folder, the file and the link named like a job folder are gone; another folder stays
    assert.deepEqual(c.work_left, ["other"], how);
    // the folder outside the paper that a link pointed to, from work/ and from inside a job folder, is untouched
    assert.deepEqual(c.outside, ["keep.txt"], how);
    assert.deepEqual(c.rows.map(([id, , msg]) => [id, msg]), [["l1", null]], how);
  }
});

test("a worker stopped by SIGKILL takes the tesseract it started with it, before its image is measured again alone", {
  skip: skip || (process.platform !== "linux" && "the parent-death signal is Linux's"),
}, () => {
  const t = run().tesseract!;
  assert.equal(t.started, true);
  // stopped beside t2's worker, t1's image ran again on its own and was measured
  assert.deepEqual(t.rows, [["t1", [["t1", 1, 0, 0]], null], ["t2", [["t2", 1, 0, 0]], null]]);
  assert.equal(t.stdout, first(2, 2) + "WARNING raster_chart: a worker process ended without a result (stopped by signal 9) " +
    "beside other workers; measuring t1 again on its own\n");
  // when that run started, the first run's tesseract (a 60 s sleep) had already gone
  assert.deepEqual(t.again, { tesseract_running: false });
});

/**
 * The real harness on its own synthetic chart PDF, as in test/agent-text-route.test.ts (the same environment
 * variables): validate fails a paper whose work folder still holds a stage 4b job folder, and the next run's stage 4b
 * removes it.
 */
const PY = process.env.PAPER_EXTRACT_PYTHON;
test("validate fails a paper that still holds a stage 4b job folder, and the next run removes the folder", {
  skip: !PY && "PAPER_EXTRACT_PYTHON is not set",
}, () => {
  const dir = mkdtempSync(join(tmpdir(), "paper-desk-jobs-"));
  try {
    for (const d of ["in", "home", "outside"]) mkdirSync(join(dir, d));
    copyFileSync(join(HARNESS, "tests/chart_panels/synth.pdf"), join(dir, "in", "2611.00001v1.pdf"));
    const env: Record<string, string> = {
      PATH: process.env.PAPER_EXTRACT_PATH ?? `${dirname(PY!)}:/usr/bin:/bin`,
      HOME: join(dir, "home"),
      TMPDIR: join(dir, "home"),
      LANG: "en_US.UTF-8",
      ...(process.env.TIKTOKEN_CACHE_DIR ? { TIKTOKEN_CACHE_DIR: process.env.TIKTOKEN_CACHE_DIR } : {}),
    };
    const paper = join(dir, "out", "2611.00001v1");
    const harness = (input: string) => {
      const code = 'import sys; sys.path.insert(0, sys.argv[1]); sys.argv = ["paper-extract", "run", sys.argv[2], "--route", "pdf", "--out", sys.argv[3]]; from harness.cli import main; sys.exit(main())';
      return runPython(["-c", code, dirname(HARNESS), input, join(dir, "out")], { python: PY!, env, timeout: 300_000 });
    };
    // validate.py alone, as cli.py's stage 6 runs it: told the route it was run on, which it takes only from its environment
    const validate = () => {
      const code = 'import runpy, sys; sys.path.insert(0, sys.argv[1]); sys.argv = sys.argv[2:]; runpy.run_path(sys.argv[0], run_name="__main__")';
      const routeEnv = { ...env, PAPER_ROUTE: "pdf", PAPER_ROUTE_REASON: "route_forced_pdf" };
      runPython(["-c", code, HARNESS, join(HARNESS, "validate.py"), paper], { python: PY!, env: routeEnv, timeout: 300_000 });
      return readFileSync(join(paper, "out/validation_report.md"), "utf8");
    };
    const LINE = /^- stage 4b job folders left in work\/: FAIL$/m;
    const built = harness(join(dir, "in", "2611.00001v1.pdf"));
    assert.equal(built.status, 0, built.stdout + built.stderr);
    assert.equal(validate().split("\n")[2], "**Verdict: PASS**");
    const job = join(paper, "work/raster-chart-ab12");
    const plant: Record<string, () => void> = {
      folder: () => { mkdirSync(job); writeFileSync(join(job, "job.json"), "{}"); },
      file: () => writeFileSync(job, "{}"),
      link: () => symlinkSync(join(dir, "outside"), job),
    };
    for (const [kind, make] of Object.entries(plant)) {
      make();
      const report = validate();
      assert.match(report, LINE, kind);
      // the head: the verdict on line 3, the failure names on line 8
      const head = report.split("\n");
      assert.equal(head[2], "**Verdict: FAIL**", kind);
      assert.ok(head[7]!.startsWith("Failures: ") && head[7]!.slice("Failures: ".length).split(", ").includes("job folders left"), head[7]);
      rmSync(job, { recursive: true });
    }
    plant.folder!();
    const again = harness(paper);
    assert.equal(again.status, 0, again.stdout + again.stderr);
    assert.equal(existsSync(job), false);
    const report = readFileSync(join(paper, "out/validation_report.md"), "utf8");
    assert.equal(report.split("\n")[2], "**Verdict: PASS**");
    assert.doesNotMatch(report, LINE);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
