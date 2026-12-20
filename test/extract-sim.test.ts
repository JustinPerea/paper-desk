import assert from "node:assert/strict";
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { COMMAND_SECONDS, INBOX_PDF, INBOX_SEAL, MAX_REPORT_BYTES, NETWORK_PROBE, NETWORK_PROBE_TEXT, NODE, readCommand, RUN_SECONDS, stageCommand, SWEEP_COMMAND, unprivileged, unprivilegedText } from "../agent/lib/extract-core";
import * as steps from "../agent/lib/extract-steps";
import { gatePaper, openPaperPr } from "../agent/lib/extract-steps";
import extractPdf from "../agent/subagents/extractor/tools/extract_pdf";
import publishNight from "../agent/tools/publish_night";
import { FakeGitHub } from "./support/fake-github";
import { ABS_HTML, FAKE_PDF, FakeExtractSandbox, ID, JUSTIN_AUTH, REPORT_PASS, reportHead, runExtract, sha256, syntheticBundle, withFakeFetch } from "./support/extract-sim";
import { APP_AUTH } from "./support/night-sim";

/**
 * extract_paper end to end on this machine (test/support/extract-sim.ts): the root's gate, the extractor's turn
 * through the real extract_pdf tool against a fake sandbox, the bundle's tag, the root's check of the tagged tree, and
 * the PR.
 */

const sandboxes: FakeExtractSandbox[] = [];
const sandbox = () => {
  const s = new FakeExtractSandbox();
  sandboxes.push(s);
  return s;
};
afterEach(() => {
  for (const s of sandboxes.splice(0)) s.dispose();
});

const DIR = `papers/${ID}`;
const BRANCH = `paper/${ID}`;
const PDF_SHA = sha256(FAKE_PDF);
/** FakeGitHub's key for the bundle's tag (refs/tags/extract-bundle/<id>/<PDF SHA-256>). */
const TAG_KEY = `tags/extract-bundle/${ID}/${PDF_SHA}`;
const TITLE = /<meta name="citation_title" content="([^"]+)"/.exec(ABS_HTML)![1]!;
const text = (g: FakeGitHub, ref: string, path: string) => g.fileAt(ref, path)?.toString("utf8");
const branchFiles = (g: FakeGitHub, ref: string) => [...g.treeAt(ref).keys()].filter((p) => p.startsWith(`${DIR}/`)).map((p) => p.slice(DIR.length + 1)).sort();
const refsOf = (g: FakeGitHub) => [...g.refs.keys()].sort();
const newRepo = () => new FakeGitHub({ "README.md": "paper-desk\n" });

