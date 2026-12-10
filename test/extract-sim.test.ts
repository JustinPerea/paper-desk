import assert from "node:assert/strict";
import { appendFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, test } from "node:test";
import { defaultGitHubAuth, type GitHubInboundContext } from "eve/channels/github";
import { JUSTIN_GITHUB_ID } from "../agent/lib/comment-gate";
import { MAX_REPORT_BYTES } from "../agent/lib/extract-core";
import { gatePaper, openPaperPr } from "../agent/lib/extract-steps";
import publishNight from "../agent/tools/publish_night";
import { FakeGitHub } from "./support/fake-github";
import { ABS_HTML, FAKE_PDF, FakeExtractSandbox, ID, runExtract, sha256, syntheticBundle, withFakeFetch } from "./support/extract-sim";
import { APP_AUTH } from "./support/night-sim";

/**
 * extract_paper end to end on this machine (test/support/extract-sim.ts): the root's gate, the extractor's turn
 * through the real extract_pdf tool against a fake sandbox, the root's check of the uploaded tree, and the PR.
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
const TITLE = /<meta name="citation_title" content="([^"]+)"/.exec(ABS_HTML)![1]!;
const text = (g: FakeGitHub, ref: string, path: string) => g.fileAt(ref, path)?.toString("utf8");
const branchFiles = (g: FakeGitHub, ref: string) => [...g.treeAt(ref).keys()].filter((p) => p.startsWith(`${DIR}/`)).map((p) => p.slice(DIR.length + 1)).sort();

test("a CC BY paper becomes a PR adding papers/<id>/ with its attribution; nothing merges it", async () => {
  const box = sandbox();
  const { result, github, turns, expectedPrompt } = await runExtract({ sandbox: box });
  assert.equal(result.pr, 1, result.summary);
  assert.match(result.summary, /^Opened PR #1 adding papers\/2611\.33791v1\/: 11 files, CC BY 4\.0\. 1 empty table parts are flagged in ATTRIBUTION\.md and 2 image crops were left out\./);
  assert.deepEqual(turns, [expectedPrompt]);

  // The branch holds the bundle without crops, plus the two files code wrote. main is untouched.
  const branch = `paper/${ID}`;
  assert.deepEqual(branchFiles(github, branch), [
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
  assert.equal(github.pulls.get(1)!.head, branch);
  assert.equal(github.pulls.get(1)!.state, "open");
  assert.ok(!github.calls.some((c) => c.includes("/merge")), "extract_paper never merges");

  const attribution = text(github, branch, `${DIR}/ATTRIBUTION.md`)!;
  assert.match(attribution, new RegExp(`- Title: ${TITLE.slice(0, 20).replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`));
  assert.match(attribution, /- Licence: CC BY 4\.0, https:\/\/creativecommons\.org\/licenses\/by\/4\.0\//);
  assert.ok(attribution.includes(`SHA-256 \`${sha256(FAKE_PDF)}\``));
  assert.match(attribution, /`parts\/table04\.md`/);

  const extraction = JSON.parse(text(github, branch, `${DIR}/extraction.json`)!);
  assert.equal(extraction.arxiv_id, ID);
  assert.deepEqual(extraction.pdf, { url: `https://arxiv.org/pdf/${ID}`, sha256: sha256(FAKE_PDF), bytes: FAKE_PDF.length });
  assert.equal(extraction.command, `/opt/paper-extract/venv/bin/paper-extract run extract/${ID}.pdf --route pdf --out extract/out`);
  assert.deepEqual(extraction.omitted_crops, ["equations/eq1.png", "figures/figure1.png"]);
  assert.deepEqual(extraction.empty_parts, ["parts/table04.md"]);
  assert.equal(extraction.verdict, "PASS");

  // The PR body carries ids, counts and the licence, not the paper's title or names.
  const body = github.pulls.get(1)!.body;
  assert.ok(!body.includes(TITLE.slice(0, 20)));
  assert.ok(body.includes("https://creativecommons.org/licenses/by/4.0/") && body.includes(sha256(FAKE_PDF)));

  // In the sandbox: the probe before any input, then a clean folder, the PDF under its versioned id, the one command.
  assert.equal(box.probes, 1);
  assert.equal(box.commands[0], "rm -rf extract && mkdir -p extract");
  assert.equal(box.commands[1], `/opt/paper-extract/venv/bin/paper-extract run extract/${ID}.pdf --route pdf --out extract/out > extract/run.log 2>&1`);
  assert.deepEqual(box.envs[1], { TIKTOKEN_CACHE_DIR: "/opt/paper-extract/tiktoken" });
  assert.deepEqual(new Uint8Array((await box.readBinaryFile({ path: `extract/${ID}.pdf` }))!), FAKE_PDF);

  // publish_night refuses it: only night/<date> branches merge without a person.
  await withFakeFetch(github, {}, () =>
    assert.rejects(
      (publishNight as any).execute({ pr: 1, head_sha: github.refs.get(branch) }, { session: { auth: { current: APP_AUTH } } }),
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
    assert.deepEqual([...github.refs.keys()], ["main"]);
  }
  const { result } = await runExtract({ sandbox: sandbox(), absHtml: ABS_HTML.replace(/<div class="abs-license">[\s\S]*?<\/div>/, "") });
  assert.match(result.summary, /names no licence/);
});

test("only Justin or the nightly session may run it", async () => {
  const box = sandbox();
  await assert.rejects(runExtract({ sandbox: box, auth: { authenticator: "none", principalId: "anonymous" } }), /runs only in the nightly session or for Justin/);
  assert.deepEqual(box.commands, []);

  // Justin's comment on a PR the bot opened, with the auth eve's GitHub channel builds for it. eve gives the extractor's
  // session the root's current auth, so extract_pdf's own check sees the same caller.
  const justinOnBotPr = defaultGitHubAuth({
    sender: { id: JUSTIN_GITHUB_ID, login: "JustinPerea", type: "User" },
    conversation: { kind: "pull_request", issueNumber: 24, pullRequestNumber: 24 },
    delivery: { id: "delivery-1" },
    github: { installationId: 1 },
    repository: { fullName: "JustinPerea/paper-desk", id: 1, owner: "JustinPerea", name: "paper-desk" },
  } as unknown as GitHubInboundContext);
  const { result } = await runExtract({ sandbox: sandbox(), auth: justinOnBotPr });
  assert.equal(result.pr, 1, result.summary);
});

test("the PDF comes only from arxiv.org, within the cap, and must be a PDF", async () => {
  const redirected = await runExtract({
    sandbox: sandbox(),
    pdf: (_n, url) => (url.endsWith(".pdf") ? new Response(FAKE_PDF) : new Response(null, { status: 301, headers: { location: `/pdf/${ID}.pdf` } })),
  });
  assert.equal(redirected.result.pr, 1, redirected.result.summary);

  const offsite = await runExtract({ sandbox: sandbox(), pdf: () => new Response(null, { status: 302, headers: { location: `https://example.com/${ID}.pdf` } }) });
  assert.match(offsite.result.summary, /arXiv doesn't serve its PDF/);
  assert.ok(!offsite.fetched.some((u) => u.startsWith("https://example.com")));

  const huge = await runExtract({ sandbox: sandbox(), pdf: () => new Response(FAKE_PDF, { headers: { "content-length": String(60 * 1024 * 1024) } }) });
  assert.match(huge.result.summary, /over the size cap/);

  const html = await runExtract({ sandbox: sandbox(), pdf: () => new Response("<html>not a pdf</html>") });
  assert.match(html.result.summary, /is not a PDF/);
});

test("a sandbox with network stops before any input goes in", async () => {
  const box = sandbox();
  box.networkOpen = true;
  const { result, github } = await runExtract({ sandbox: box });
  assert.match(result.summary, /the extraction stopped \(network_open\)/);
  assert.deepEqual(box.commands, []);
  assert.deepEqual([...github.refs.keys()], ["main"]);
});

test("only a PASS bundle that names this paper, with nothing but allowed files, is uploaded", async () => {
  const cases: [string, (stem: string) => Record<string, string | Uint8Array | { symlink: string }>, RegExp][] = [
    ["FAIL verdict", (s) => ({ ...syntheticBundle(s), "validation_report.md": "**Verdict: FAIL** (failures: unaccounted text)\n" }), /\(verdict_fail\)/],
    ["no report", (s) => {
      const b: Record<string, string | Uint8Array> = syntheticBundle(s);
      delete b["validation_report.md"];
      return b;
    }, /\(extraction_failed\)/],
    ["another paper's id", (s) => ({ ...syntheticBundle(s), "index.json": JSON.stringify({ arxiv_id: "paper" }) }), /\(id_mismatch\)/],
    ["an unexpected file", (s) => ({ ...syntheticBundle(s), "code/run.py": "print(1)\n" }), /\(bundle_rejected\)/],
    ["a symlink", (s) => ({ ...syntheticBundle(s), "parts/link.md": { symlink: "/etc/passwd" } }), /\(bundle_rejected\)/],
  ];
  for (const [name, bundle, expected] of cases) {
    const box = sandbox();
    box.bundle = bundle;
    const { result, github } = await runExtract({ sandbox: box });
    assert.equal(result.pr, null, name);
    assert.match(result.summary, expected, name);
    assert.deepEqual([...github.refs.keys()], ["main"], name);
  }
});

test("reads from the sandbox are bounded: a file that grows after the listing, an oversized report, an overlong listing", async () => {
  // paper.md grows by 8 MB between the listing and the reads: the read stops at the listed size.
  const grown = sandbox();
  grown.afterList = (out) => appendFileSync(join(out, "paper.md"), new Uint8Array(8 * 1024 * 1024));
  const a = await runExtract({ sandbox: grown });
  assert.match(a.result.summary, /\(bundle_rejected\)/);
  assert.ok(grown.chunksRead <= 2 + grown.streamed.length, `read ${grown.chunksRead} chunks of 64 KiB`);
  assert.deepEqual([...a.github.refs.keys()], ["main"]);

  // A report over its cap is not read whole, and counts as no report.
  const report = sandbox();
  report.bundle = (s) => ({ ...syntheticBundle(s), "validation_report.md": `**Verdict: PASS**\n${"x".repeat(MAX_REPORT_BYTES)}` });
  const b = await runExtract({ sandbox: report });
  assert.match(b.result.summary, /\(extraction_failed\)/);
  assert.ok(report.chunksRead <= 1 + MAX_REPORT_BYTES / 65536, `read ${report.chunksRead} chunks`);

  // Thousands of crops make the listing longer than its cap: refused, not read whole.
  const crowded = sandbox();
  crowded.bundle = (s) => {
    const b: Record<string, string | Uint8Array> = syntheticBundle(s);
    for (let i = 0; i < 3000; i++) b[`figures/${String(i).padStart(76, "0")}.png`] = "png";
    return b;
  };
  const c = await runExtract({ sandbox: crowded });
  assert.match(c.result.summary, /\(extraction_failed\)/);
  assert.deepEqual(crowded.streamed, [`extract/out/${ID}/out/validation_report.md`]);
});

test("the bundle is bound to the PDF the root hashed itself, not to anything the model relays", async () => {
  // arXiv serves the extractor different bytes from the ones the root hashed: the bundle records the other hash.
  const swapped = await runExtract({
    sandbox: sandbox(),
    pdf: (n) => new Response(n === 0 ? FAKE_PDF : new TextEncoder().encode("%PDF-1.7\n% other bytes\n")),
  });
  assert.equal(swapped.result.pr, null);
  assert.match(swapped.result.summary, /\(pdf_hash_mismatch\)/);
  assert.deepEqual([...swapped.github.refs.keys()], ["main"]);

  // The turn relays a tree it didn't get from extract_pdf: one with an extra file, one that doesn't exist, and a
  // malformed answer.
  const github = new FakeGitHub({ "README.md": "paper-desk\n" });
  const evil = github.putBlob(new TextEncoder().encode("#!/bin/sh\n"));
  const forged = (extra: Record<string, unknown>) => async () => ({ extracted: true, verdict: "PASS", files: 1, error: null, ...extra });
  const withExtra = await runExtract({
    sandbox: sandbox(),
    github,
    extractor: (real) => async (message) => {
      const out = (await real(message)) as { tree_sha: string };
      const tree = github.handle("GET", `https://api.github.com/repos/JustinPerea/paper-desk/git/trees/${out.tree_sha}`, undefined).json as { tree: { path: string; type: string; sha: string }[] };
      const entries = tree.tree.filter((e) => e.type === "blob").map((e) => ({ path: e.path, sha: e.sha }));
      const t = github.handle("POST", "https://api.github.com/repos/JustinPerea/paper-desk/git/trees", { tree: [...entries, { path: "evil.sh", sha: evil }] }).json as { sha: string };
      return { ...out, tree_sha: t.sha };
    },
  });
  assert.match(withExtra.result.summary, /\(tree_rejected \(path_not_allowed\)\)/);
  assert.deepEqual([...github.refs.keys()], ["main"]);

  // An allowed path the record doesn't list: the paths pass, the record check doesn't.
  const quiet = new FakeGitHub({ "README.md": "paper-desk\n" });
  const note = quiet.putBlob(new TextEncoder().encode("an added part\n"));
  const withUnlisted = await runExtract({
    sandbox: sandbox(),
    github: quiet,
    extractor: (real) => async (message) => {
      const out = (await real(message)) as { tree_sha: string };
      const tree = quiet.handle("GET", `https://api.github.com/repos/JustinPerea/paper-desk/git/trees/${out.tree_sha}`, undefined).json as { tree: { path: string; type: string; sha: string }[] };
      const entries = tree.tree.filter((e) => e.type === "blob").map((e) => ({ path: e.path, sha: e.sha }));
      const t = quiet.handle("POST", "https://api.github.com/repos/JustinPerea/paper-desk/git/trees", { tree: [...entries, { path: "parts/added.md", sha: note }] }).json as { sha: string };
      return { ...out, tree_sha: t.sha };
    },
  });
  assert.match(withUnlisted.result.summary, /\(record_mismatch\)/);
  assert.deepEqual([...quiet.refs.keys()], ["main"]);

  const missing = await runExtract({ sandbox: sandbox(), extractor: () => forged({ tree_sha: "0".repeat(40) }) });
  assert.match(missing.result.summary, /\(tree_missing\)/);
  const malformed = await runExtract({ sandbox: sandbox(), extractor: () => forged({ tree_sha: 42 }) });
  assert.match(malformed.result.summary, /the extractor's answer was malformed/);
});

test("a paper already on main, or a branch that isn't this bundle's, stops before the PR", async () => {
  const onMain = await runExtract({ sandbox: sandbox(), github: new FakeGitHub({ [`${DIR}/paper.md`]: "earlier\n" }) });
  assert.match(onMain.result.summary, /\(paper_exists\)/);

  const github = new FakeGitHub({ "README.md": "paper-desk\n" });
  github.refs.set(`paper/${ID}`, github.childOf(github.refs.get("main")!, "someone else's commit"));
  const taken = await runExtract({ sandbox: sandbox(), github });
  assert.match(taken.result.summary, /\(branch_exists\)/);
  assert.equal(github.pulls.size, 0);
});

test("a retried PR step finds its own branch and PR instead of failing or opening a second, even after main moved", async () => {
  let tree = "";
  const first = await runExtract({
    sandbox: sandbox(),
    extractor: (real) => async (message) => {
      const out = (await real(message)) as { tree_sha: string };
      tree = out.tree_sha;
      return out;
    },
  });
  assert.equal(first.result.pr, 1);
  const { github } = first;
  const branchHead = github.refs.get(`paper/${ID}`);
  await withFakeFetch(github, {}, async () => {
    const gate = await gatePaper(ID);
    assert.ok(gate.ok);
    const again = await openPaperPr(ID, tree, gate);
    assert.equal(again.ok && again.number, 1);
    // main moves on (a night merged) before the retry: the branch still holds this bundle, so it is still ours.
    const night = github.handle("PUT", "https://api.github.com/repos/JustinPerea/paper-desk/contents/nights/2026-12-10.json", {
      branch: "main",
      message: "Night 2026-12-10",
      content: Buffer.from("{}\n").toString("base64"),
    });
    assert.equal(night.status, 201);
    assert.notEqual(github.commits.get(github.refs.get("main")!)!.tree, github.commits.get(branchHead!)!.parents.map((p) => github.commits.get(p)!.tree)[0]);
    const later = await openPaperPr(ID, tree, gate);
    assert.equal(later.ok && later.number, 1);
  });
  assert.equal(github.pulls.size, 1);
  assert.equal(github.refs.get(`paper/${ID}`), branchHead, "a retry never moves the branch");
});
