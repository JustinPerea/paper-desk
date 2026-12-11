import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import * as core from "../agent/lib/extract-core";
import { runPython } from "./support/python";
import { EXTRACT_ENV, EXTRACT_HOME, INSTALL_COMMANDS, PAPER_EXTRACT_BIN, SMOKE_COMMAND, SMOKE_SENTINEL } from "../agent/subagents/extractor/sandbox/sandbox";

/**
 * The extractor's sandbox: what its template installs, how it is pinned, and how sessions open it. eve's template key
 * hashes sandbox.ts's own text and the workspace files, not imported modules, so the pins live in sandbox.ts as
 * literals and are checked here.
 */
const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const read = (p: string) => readFileSync(join(ROOT, p), "utf8");
const EXTRACTOR = "agent/subagents/extractor";
const WORKSPACE = `${EXTRACTOR}/sandbox/workspace`;
const sandboxSrc = read(`${EXTRACTOR}/sandbox/sandbox.ts`);

const literal = (src: string, name: string) => {
  const m = new RegExp(`^const ${name} = "([^"]+)";$`, "m").exec(src);
  assert.ok(m, `${name} is not a string literal`);
  return m[1]!;
};

test("the extractor pins the same uv build as the renderer, as literals in its own sandbox file", () => {
  const renderer = read("agent/subagents/renderer/sandbox/sandbox.ts");
  for (const name of ["UV_VERSION", "UV_SHA256"]) assert.equal(literal(sandboxSrc, name), literal(renderer, name), name);
  assert.match(literal(sandboxSrc, "UV_SHA256"), /^[0-9a-f]{64}$/);
  const uv = INSTALL_COMMANDS.find((c) => c.includes("astral-sh/uv/releases/download"));
  assert.ok(uv, "uv is downloaded");
  assert.match(uv!, /sha256sum -c -/);
});

/**
 * The OCR cache (meaning._ocr_words, <paper>/cache/ocr) trusts that only the harness writes the paper folder: the
 * extractor's model has no shell and no file tools, and its one tool takes an arXiv id and runs fixed harness
 * commands. A subagent has only what its own folder gives it (tools/, skills/, connections/, subagents/, extensions/)
 * plus eve's default tools unless defaultTools is false. If this test has to change, revisit the cache's trust model.
 * The TeX route also writes into the paper folder, from the paper's source archive, which an attacker can shape: every
 * member goes through sourceFilePath, under sourceDir (raw/src), in agent/lib/extract-source.ts, never into cache/ocr or
 * a folder above it. test/extract-source.test.ts holds both: raw/src is no ancestor of cache/ocr, and a member named
 * cache/ocr/… lands under raw/src while one that climbs out is refused.
 */
test("the extractor's model has one tool, extract_pdf, which takes only an arXiv id, and no default tools", () => {
  assert.deepEqual(readdirSync(join(ROOT, EXTRACTOR)).sort(), ["agent.ts", "instructions.md", "sandbox", "tools"]);
  assert.deepEqual(readdirSync(join(ROOT, EXTRACTOR, "tools")), ["extract_pdf.ts"]);
  const agent = read(`${EXTRACTOR}/agent.ts`);
  assert.match(agent, /defaultTools: false,/);
  const config = agent.slice(agent.indexOf("defineAgent({"));
  assert.deepEqual([...config.matchAll(/^  (\.\.\.)?(\w+)/gm)].map((m) => m[0].trim()),
    ["description", "model", "...modelSettings", "tool", "defaultTools", "limits"]);
  const tool = read(`${EXTRACTOR}/tools/extract_pdf.ts`);
  assert.match(tool, /inputSchema: z\.object\(\{\n    arxiv_id: z\.string\(\)\.regex\(ARXIV_VERSIONED_ID\),\n  \}\),/);
});