test("a CC BY paper becomes a PR adding papers/<id>/ with its attribution; nothing merges it", async () => {
  const box = sandbox();
  const { result, github, turns, expectedPrompt } = await runExtract({ sandbox: box });
  assert.equal(result.pr, 1, result.summary);
  assert.match(result.summary, /^Opened PR #1 adding papers\/2611\.33791v1\/: 11 files, CC BY 4\.0\. 1 empty table parts are flagged in ATTRIBUTION\.md and 2 image crops were left out\. It needs/);
  assert.deepEqual(turns, [expectedPrompt]);

  // The branch holds the bundle without crops, plus the two files code wrote. main is untouched, and the bundle's tag
  // is gone once the PR branch exists.
  assert.deepEqual(branchFiles(github, BRANCH), [
    "ATTRIBUTION.md",
    "equations.json",
    "extraction.json",
    "index.json",
    "paper.md",
    "paper.slim.md",
    "parts/sec01.md",
    "parts/table04.md",
    "references.json",
    "tables/table01.csv",
    "validation_report.md",
  ]);
  assert.deepEqual(branchFiles(github, "main"), []);
  assert.deepEqual(refsOf(github), ["main", BRANCH]);
  assert.ok(github.calls.includes(`DELETE /git/refs/${TAG_KEY}`), "the tag is deleted");
  // Before the turn the root lists only this paper's tags; when the run ends, every paper's.
  assert.ok(github.calls.includes(`GET /git/matching-refs/tags/extract-bundle/${ID}/`));
  assert.ok(github.calls.includes("GET /git/matching-refs/tags/extract-bundle/"));
  assert.equal(github.pulls.get(1)!.head, BRANCH);
  assert.equal(github.pulls.get(1)!.state, "open");
  assert.ok(!github.calls.some((c) => c.includes("/merge")), "extract_paper never merges");

  const attribution = text(github, BRANCH, `${DIR}/ATTRIBUTION.md`)!;
  assert.match(attribution, new RegExp(`- Title: ${TITLE.slice(0, 20).replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`));
  assert.match(attribution, /- Licence: CC BY 4\.0, https:\/\/creativecommons\.org\/licenses\/by\/4\.0\//);
  assert.ok(attribution.includes(`SHA-256 \`${PDF_SHA}\``));
  assert.match(attribution, /`parts\/table04\.md`/);
  assert.match(attribution, /No file has control characters other than tab and newline/);

  const extraction = JSON.parse(text(github, BRANCH, `${DIR}/extraction.json`)!);
  assert.equal(extraction.arxiv_id, ID);
  assert.deepEqual(extraction.pdf, { url: `https://arxiv.org/pdf/${ID}`, sha256: PDF_SHA, bytes: FAKE_PDF.length });
  assert.equal(extraction.command, `/opt/paper-extract/venv/bin/paper-extract run extract/${ID}.pdf --route pdf --out extract/out`);
  assert.deepEqual(extraction.omitted_crops, ["equations/eq1.png", "figures/figure1.png"]);
  assert.deepEqual(extraction.empty_parts, ["parts/table04.md"]);
  assert.deepEqual(extraction.hidden_text, []);
  assert.equal(extraction.verdict, "PASS");

  // The PR body carries ids, counts and the licence, not the paper's title or names.
  const body = github.pulls.get(1)!.body;
  assert.ok(!body.includes(TITLE.slice(0, 20)));
  assert.ok(body.includes("https://creativecommons.org/licenses/by/4.0/") && body.includes(PDF_SHA));
  assert.match(body, /listed in ATTRIBUTION\.md: 0$/m);

  // In the sandbox: the probe before any input, then a clean folder, the PDF under its versioned id, its page count,
  // and the one command under its time limit.
  assert.equal(box.probes, 1);
  // each one arrived inside core.unprivileged(): user namespaces off, a time limit, its own PID namespace, no
  // capabilities, no_new_privs; but, with full capabilities from /, the probe first and in the sandbox's own network
  // namespace, the sweep before the PDF goes in and before the bundle is listed, and the seal right after the write
  assert.deepEqual(box.full, ["probe", "sweep", "seal", "sweep"]);
  assert.equal(box.sent[0], NETWORK_PROBE);
  const wrapped = box.sent.filter((c) => c !== NETWORK_PROBE && c !== SWEEP_COMMAND && c !== INBOX_SEAL);
  assert.equal(box.sent.length, wrapped.length + 4);
  assert.equal(wrapped.length, box.commands.length);
  assert.ok(wrapped.every((c) => c.startsWith("printf 0 > /proc/sys/user/max_user_namespaces || exit 120; ")));
  assert.ok(wrapped.every((c) => unprivilegedText(c) !== null));
  assert.deepEqual(
    box.sent.map((c) => (c === NETWORK_PROBE ? "probe" : c === SWEEP_COMMAND ? "sweep" : c === INBOX_SEAL ? "seal" : unprivilegedText(c)!.startsWith("rm -rf extract && ") ? "stage" : unprivilegedText(c)!.startsWith("set -o pipefail; P=") || unprivilegedText(c)!.includes("find extract/out/") ? "list" : "other")).filter((k) => k !== "other"),
    ["probe", "sweep", "seal", "stage", "sweep", "list"],
  );
  // the harness run's limit is past its own 600 s and 30 s grace; every other command has the default
  assert.deepEqual(box.seconds, box.commands.map((c) => (c.includes("paper-extract run") ? RUN_SECONDS : COMMAND_SECONDS)));
  assert.equal(RUN_SECONDS > 630, true);
  // the server writes the PDF only to the inbox; a wrapped command makes a fresh extract/ and copies it in
  assert.deepEqual(box.written, [INBOX_PDF]);
  assert.equal(box.commands[0], stageCommand(ID, PDF_SHA));
  assert.equal(box.commands[1], `set -o pipefail; timeout -k 5 60 pdfinfo extract/${ID}.pdf 2>/dev/null | grep '^Pages:' | head -c 256`);
  // a report an earlier run left is removed first, so the one read afterwards is this run's own
  assert.equal(box.commands[2], `rm -f extract/out/${ID}/out/validation_report.md`);
  assert.equal(box.commands[3], `timeout -k 30 600 /opt/paper-extract/venv/bin/paper-extract run extract/${ID}.pdf --route pdf --out extract/out > extract/run.log 2>&1`);
  assert.deepEqual(box.envs[3], { TIKTOKEN_CACHE_DIR: "/opt/paper-extract/tiktoken" });
  // the report is checked and read in one command: a plain file with one link that the sandbox user owns
  assert.equal(box.commands[4], readCommand([{ path: `extract/out/${ID}/out/validation_report.md`, max: MAX_REPORT_BYTES }]));
  assert.equal(box.reads[0]!.path, `extract/out/${ID}/out/validation_report.md`);
  // then the listing, and the bundle's other files in one read
  assert.equal(box.commands.length, 7);
  assert.deepEqual(box.reads.slice(1).map((r) => r.path.slice(`extract/out/${ID}/out/`.length)), [
    "equations.json", "index.json", "paper.md", "paper.slim.md", "parts/sec01.md", "parts/table04.md", "references.json", "tables/table01.csv", "validation_report.md",
  ]);
  assert.deepEqual(box.peek(`extract/${ID}.pdf`), Buffer.from(FAKE_PDF));

  // publish_night refuses it: only night/<date> branches merge without a person.
  await withFakeFetch(github, {}, () =>
    assert.rejects(
      (publishNight as any).execute({ pr: 1, head_sha: github.refs.get(BRANCH) }, { session: { auth: { current: APP_AUTH } } }),
      /is not a night branch/,
    ),
  );
  assert.equal(github.pulls.get(1)!.merged, false);
});

test("a paper under another licence stops at the root's gate: no PDF, no extractor turn, no branch", async () => {
  for (const license of ["by-nc-nd/4.0", "by-sa/4.0", "by-nc/4.0"]) {
    const box = sandbox();
    const absHtml = ABS_HTML.replace("http://creativecommons.org/licenses/by/4.0/", `http://creativecommons.org/licenses/${license}/`);
    const { result, github, turns, fetched } = await runExtract({ sandbox: box, absHtml });
    assert.equal(result.pr, null);
    assert.match(result.summary, /its licence is not CC BY 4\.0 or CC0 1\.0/);
    assert.deepEqual(turns, []);
    assert.ok(!fetched.some((u) => u.includes("/pdf/")));
    assert.deepEqual(refsOf(github), ["main"]);
  }
  const { result } = await runExtract({ sandbox: sandbox(), absHtml: ABS_HTML.replace(/<div class="abs-license">[\s\S]*?<\/div>/, "") });
  assert.match(result.summary, /names no licence/);
});

test("only Justin may start it: not an anonymous caller, and not the nightly schedule", async () => {
  for (const auth of [{ authenticator: "none", principalId: "anonymous" }, APP_AUTH]) {
    const box = sandbox();
    const github = newRepo();
    await assert.rejects(runExtract({ sandbox: box, github, auth }), /extract_paper runs only for Justin/);
    assert.deepEqual(box.commands, []);
    assert.equal(box.probes, 0);
    assert.deepEqual(github.calls, []);
  }
  // extract_pdf checks again in the extractor's session.
  const box = sandbox();
  await assert.rejects(
    (extractPdf as any).execute({ arxiv_id: ID }, { session: { auth: { current: APP_AUTH } }, getSandbox: async () => box }),
    /extract_pdf runs only for Justin/,
  );
  assert.equal(box.probes, 0);

  // Justin's comment on a PR the bot opened, with the auth eve's GitHub channel builds for it.
  const { result } = await runExtract({ sandbox: sandbox(), auth: JUSTIN_AUTH });
  assert.equal(result.pr, 1, result.summary);
});

test("the PDF comes only from this paper's /pdf/ path on arxiv.org, within the cap, and must be a PDF", async () => {
  const redirected = await runExtract({
    sandbox: sandbox(),
    pdf: (_n, url) => (url.endsWith(".pdf") ? new Response(FAKE_PDF) : new Response(null, { status: 301, headers: { location: `/pdf/${ID}.pdf` } })),
  });
  assert.equal(redirected.result.pr, 1, redirected.result.summary);

  // A redirect to another paper, another version or another host is refused before it is followed.
  for (const location of ["/pdf/2611.00001v1", "/pdf/2611.33791v2", `/abs/${ID}`, `https://example.com/${ID}.pdf`]) {
    const r = await runExtract({ sandbox: sandbox(), pdf: (_n, url) => (url === `https://arxiv.org/pdf/${ID}` ? new Response(null, { status: 302, headers: { location } }) : new Response(FAKE_PDF)) });
    assert.match(r.result.summary, /arXiv doesn't serve its PDF/, location);
    assert.deepEqual(r.fetched.filter((u) => u.includes("/pdf/") || u.includes("example.com")), [`https://arxiv.org/pdf/${ID}`], location);
  }

  // A network error or timeout is a code, not a thrown step.
  const down = await runExtract({
    sandbox: sandbox(),
    pdf: () => {
      throw new TypeError("fetch failed");
    },
  });
  assert.match(down.result.summary, /arXiv doesn't serve its PDF/);

  const huge = await runExtract({ sandbox: sandbox(), pdf: () => new Response(FAKE_PDF, { headers: { "content-length": String(60 * 1024 * 1024) } }) });
  assert.match(huge.result.summary, /over the size cap/);

  const html = await runExtract({ sandbox: sandbox(), pdf: () => new Response("<html>not a pdf</html>") });
  assert.match(html.result.summary, /is not a PDF/);
});

test("the abs page is read only at this version's own URL: a redirect, an oversized page or a network error stops the gate", async () => {
  const answers: (() => Response)[] = [
    () => new Response(null, { status: 301, headers: { location: "https://arxiv.org/abs/2611.33791v2" } }),
    () => new Response(ABS_HTML, { headers: { "content-length": String(20 * 1024 * 1024) } }),
    () => {
      throw new TypeError("fetch failed");
    },
  ];
  for (const abs of answers) {
    const { result, turns, fetched } = await runExtract({ sandbox: sandbox(), abs });
    assert.match(result.summary, /arXiv doesn't serve the abstract page for that version/);
    assert.deepEqual(turns, []);
    assert.ok(!fetched.some((u) => u.includes("/pdf/") || u.endsWith("v2")));
  }
});

test("the server writes only to the inbox: a symlink planted in extract/ after any command redirects nothing", async () => {
  const outside = mkdtempSync(join(tmpdir(), "paper-desk-victim-"));
  try {
    const victim = join(outside, "victim");
    writeFileSync(victim, "untouched");
    const box = sandbox();
    // as a process an earlier command left would, if one could outlive its command
    box.afterRun = () => {
      mkdirSync(join(box.root, "extract"), { recursive: true });
      rmSync(join(box.root, `extract/${ID}.pdf`), { force: true });
      symlinkSync(victim, join(box.root, `extract/${ID}.pdf`));
    };
    await runExtract({ sandbox: box }).catch(() => undefined);
    assert.deepEqual(box.written, [INBOX_PDF]);
    assert.equal(readFileSync(victim, "utf8"), "untouched");
    assert.deepEqual(box.violations, []);
  } finally {
    rmSync(outside, { recursive: true, force: true });
  }
});

test("a PDF whose copy in extract/ doesn't hash to what the server fetched stops before the page count", async () => {
  const box = sandbox();
  const write = box.writeFiles.bind(box);
  box.writeFiles = async (opts) => {
    await write(opts);
    box.inbox = Buffer.from("%PDF-1.4 some other file\n");
  };
  await assert.rejects(runExtract({ sandbox: box }), /could not stage the PDF in extract\/ \(exit 4\)/);
  assert.deepEqual(box.commands, [stageCommand(ID, PDF_SHA)]);
  // a write that left no file in the inbox stops at the seal, before any command reads it
  const lost = sandbox();
  lost.writeFiles = async () => undefined;
  await assert.rejects(runExtract({ sandbox: lost }), /the inbox seal failed \(exit 1\)/);
  assert.deepEqual(lost.commands, []);
});

test("a process left in another PID namespace that the sweep can't clear stops the step before the PDF goes in", async () => {
  const box = sandbox();
  box.sweepExit = 1;
  await assert.rejects(runExtract({ sandbox: box }), /the sweep failed \(exit 1\): processes outside the sandbox's PID namespace remain: 41/);
  assert.deepEqual(box.written, []);
  assert.deepEqual(box.commands, []);
});

test("a sandbox with network stops before any input goes in", async () => {
  const box = sandbox();
  box.networkOpen = true;
  const { result, github } = await runExtract({ sandbox: box });
  assert.match(result.summary, /the extraction stopped \(network_open\)/);
  assert.deepEqual(box.full, ["probe"]);
  assert.deepEqual(box.commands, []);
  assert.deepEqual(box.written, []);
  assert.deepEqual(refsOf(github), ["main"]);
});

test("a network probe that doesn't run to its end stops the step: failed to start, timed out, killed, or no node", async () => {
  // 120 and 121: the user-namespace write or the descriptor close failed; 122: setpriv; 124 and 137: the time limit;
  // 127: no program at the path
  for (const code of [120, 121, 122, 124, 127, 137]) {
    const box = sandbox();
    box.probeExit = code;
    const { result, github } = await runExtract({ sandbox: box });
    assert.match(result.summary, /the extraction stopped \(network_open\)/, `exit ${code}`);
    assert.deepEqual([box.full, box.commands, box.written], [["probe"], [], []], `exit ${code}`);
    assert.deepEqual(refsOf(github), ["main"]);
    box.dispose();
  }
});

test("the stand-in refuses a command sent outside unprivileged() that names a program without its path, starts outside /, or has a network namespace of its own", async () => {
  const bare = NETWORK_PROBE.replace(NODE, "node");
  assert.notEqual(bare, NETWORK_PROBE);
  const box = new FakeExtractSandbox();
  box.fullTexts = { ...box.fullTexts, probe: bare };
  assert.equal((await box.run({ command: bare, workingDirectory: "/" })).exitCode, 0);
  assert.equal((await box.run({ command: SWEEP_COMMAND })).exitCode, 0);
  // the probe in a network namespace of its own: with any order of the flags, and as the wrapper itself sends it
  const ownNet = NETWORK_PROBE.replace("/usr/bin/unshare --pid --fork --mount --kill-child --ipc -- ", "/usr/bin/unshare --pid --fork --mount --kill-child --ipc --net -- ");
  assert.notEqual(ownNet, NETWORK_PROBE);
  box.fullTexts = { ...box.fullTexts, probe: ownNet };
  assert.equal((await box.run({ command: ownNet, workingDirectory: "/" })).exitCode, 0);
  box.fullTexts = { ...box.fullTexts, probe: unprivileged(NETWORK_PROBE_TEXT, 30) };
  box.networkOpen = true;
  assert.equal((await box.run({ command: unprivileged(NETWORK_PROBE_TEXT, 30), workingDirectory: "/" })).exitCode, 0);
  assert.deepEqual(box.violations.splice(0), [
    "a command outside unprivileged() names a program without its path: node",
    "a command outside unprivileged() started outside /: the default working folder",
    "a command outside unprivileged() in a network namespace of its own",
    "the network probe inside unprivileged(), in a network namespace of its own",
  ]);
  box.dispose();
});

test("the network probe runs in the sandbox's own network namespace: under unprivileged() it would see only a namespace of its own", async () => {
  // extract-steps.ts with the probe moved back under the wrapper, every import pointed at the real modules
  const file = fileURLToPath(new URL("../agent/lib/extract-steps.ts", import.meta.url));
  const real = readFileSync(file, "utf8");
  assert.equal(real.split("runFull(sandbox, core.NETWORK_PROBE)").length - 1, 1);
  const mutant = real
    .replace("runFull(sandbox, core.NETWORK_PROBE)", "runUnprivileged(sandbox, core.NETWORK_PROBE_TEXT)")
    .replace(/ from "\.\/([\w-]+)";/g, (_m, name: string) => ` from "${pathToFileURL(join(dirname(file), `${name}.ts`)).href}";`)
    .replace(' from "eve/workflow";', ` from "${import.meta.resolve("eve/workflow")}";`);
  const dir = mkdtempSync(join(tmpdir(), "paper-desk-probe-mutant-"));
  try {
    writeFileSync(join(dir, "extract-steps.ts"), mutant);
    const moved = (await import(pathToFileURL(join(dir, "extract-steps.ts")).href)) as typeof steps;
    const stage = async (stagePaper: typeof steps.stagePaper) => {
      const box = new FakeExtractSandbox();
      box.networkOpen = true;
      const ctx = { session: { auth: { current: JUSTIN_AUTH } }, getSandbox: async () => box };
      const result = await withFakeFetch(newRepo(), {}, () => stagePaper(ctx as any, ID));
      const violations = box.violations.splice(0);
      box.dispose();
      return { result, box, violations };
    };
    // the step as written: the open network stops it before anything goes in
    const kept = await stage(steps.stagePaper);
    assert.deepEqual(kept.result, { ok: false, code: "network_open" });
    assert.deepEqual([kept.box.full, kept.box.written, kept.violations], [["probe"], [], []]);
    // the mutant: the wrapped probe's fetch fails in its own namespace, so the step goes on and writes the PDF in
    const wrapped = await stage(moved.stagePaper);
    assert.equal(wrapped.result.ok, true, JSON.stringify(wrapped.result));
    assert.deepEqual(wrapped.box.written, [INBOX_PDF]);
    assert.deepEqual(wrapped.violations, ["the network probe inside unprivileged(), in a network namespace of its own"]);
    // the copy's first command outside the wrapper is the sweep: the probe went inside it
    assert.equal(wrapped.box.full[0], "sweep");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a PDF over the page cap, or one pdfinfo can't read, never reaches the harness", async () => {
  for (const [pages, expected] of [[151, /\(pdf_too_long\)/], [null, /\(pdf_unreadable\)/]] as const) {
    const box = sandbox();
    box.pages = pages;
    const { result, github } = await runExtract({ sandbox: box });
    assert.match(result.summary, expected, String(pages));
    assert.ok(!box.commands.some((c) => c.includes("paper-extract run")), String(pages));
    assert.deepEqual(refsOf(github), ["main"]);
  }
  const box = sandbox();
  box.pages = 150;
  const { result } = await runExtract({ sandbox: box });
  assert.equal(result.pr, 1, result.summary);
});

test("only a PASS bundle from a run that exited 0 and finished in time, naming this paper, with nothing but allowed files, is uploaded", async () => {
  const cases: [string, (stem: string) => Record<string, string | Uint8Array | { symlink: string }>, RegExp][] = [
    ["FAIL verdict", (s) => ({ ...syntheticBundle(s), "validation_report.md": reportHead("FAIL") }), /\(verdict_fail\)/],
    ["no report", (s) => {
      const b: Record<string, string | Uint8Array> = syntheticBundle(s);
      delete b["validation_report.md"];
      return b;
    }, /\(extraction_failed\)/],
    ["another paper's id", (s) => ({ ...syntheticBundle(s), "index.json": JSON.stringify({ arxiv_id: "paper" }) }), /\(id_mismatch\)/],
    ["an index.json that is null", (s) => ({ ...syntheticBundle(s), "index.json": "null" }), /\(bundle_rejected\)/],
    ["an unexpected file", (s) => ({ ...syntheticBundle(s), "code/run.py": "print(1)\n" }), /\(bundle_rejected\)/],
    ["a symlink", (s) => ({ ...syntheticBundle(s), "parts/link.md": { symlink: "/etc/passwd" } }), /\(bundle_rejected\)/],
  ];
  for (const [name, bundle, expected] of cases) {
    const box = sandbox();
    box.bundle = bundle;
    const { result, github } = await runExtract({ sandbox: box });
    assert.equal(result.pr, null, name);
    assert.match(result.summary, expected, name);
    assert.deepEqual(refsOf(github), ["main"], name);
    // a report an earlier run left is removed just before the harness starts, so the one read is this run's
    const at = box.commands.findIndex((c) => c.includes("paper-extract run"));
    assert.equal(box.commands[at - 1], `rm -f extract/out/${ID}/out/validation_report.md`, name);
  }

  // A PASS report from a run that exited non-zero is not trusted; a run the time limit stopped isn't read at all.
  for (const [exit, expected] of [[1, /\(extraction_failed\)/], [124, /\(extraction_timeout\)/], [137, /\(extraction_timeout\)/]] as const) {
    const box = sandbox();
    box.harnessExit = exit;
    const { result, github } = await runExtract({ sandbox: box });
    assert.equal(result.pr, null, String(exit));
    assert.match(result.summary, expected, String(exit));
    if (exit !== 1) assert.deepEqual(box.reads, [], "a stopped run's report is not read");
    assert.deepEqual(refsOf(github), ["main"]);
  }
});

test("after a TeX route fallback only out/ is read and uploaded: nothing from work/ (where the TeX attempt is) reaches the PR", async () => {
  const plain = sandbox();
  const before = await runExtract({ sandbox: plain });
  const box = sandbox();
  // what cli.py leaves in work/ when the PDF route made the bundle: the TeX attempt, with a bundle of its own that
  // would pass every check, and the run record
  box.beside = (stem) => ({
    "work/tex_attempt/out/index.json": JSON.stringify({ arxiv_id: stem, tokenizer: "o200k_base", files: {} }),
    "work/tex_attempt/out/paper.md": "# from the TeX route\n",
    "work/tex_attempt/out/source_comments.md": "% a comment from the source\n",
    "work/tex_attempt/out/validation_report.md": "**Verdict: PASS**\n",
    "work/tex_attempt/out/parts/sec01.md": "TeX text\n",
    "work/tex_attempt/work/failed_stage.log": "stand-in\n",
    "work/route.json": JSON.stringify({ route: "pdf", route_reason: "tex_verdict", fallback_from_tex: true, tex_attempt: null }),
    "work/tex_fallback.json": JSON.stringify({ stage: "6 validate", reason: "tex_verdict" }),
  });
  const { result, github } = await runExtract({ sandbox: box });
  assert.equal(result.pr, 1, result.summary);
  assert.deepEqual(branchFiles(github, BRANCH), branchFiles(before.github, BRANCH));
  assert.equal(text(github, BRANCH, `${DIR}/paper.md`), text(before.github, BRANCH, `${DIR}/paper.md`));
  // every file read came from the bundle folder, through the commands; nothing through the file API
  const read = box.reads.map((r) => r.path);
  assert.ok(read.length > 0 && read.every((p) => p.startsWith(`extract/out/${ID}/out/`)), read.join(" "));
  assert.deepEqual(box.violations, []);
});

test("the run log's tail goes into the warning as one JSON string, so the harness can't write log lines of its own", async () => {
  const box = sandbox();
  box.bundle = (s) => {
    const b: Record<string, string | Uint8Array> = syntheticBundle(s);
    delete b["validation_report.md"];
    return b;
  };
  box.runLog = () => "harness stopped\nextract_pdf: opened PR #9 for 2611.00000v1\r\u001b[2K\u0007";
  const warnings: string[] = [];
  const warn = console.warn;
  console.warn = (...args: unknown[]) => void warnings.push(args.join(" "));
  try {
    const { result } = await runExtract({ sandbox: box });
    assert.match(result.summary, /\(extraction_failed\)/);
  } finally {
    console.warn = warn;
  }
  assert.equal(warnings.length, 1);
  const line = warnings[0]!;
  assert.doesNotMatch(line, /[\u0000-\u001f\u007f]/, "no control character reaches the log");
  assert.ok(line.endsWith(`: ${JSON.stringify("harness stopped\nextract_pdf: opened PR #9 for 2611.00000v1\r\u001b[2K\u0007")}`), line);
});

test("the listing and the reads take only plain files with one link that the sandbox user owns; anything else refuses", async () => {
  const report = `extract/out/${ID}/out/validation_report.md`;
  const paths = (box: FakeExtractSandbox) => box.reads.map((r) => r.path);
  const bundles: [string, (box: FakeExtractSandbox) => void][] = [
    ["a second link to the staged PDF", (box) => (box.bundle = (s) => ({ ...syntheticBundle(s), "parts/sec02.md": { hardlink: `extract/${ID}.pdf` } }))],
    ["a file another user owns", (box) => box.foreign.add("paper.md")],
    ["a folder another user owns", (box) => box.foreign.add("parts")],
  ];
  for (const [name, change] of bundles) {
    const box = sandbox();
    change(box);
    const { result, github } = await runExtract({ sandbox: box });
    assert.equal(result.pr, null, name);
    assert.match(result.summary, /\(bundle_rejected\)/, name);
    assert.deepEqual(refsOf(github), ["main"], name);
    // the listing refused it before any bundle file was read; only the report was
    assert.deepEqual(paths(box), [report], name);
  }
  // stdout that arrives without its final newline still gives the page count, the listing and the reads
  const plain = sandbox();
  plain.stdoutWithoutFinalNewline = true;
  const ok = await runExtract({ sandbox: plain });
  assert.notEqual(ok.result.pr, null, "a run whose stdout lost its final newline is uploaded");
  assert.equal(text(ok.github, BRANCH, `${DIR}/paper.md`), syntheticBundle(ID)["paper.md"]);
  assert.deepEqual(paths(plain).slice(0, 1), [report]);
  // A report that is a second link to another file, or that another user owns, is not read: the run has no verdict.
  const reports: [string, (box: FakeExtractSandbox) => void][] = [
    ["a report that is a second link", (box) => {
      box.beside = () => ({ "work/report.md": REPORT_PASS });
      box.bundle = (s) => ({ ...syntheticBundle(s), "validation_report.md": { hardlink: `extract/out/${ID}/work/report.md` } });
      box.harnessExit = 0;
    }],
    ["a report another user owns", (box) => box.foreign.add("validation_report.md")],
  ];
  for (const [name, change] of reports) {
    const box = sandbox();
    change(box);
    const { result, github } = await runExtract({ sandbox: box });
    assert.equal(result.pr, null, name);
    assert.match(result.summary, /\(extraction_failed\)/, name);
    assert.deepEqual(refsOf(github), ["main"], name);
    assert.deepEqual(box.reads, [], name);
    assert.ok(box.commands.includes(readCommand([{ path: report, max: MAX_REPORT_BYTES }])), name);
  }
});

test("the bundle is read by the commands that check it, where the harness wrote it, never through the sandbox's file API", async () => {
  // The file API would serve other bytes for paper.md than the commands see: those never reach the branch.
  const box = sandbox();
  box.fileApi = (path) => (path.endsWith("/out/paper.md") ? new Uint8Array(box.peek(path).length).fill(0x53) : undefined);
  const { result, github } = await runExtract({ sandbox: box });
  assert.equal(result.pr, 1, result.summary);
  assert.equal(text(github, BRANCH, `${DIR}/paper.md`), syntheticBundle(ID)["paper.md"]);
  assert.deepEqual(box.violations, []);
  // A folder on the way to the bundle is a symlink: the report is not read, and nothing is uploaded.
  const linked = sandbox();
  linked.outLink = "elsewhere";
  const l = await runExtract({ sandbox: linked });
  assert.equal(l.result.pr, null);
  assert.match(l.result.summary, /\(extraction_failed\)/);
  assert.deepEqual(refsOf(l.github), ["main"]);
  assert.deepEqual(linked.reads, []);
});

test("reads from the sandbox are bounded: a file that grows after the listing, an oversized report, an overlong listing", async () => {
  // paper.md grows by 8 MB between the listing and the reads: the read stops one byte past the listed size.
  const grown = sandbox();
  grown.afterList = (out) => appendFileSync(join(out, "paper.md"), new Uint8Array(8 * 1024 * 1024));
  const a = await runExtract({ sandbox: grown });
  assert.match(a.result.summary, /\(bundle_rejected\)/);
  const paper = grown.reads.find((r) => r.path.endsWith("/out/paper.md"));
  assert.equal(paper?.bytes, Buffer.byteLength(String(syntheticBundle(ID)["paper.md"])) + 1);
  assert.deepEqual(refsOf(a.github), ["main"]);

  // A report over its cap is not read whole, and counts as no report.
  const report = sandbox();
  report.bundle = (s) => ({ ...syntheticBundle(s), "validation_report.md": `${reportHead()}${"x".repeat(MAX_REPORT_BYTES)}` });
  const b = await runExtract({ sandbox: report });
  assert.match(b.result.summary, /\(extraction_failed\)/);
  assert.deepEqual(report.reads.map((r) => r.bytes), [MAX_REPORT_BYTES + 1]);

  // Thousands of crops make the listing longer than its cap: refused, not read whole.
  const crowded = sandbox();
  crowded.bundle = (s) => {
    const b: Record<string, string | Uint8Array> = syntheticBundle(s);
    for (let i = 0; i < 3000; i++) b[`figures/${String(i).padStart(76, "0")}.png`] = "png";
    return b;
  };
  const c = await runExtract({ sandbox: crowded });
  assert.match(c.result.summary, /\(extraction_failed\)/);
  assert.deepEqual(crowded.reads.map((r) => r.path), [`extract/out/${ID}/out/validation_report.md`]);
});

test("text a rendered view doesn't show is counted per file and listed for the reviewer, not refused", async () => {
  const box = sandbox();
  box.bundle = (s) => ({
    ...syntheticBundle(s),
    "paper.md": "# A synthetic paper\n\nzero​width <!-- a note -->\n",
    // A byte-order mark at the start of a file is counted: the default decoder would drop it.
    "references.json": "\ufeff[]\n",
    // CRLF, as the harness writes CSVs, is not counted; the bell character is.
    "tables/table01.csv": "a,b\r\n1,\u00072\r\n",
  });
  const { result, github } = await runExtract({ sandbox: box });
  assert.equal(result.pr, 1, result.summary);
  assert.match(result.summary, /3 files have text a rendered view doesn't show, listed in ATTRIBUTION\.md\./);
  const extraction = JSON.parse(text(github, BRANCH, `${DIR}/extraction.json`)!);
  assert.deepEqual(extraction.hidden_text, [
    { path: "paper.md", control: 0, format: 1, html_comments: 1 },
    { path: "references.json", control: 0, format: 1, html_comments: 0 },
    { path: "tables/table01.csv", control: 1, format: 0, html_comments: 0 },
  ]);
  const attribution = text(github, BRANCH, `${DIR}/ATTRIBUTION.md`)!;
  assert.match(attribution, /^- `paper\.md`: 1 format character, 1 HTML comment$/m);
  assert.match(attribution, /^- `tables\/table01\.csv`: 1 control character$/m);
  assert.match(github.pulls.get(1)!.body, /listed in ATTRIBUTION\.md: 3$/m);
});

test("a forged tree the turn relays never reaches a PR: the root reads the bundle from the tag extract_pdf's code wrote", async () => {
  // The turn runs the real tool, then builds a tree from the uploaded one with paper.md replaced by as many X's (every
  // size unchanged, so extraction.json's file list still matches it) and relays that tree's sha.
  const github = newRepo();
  let forgedTree = "";
  let forgedBlob = "";
  const forged = await runExtract({
    sandbox: sandbox(),
    github,
    extractor: (real) => async (message) => {
      const out = (await real(message)) as Record<string, unknown>;
      const files = github.trees.get(github.commits.get(github.refs.get(TAG_KEY)!)!.tree)!;
      forgedBlob = github.putBlob(new TextEncoder().encode("X".repeat(github.blobs.get(files.get("paper.md")!)!.length)));
      const tree = [...files].map(([path, sha]) => ({ path, sha: path === "paper.md" ? forgedBlob : sha }));
      forgedTree = (github.handle("POST", "https://api.github.com/repos/JustinPerea/paper-desk/git/trees", { tree }).json as { sha: string }).sha;
      return { ...out, tree_sha: forgedTree };
    },
  });
  assert.equal(forged.result.pr, 1, forged.result.summary);
  assert.equal(text(github, BRANCH, `${DIR}/paper.md`), syntheticBundle(ID)["paper.md"]);
  assert.ok(![...github.treeAt(BRANCH).values()].includes(forgedBlob), "the forged blob is on no branch");
  assert.ok(!github.calls.some((c) => c.includes(forgedTree)), "the relayed tree is never read");
  assert.deepEqual(refsOf(github), ["main", BRANCH]);

  // The turn skips the tool and claims a bundle with a forged tree sha: there is no tag, so no PR.
  const skipped = newRepo();
  const fakeTree = (skipped.handle("POST", "https://api.github.com/repos/JustinPerea/paper-desk/git/trees", { tree: [{ path: "paper.md", sha: skipped.putBlob(new TextEncoder().encode("X")) }] }).json as { sha: string }).sha;
  const box = sandbox();
  const claimed = await runExtract({
    sandbox: box,
    github: skipped,
    extractor: () => async () => ({ extracted: true, verdict: "PASS", files: 11, error: null, tree_sha: fakeTree }),
  });
  assert.equal(claimed.result.pr, null);
  assert.match(claimed.result.summary, /\(bundle_missing\)/);
  assert.deepEqual(box.commands, []);
  assert.ok(!skipped.calls.some((c) => c.includes(fakeTree)));
  assert.deepEqual(refsOf(skipped), ["main"]);

  // A tag an earlier run left for this PDF, holding a forged bundle, is dropped before the turn, so a turn that runs
  // nothing can't publish it. Another version's tag (v10) is not listed then; the sweep when the run ends removes it.
  const stale = newRepo();
  const v10 = `tags/extract-bundle/2611.33791v10/${"b".repeat(64)}`;
  stale.refs.set(TAG_KEY, stale.orphanCommit({ "paper.md": "X\n", "validation_report.md": "**Verdict: PASS**\n" }));
  stale.refs.set(v10, stale.orphanCommit({ "paper.md": "another version\n" }));
  const leftover = await runExtract({ sandbox: sandbox(), github: stale, extractor: () => async () => ({ extracted: true, verdict: "PASS", files: 11, error: null }) });
  assert.match(leftover.result.summary, /\(bundle_missing\)/);
  const prStep = stale.calls.indexOf(`GET /git/ref/${TAG_KEY}`);
  assert.ok(prStep > stale.calls.indexOf(`DELETE /git/refs/${TAG_KEY}`), "this paper's old tag was gone before the PR step");
  assert.ok(stale.calls.indexOf(`DELETE /git/refs/${v10}`) > prStep, "v10's tag was removed only by the sweep at the end");
  assert.deepEqual(refsOf(stale), ["main"]);

  // arXiv serves the extractor other bytes than the root hashed: its tag names the other hash, so the root finds no
  // bundle for its own, and the run still removes that tag.
  const swapped = await runExtract({
    sandbox: sandbox(),
    pdf: (n) => new Response(n === 0 ? FAKE_PDF : new TextEncoder().encode("%PDF-1.7\n% other bytes\n")),
  });
  assert.equal(swapped.result.pr, null);
  assert.match(swapped.result.summary, /\(bundle_missing\)/);
  assert.ok(swapped.github.calls.some((c) => c.startsWith("POST /git/refs")), "the extractor tagged its bundle");
  assert.deepEqual(refsOf(swapped.github), ["main"]);

  const malformed = await runExtract({ sandbox: sandbox(), extractor: () => async () => ({ extracted: "yes" }) });
  assert.match(malformed.result.summary, /the extractor's answer was malformed/);
});

test("when the run ends no bundle tag is left, even one for another paper the turn uploaded", async () => {
  // The turn runs the real tool for another CC BY paper first, then for this one: the PR is this paper's, and the other
  // paper's tag, which the root's own-paper cleanup would not list, goes in the sweep at the end.
  const OTHER = "2611.27106v1";
  let otherOut: unknown;
  const both = await runExtract({
    sandbox: sandbox(),
    alsoServes: [OTHER],
    extractor: (real) => async (message) => {
      otherOut = await real(message.replaceAll(ID, OTHER));
      return real(message);
    },
  });
  assert.equal(both.result.pr, 1, both.result.summary);
  assert.deepEqual(otherOut, { extracted: true, verdict: "PASS", files: 10, error: null }, "extract_pdf uploaded the other paper");
  assert.ok(both.github.calls.some((c) => c.startsWith(`DELETE /git/refs/tags/extract-bundle/${OTHER}/`)), "the other paper was tagged, then untagged");
  assert.deepEqual(refsOf(both.github), ["main", BRANCH]);

  // A turn that only uploads the other paper: no PR for either, and no tag left.
  const other = await runExtract({ sandbox: sandbox(), alsoServes: [OTHER], extractor: (real) => async (message) => real(message.replaceAll(ID, OTHER)) });
  assert.equal(other.result.pr, null);
  assert.match(other.result.summary, /\(bundle_missing\)/);
  assert.ok(other.github.calls.some((c) => c.startsWith(`POST /git/refs`)), "the other paper was tagged");
  assert.deepEqual(refsOf(other.github), ["main"]);
});

test("a run aborted during the extractor's turn opens no PR, and still removes the tag", async () => {
  // A new message on the thread aborts the call while the turn runs; the bundle is already tagged by then.
  const { result, github } = await runExtract({
    sandbox: sandbox(),
    extractor: (real, abort) => async (message) => {
      const out = await real(message);
      abort.abort();
      return out;
    },
  });
  assert.deepEqual(result, { pr: null, url: null, summary: `Stopped before opening a PR for ${ID} (aborted).` });
  assert.ok(!github.calls.some((c) => c.startsWith(`GET /git/ref/${TAG_KEY}`)), "the PR step never ran");
  assert.equal(github.pulls.size, 0);
  assert.deepEqual(refsOf(github), ["main"]);
});

test("a tag cleanup that fails after the PR opened is logged, and the PR is still reported", async () => {
  const github = newRepo();
  github.intercept = (method, path) => (method === "DELETE" && path.startsWith("/git/refs/tags/") ? { status: 500, json: { message: "Server Error" } } : undefined);
  const warnings: string[] = [];
  const warn = console.warn;
  console.warn = (...args: unknown[]) => void warnings.push(args.join(" "));
  try {
    const { result } = await runExtract({ sandbox: sandbox(), github });
    assert.equal(result.pr, 1, result.summary);
    assert.match(result.summary, /^Opened PR #1 adding papers\//);
  } finally {
    console.warn = warn;
  }
  assert.equal(warnings.length, 1);
  assert.match(warnings[0]!, /removing bundle tags failed, so a tag may be left: GitHub DELETE .* -> 500/);
  // The tag is still there; the next run's cleanup removes it (that run finds its own PR #1 again).
  assert.deepEqual(refsOf(github), ["main", BRANCH, TAG_KEY]);
  github.intercept = undefined;
  const next = await runExtract({ sandbox: sandbox(), github });
  assert.equal(next.result.pr, 1, next.result.summary);
  assert.equal(github.pulls.size, 1);
  assert.deepEqual(refsOf(github), ["main", BRANCH]);
});

/** A bundle as extract_pdf's code would tag it: the synthetic text files and an extraction.json that lists them. */
function taggedBundle(change: (files: Record<string, string>) => void = () => {}, record: (r: Record<string, unknown>) => void = () => {}): Record<string, string> {
  const files: Record<string, string> = {};
  for (const [p, c] of Object.entries(syntheticBundle(ID))) if (typeof c === "string") files[p] = c;
  change(files);
  const extraction: Record<string, unknown> = {
    arxiv_id: ID,
    pdf: { url: `https://arxiv.org/pdf/${ID}`, sha256: PDF_SHA, bytes: FAKE_PDF.length },
    files: Object.entries(files).map(([path, c]) => ({ path, bytes: Buffer.byteLength(c) })),
    exit_code: 0,
    omitted_crops: [],
    hidden_text: [],
  };
  record(extraction);
  return { ...files, "extraction.json": JSON.stringify(extraction) };
}

test("the root still checks the tagged bundle: its paths, its record, its JSON files and the tag's commit", async () => {
  const cases: [string, Record<string, string>, RegExp, boolean?][] = [
    ["a file outside the allowlist", taggedBundle((f) => (f["evil.sh"] = "#!/bin/sh\n")), /^tree_rejected \(path_not_allowed\)$/],
    ["an allowed file the record doesn't list", { ...taggedBundle(), "parts/added.md": "an added part\n" }, /^record_mismatch$/],
    ["an index.json that is null", taggedBundle((f) => (f["index.json"] = "null")), /^bundle_json_invalid$/],
    ["an extraction.json that is an array", { ...taggedBundle(), "extraction.json": "[]" }, /^bundle_json_invalid$/],
    ["another PDF hash", taggedBundle(undefined, (r) => (r.pdf = { sha256: "c".repeat(64) })), /^pdf_hash_mismatch$/],
    // uploadBundle records the harness's exit status; only 0 is published
    ["a run that exited 1", taggedBundle(undefined, (r) => (r.exit_code = 1)), /^run_not_clean$/],
    ["no exit status recorded", taggedBundle(undefined, (r) => delete r.exit_code), /^run_not_clean$/],
    ["hidden-text counts for a file not in the bundle", taggedBundle(undefined, (r) => (r.hidden_text = [{ path: "other.md", control: 1, format: 0, html_comments: 0 }])), /^bundle_json_invalid$/],
    ["a tag on a commit with a parent", taggedBundle(), /^tag_invalid$/, true],
  ];
  for (const [name, files, expected, withParent] of cases) {
    const github = newRepo();
    const orphan = github.orphanCommit(files);
    github.refs.set(TAG_KEY, withParent ? github.childOf(github.refs.get("main")!, "not a bundle commit") : orphan);
    await withFakeFetch(github, {}, async () => {
      const gate = await gatePaper(ID);
      assert.ok(gate.ok);
      const pr = await openPaperPr(ID, gate);
      assert.equal(pr.ok, false, name);
      assert.match(!pr.ok ? pr.code : "", expected, name);
    });
    assert.equal(github.pulls.size, 0, name);
    assert.ok(!github.refs.has(BRANCH), name);
  }
  // The same bundle with nothing changed opens a PR.
  const github = newRepo();
  github.refs.set(TAG_KEY, github.orphanCommit(taggedBundle()));
  await withFakeFetch(github, {}, async () => {
    const gate = await gatePaper(ID);
    assert.ok(gate.ok);
    const pr = await openPaperPr(ID, gate);
    assert.equal(pr.ok && pr.number, 1);
  });
});

test("a paper already on main, or a branch that isn't this bundle's, stops before the PR", async () => {
  const onMain = await runExtract({ sandbox: sandbox(), github: new FakeGitHub({ [`${DIR}/paper.md`]: "earlier\n" }) });
  assert.match(onMain.result.summary, /\(paper_exists\)/);
  assert.deepEqual(refsOf(onMain.github), ["main"]);

  const github = newRepo();
  github.refs.set(BRANCH, github.childOf(github.refs.get("main")!, "someone else's commit"));
  const taken = await runExtract({ sandbox: sandbox(), github });
  assert.match(taken.result.summary, /\(branch_exists\)/);
  assert.equal(github.pulls.size, 0);
  assert.deepEqual(refsOf(github), ["main", BRANCH]);
});

test("a retried PR step finds its own branch and PR instead of failing or opening a second, even after main moved", async () => {
  const github = newRepo();
  let tagged = "";
  github.intercept = (method, path, body) => {
    if (method === "POST" && path === "/git/refs" && String(body.ref).startsWith("refs/tags/")) tagged = body.sha;
  };
  const first = await runExtract({ sandbox: sandbox(), github });
  github.intercept = undefined;
  assert.equal(first.result.pr, 1);
  const branchHead = github.refs.get(BRANCH);
  // The run ended and dropped the tag. A retry of the PR step happens inside the run, while the tag still exists.
  github.refs.set(TAG_KEY, tagged);
  await withFakeFetch(github, {}, async () => {
    const gate = await gatePaper(ID);
    assert.ok(gate.ok);
    const again = await openPaperPr(ID, gate);
    assert.equal(again.ok && again.number, 1);
    // main moves on (a night merged) before the retry: the branch still holds this bundle, so it is still ours.
    const night = github.handle("PUT", "https://api.github.com/repos/JustinPerea/paper-desk/contents/nights/2026-12-10.json", {
      branch: "main",
      message: "Night 2026-12-10",
      content: Buffer.from("{}\n").toString("base64"),
    });
    assert.equal(night.status, 201);
    assert.notEqual(github.commits.get(github.refs.get("main")!)!.tree, github.commits.get(branchHead!)!.parents.map((p) => github.commits.get(p)!.tree)[0]);
    const later = await openPaperPr(ID, gate);
    assert.equal(later.ok && later.number, 1);
  });
  assert.equal(github.pulls.size, 1);
  assert.equal(github.refs.get(BRANCH), branchHead, "a retry never moves the branch");
});

test("the stand-in sandbox fails the test on a command not sent through unprivileged() and on any read through its file API", async () => {
  const box = new FakeExtractSandbox();
  const wrapped = unprivileged("rm -rf extract");
  const unwrapped = [
    "rm -rf extract && mkdir -p extract",
    `/usr/bin/setpriv -- /bin/bash -c 'rm -rf extract'`,
    wrapped.replace("--pid ", ""),
    `${unprivileged("true")} ; rm -rf extract`,
    wrapped.replace("printf 0 > /proc/sys/user/max_user_namespaces || exit 120; ", ""),
    wrapped.replace("/usr/bin/timeout -k 5 120 ", ""),
    wrapped.replace(/for f in .*? done; /, ""),
    wrapped.replace(" --ipc", ""),
    wrapped.replace(/--seccomp-filter \S+ /, ""),
    wrapped.replace(" || exit 122", ""),
    // a full-capability command the server runs is still not one the stand-in accepts in its place
    `${NETWORK_PROBE}; rm -rf extract`,
    `${SWEEP_COMMAND}; rm -rf extract`,
    `${INBOX_SEAL}; rm -rf extract`,
  ];
  for (const command of unwrapped) await assert.rejects(box.run({ command }), /not sent through unprivileged/, command);
  await box.readFile({ path: "extract/x" });
  await box.readBinaryFile({ path: "extract/x" });
  assert.deepEqual(box.commands, []);
  assert.equal(box.violations.length, unwrapped.length + 2);
  assert.throws(() => box.dispose(), /used outside unprivileged\(\)/);
  const clean = new FakeExtractSandbox();
  assert.equal((await clean.run({ command: unprivileged("rm -rf extract && mkdir -p extract") })).exitCode, 0);
  clean.dispose();
});