test("the extractor is hidden from the root model, has no default tools and opens its own sandbox with no network", () => {
  const agent = read(`${EXTRACTOR}/agent.ts`);
  assert.match(agent, /tool: false,/);
  assert.match(agent, /defaultTools: false,/);
  assert.match(sandboxSrc, /environment\.open\(\{\n\s+networkPolicy: "deny-all",/);
  assert.doesNotMatch(sandboxSrc, /defineParentSandbox/);
  // A policy on environment() would apply to the template before prepare and change the template key; prepare
  // switches the template's firewall itself, after the installs.
  const env = sandboxSrc.slice(sandboxSrc.indexOf("VercelSandbox.environment("), sandboxSrc.indexOf("const DAY_MS"));
  assert.doesNotMatch(env, /networkPolicy:/);
  // Each persistent session sandbox keeps at most one snapshot, expiring a day after its last use.
  assert.match(sandboxSrc, /snapshotExpiration: DAY_MS,/);
  assert.match(sandboxSrc, /keepLastSnapshots: \{ count: 1, expiration: DAY_MS, deleteEvicted: true \}/);
  assert.match(sandboxSrc, /const DAY_MS = 24 \* 60 \* 60 \* 1000;/);
});

test("every Python package is installed from a hashed lock, and the harness offline with no build isolation", () => {
  const installs = INSTALL_COMMANDS.filter((c) => /\bpip install\b/.test(c));
  assert.equal(installs.length, 2);
  assert.match(installs[0]!, /pip install -q --require-hashes -r \/workspace\/extract-requirements\.txt -r \/workspace\/extract-build-requirements\.txt$/);
  assert.match(installs[1]!, /pip install -q --offline --no-deps --no-build-isolation \/tmp\/paper_extract /);
  for (const lock of ["extract-requirements.txt", "extract-build-requirements.txt"]) {
    const text = read(`${WORKSPACE}/${lock}`);
    const pins = [...text.matchAll(/^([A-Za-z0-9_.-]+)==([^ \\\n]+)/gm)];
    assert.ok(pins.length > 0, `${lock} pins nothing`);
    // Each requirement is `name==version \` followed by its --hash lines.
    for (const block of text.split(/\n(?=[A-Za-z0-9_.-]+==)/).filter((b) => /^[A-Za-z0-9_.-]+==/.test(b)))
      assert.match(block, /--hash=sha256:[0-9a-f]{64}/, `${lock}: ${block.split(" ")[0]} has no hash`);
  }
  assert.match(read(`${WORKSPACE}/extract-build-requirements.txt`), /^setuptools==\d/m);
  // The managed Python is uv's own download, checked against the hashes built into the pinned uv.
  assert.ok(INSTALL_COMMANDS.some((c) => c.includes("venv -q --python 3.12.16 --python-preference only-managed")));
});

test("the tiktoken vocabulary is prewarmed into the cache every harness command uses", () => {
  assert.equal(EXTRACT_ENV.TIKTOKEN_CACHE_DIR, `${EXTRACT_HOME}/tiktoken`);
  assert.deepEqual(Object.keys(EXTRACT_ENV), ["TIKTOKEN_CACHE_DIR"]);
  const warm = INSTALL_COMMANDS.find((c) => c.includes("get_encoding"));
  assert.ok(warm?.startsWith(`TIKTOKEN_CACHE_DIR=${EXTRACT_ENV.TIKTOKEN_CACHE_DIR} `), "prewarm writes the same cache");
  assert.match(warm!, /get_encoding\("o200k_base"\)/);
});

test("prepare ends with an offline smoke run of the extractor's own command", () => {
  const prepare = sandboxSrc.slice(sandboxSrc.indexOf("prepare: async"), sandboxSrc.indexOf("const DAY_MS"));
  const order = ["for (const command of INSTALL_COMMANDS)", 'setNetworkPolicy("deny-all")', "must(sandbox, NETWORK_PROBE)", "must(sandbox, SMOKE_COMMAND, { ...EXTRACT_ENV })"].map((s) => prepare.indexOf(s));
  assert.ok(order.every((i) => i >= 0), `prepare is missing a phase: ${order}`);
  assert.deepEqual([...order].sort((a, b) => a - b), order, "installs, then deny-all, then the probe, then the smoke run");
  assert.ok(SMOKE_COMMAND.includes(`${PAPER_EXTRACT_BIN} run "$S/smoke.pdf" --route pdf --out "$S/out"`));
  assert.match(SMOKE_COMMAND, /\["tokenizer"\]; sys\.exit\(0 if t == "o200k_base"/);
  assert.match(SMOKE_COMMAND, /Verdict: \(PASS\|FAIL\)/);
  // The smoke input is the harness's own synthetic PDF, which carries no paper's licence.
  assert.ok(SMOKE_COMMAND.includes("/workspace/paper_extract/harness/tests/chart_panels/synth.pdf"));
  assert.ok(existsSync(join(ROOT, WORKSPACE, "paper_extract/harness/tests/chart_panels/synth.pdf")));
  // It also runs the other subcommands Paper Desk uses and checks the removals and the program allowlist in the image.
  assert.ok(SMOKE_COMMAND.includes(`${PAPER_EXTRACT_BIN} worklist "$S/out/smoke" --json`));
  assert.ok(SMOKE_COMMAND.includes(`${PAPER_EXTRACT_BIN} read "$S/out/smoke" --status --json`));
  assert.match(SMOKE_COMMAND, /\["id"\]; sys\.exit\(0 if i == "smoke"/);
  // OCR with the figure checks' own settings on the image's Tesseract and language data, and a hit from the OCR cache
  assert.ok(SMOKE_COMMAND.includes("words = meaning._ocr_words(img, d / \"cache\")"));
  assert.ok(SMOKE_COMMAND.includes("again = meaning._ocr_words(img, d / \"cache\")"));
  assert.match(SMOKE_COMMAND, /if not words or meaning\.WARNINGS:/);
  assert.ok(SMOKE_COMMAND.includes(`if ${PAPER_EXTRACT_BIN} decompose x >/dev/null 2>&1; then`));
  assert.ok(SMOKE_COMMAND.includes('refused(["sh", "-c", "true"]) and refused(["/tmp/tesseract", "--version"]) and refused(["pdfinfo", "-v"], shell=True)'));
  assert.ok(SMOKE_COMMAND.includes('refused(["pdfinfo", "-v"], executable="/bin/sh") and refused(["pdfinfo", "-v"], preexec_fn=print)'));
});

test("the smoke run reruns the paper with a sentinel in the unpublished agent files and fails on any trace of it", () => {
  const lines = SMOKE_COMMAND.split("\n");
  const at = (needle: string) => lines.findIndex((l) => l.includes(needle));
  // the sentinel files go into the run's own scratch paper folder, under $S
  assert.ok(lines.includes('M=$(mktemp) && L=$(mktemp) && W="$S/out/smoke" && mkdir -p "$W/agent"'));
  for (const name of ["claims.json", "measure_disputes.json", "ocr_misreads.json"])
    assert.ok(lines.some((l) => l.startsWith("printf ") && l.includes(SMOKE_SENTINEL) && l.endsWith(`>"$W/agent/${name}"`)), name);
  // the rerun must pass, and out/ must hold the sentinel nowhere; the failure names files, never a line
  assert.ok(at(`${PAPER_EXTRACT_BIN} run "$W" --route pdf --out "$S/out"`) > at("printf "));
  assert.ok(at("sentinel run: the report is not PASS") > at(`${PAPER_EXTRACT_BIN} run "$W"`));
  // the report shows each sentinel file was read: the claim checked, each excuse file's entry counted under the
  // synthetic paper's one figure, unnumbered1 (an id it lacks would be read by no check)
  assert.ok(at("section 4 did not check the claim") > at("sentinel run: the report is not PASS"));
  for (const name of ["measure_disputes.json", "ocr_misreads.json"]) {
    assert.ok(at(`section 5 did not count agent/${name}`) > at("sentinel run: the report is not PASS"), name);
    assert.ok(lines.some((l) => l.startsWith("printf ") && l.includes('{"unnumbered1":[') && l.endsWith(`>"$W/agent/${name}"`)), name);
  }
  assert.ok(lines.includes(`H=$(cd "$B" && grep -rlF -e ${SMOKE_SENTINEL} -e 7.31337 .) || test $? = 1`));
  // after the scratch folder is gone, no file written since the rerun began holds it either
  assert.ok(at('rm -rf "$S"') < at('-newer "$M"'));
  assert.ok(at('-newer "$M"') < at("sentinel left after the smoke run in:"));
  assert.ok(lines.at(-1)!.startsWith('if test -n "$H"; then echo "sentinel left after the smoke run in:"'));
  // nothing the template ships holds the sentinel, so only a run could leave one
  const shipped = (dir: string): string[] =>
    readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? (e.name === "__pycache__" ? [] : shipped(join(dir, e.name))) : [join(dir, e.name)]));
  assert.deepEqual(shipped(join(ROOT, WORKSPACE)).filter((f) => readFileSync(f).includes(SMOKE_SENTINEL)), []);
});

test("the smoke run sends the extractor code's own commands, so the template build proves them on the image's tools", () => {
  // The literals in sandbox.ts equal extract-core.ts's commands; a change to either must change both, which rebuilds
  // the template and reruns this smoke run.
  assert.ok(SMOKE_COMMAND.includes(`${core.HARNESS_TIME_LIMIT} ${PAPER_EXTRACT_BIN} run "$S/smoke.pdf" --route pdf --out "$S/out"`), "the harness under its time limit");
  assert.ok(SMOKE_COMMAND.includes(`P=$(${core.pageCountCommand('"$S/smoke.pdf"')})`), "the page count");
  assert.ok(SMOKE_COMMAND.includes(`L=$(${core.listingCommand('"$B"')})`), "the bundle listing");
  // timeout's exit status when it stops a command is the one runExtraction reads as the time limit.
  assert.ok(core.TIMED_OUT_EXIT_CODES.includes(124));
  assert.ok(SMOKE_COMMAND.includes('rc=0; timeout -k 1 1 sleep 5 || rc=$?; test "$rc" = 124'));
  // The listing check needs the files uploadBundle requires, and sizes that match the files.
  assert.match(SMOKE_COMMAND, /\{"paper\.md", "index\.json", "validation_report\.md"\} <= names/);
  assert.match(SMOKE_COMMAND, /int\(r\[1\]\) != os\.path\.getsize/);
});

/**
 * The smoke run's OCR step, run here with the harness's Python (PAPER_EXTRACT_PYTHON and PAPER_EXTRACT_PATH, as in
 * test/ocr-cache.test.ts) against an empty TMPDIR. It reads words, and it removes its folder, so the template's
 * snapshot keeps no render and no cache entry. The step runs as the template runs it, after a line that puts the
 * harness on sys.path (the template's Python has it installed).
 */
const PY = process.env.PAPER_EXTRACT_PYTHON;
const RUN_PATH = process.env.PAPER_EXTRACT_PATH ?? (PY ? `${dirname(PY)}:/usr/bin:/bin` : "");
const HAS_TESSERACT = RUN_PATH.split(":").some((d) => d.startsWith("/") && existsSync(join(d, "tesseract")));
test("the smoke run's OCR step reads words and removes its folder", {
  skip: (!PY && "PAPER_EXTRACT_PYTHON is not set") || (!HAS_TESSERACT && "no tesseract on PAPER_EXTRACT_PATH"),
}, () => {
  const steps = [...SMOKE_COMMAND.matchAll(/python -I -c '([^']*)' "\$S\/smoke\.pdf"/g)].map((m) => m[1]!).filter((c) => c.includes("_ocr_words"));
  assert.equal(steps.length, 1);
  const dir = mkdtempSync(join(tmpdir(), "paper-desk-ocr-step-"));
  try {
    mkdirSync(join(dir, "tmp"));
    const code = `import sys; sys.path.insert(0, ${JSON.stringify(join(ROOT, WORKSPACE, "paper_extract"))})\n${steps[0]}`;
    const r = runPython(["-c", code, join(ROOT, WORKSPACE, "paper_extract/harness/tests/chart_panels/synth.pdf")], {
      python: PY!,
      env: { PATH: RUN_PATH, HOME: dir, TMPDIR: join(dir, "tmp"), LANG: "en_US.UTF-8" },
      timeout: 120_000,
    });
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.deepEqual(readdirSync(join(dir, "tmp")), [], "the step left files in TMPDIR");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
