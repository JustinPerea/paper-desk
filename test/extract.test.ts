import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import * as core from "../agent/lib/extract-core";
import { ARXIV_VERSIONED_ID } from "../agent/lib/extract-flow";
import { isPdfRedirect } from "../agent/lib/extract-io";
import { spawnSync } from "node:child_process";
import { dirname, join } from "node:path";
import { EXTRACT_ENV, PAPER_EXTRACT_BIN, PAPER_JAIL } from "../agent/subagents/extractor/sandbox/sandbox";
import { licenseFromAbsHtml } from "../lib/reader";

/** The rules of a paper extraction (agent/lib/extract-core.ts): licence gate, command, bundle paths, report, tree check, attribution. */

const fixture = (name: string) => readFileSync(new URL(`./fixtures/${name}`, import.meta.url), "utf8");

test("the licence gate allows CC BY 4.0 and CC0 1.0, in http or https, and nothing else", () => {
  const ok = (url: string, name: string) => assert.deepEqual(core.gateLicense(url), { ok: true, url: core.normalizeLicenseUrl(url), name }, url);
  ok("http://creativecommons.org/licenses/by/4.0/", "CC BY 4.0");
  ok("https://creativecommons.org/licenses/by/4.0/", "CC BY 4.0");
  ok("https://creativecommons.org/licenses/by/4.0", "CC BY 4.0");
  ok("https://www.creativecommons.org/licenses/by/4.0/", "CC BY 4.0");
  ok("http://creativecommons.org/publicdomain/zero/1.0/", "CC0 1.0");
  ok("https://creativecommons.org/publicdomain/zero/1.0/", "CC0 1.0");
  assert.equal(core.normalizeLicenseUrl("http://creativecommons.org/licenses/by/4.0/"), "https://creativecommons.org/licenses/by/4.0/");

  const refused = (url: string | null, code: string) => assert.deepEqual(core.gateLicense(url), { ok: false, code }, String(url));
  refused("http://creativecommons.org/licenses/by-sa/4.0/", "license_not_allowed");
  refused("http://creativecommons.org/licenses/by-nc/4.0/", "license_not_allowed");
  refused("http://creativecommons.org/licenses/by-nc-nd/4.0/", "license_not_allowed");
  refused("http://creativecommons.org/licenses/by-nc-sa/4.0/", "license_not_allowed");
  refused("http://arxiv.org/licenses/nonexclusive-distrib/1.0/", "license_not_allowed");
  refused("http://creativecommons.org/licenses/by/3.0/", "license_not_allowed");
  refused("https://creativecommons.org/licenses/by/4.0/legalcode", "license_not_allowed");
  refused("https://creativecommons.org/licenses/by/4.0/?x=1", "license_not_allowed");
  refused("https://creativecommons.org:8443/licenses/by/4.0/", "license_not_allowed");
  refused("https://creativecommons.org.example.com/licenses/by/4.0/", "license_not_allowed");
  refused("ftp://creativecommons.org/licenses/by/4.0/", "license_not_allowed");
  refused("not a url", "license_not_allowed");
  refused(null, "license_missing");
  refused("", "license_missing");
});

test("the gate reads the licence the way arXiv's abs page links it", () => {
  const url = licenseFromAbsHtml(fixture("abs-2611.33791.html"));
  assert.equal(url, "https://creativecommons.org/licenses/by/4.0/");
  assert.equal(core.gateLicense(url).ok, true);
  const swapped = fixture("abs-2611.33791.html").replace("http://creativecommons.org/licenses/by/4.0/", "http://creativecommons.org/licenses/by-nc-nd/4.0/");
  assert.deepEqual(core.gateLicense(licenseFromAbsHtml(swapped)), { ok: false, code: "license_not_allowed" });
});

test("the extractor runs the harness only through paper-jail, with the paths and environment its sandbox template installed", () => {
  const J = "/opt/paper-extract/jail/paper-jail";
  assert.equal(core.PAPER_JAIL, J);
  assert.equal(core.PAPER_JAIL, PAPER_JAIL);
  assert.equal(core.resetCommand, `${J} reset`);
  assert.equal(core.stageCommand("2611.33791v1"), `${J} stage 2611.33791v1`);
  assert.equal(core.extractCommand("2611.33791v1"), `${J} run 2611.33791v1 pdf`);
  // the sandbox runs it under coreutils timeout (TERM at 600 s, KILL 30 s later), with its output sent to a log file,
  // so eve never holds the harness's output in memory
  assert.equal(core.runCommand("2611.33791v1"), `timeout -k 30 600 ${core.extractCommand("2611.33791v1")} > extract/run.log 2>&1`);
  assert.deepEqual(core.TIMED_OUT_EXIT_CODES, [124, 137]);
  assert.equal(core.pdfPath("2611.33791v1"), "extract/2611.33791v1.pdf");
  assert.equal(core.bundleDir("2611.33791v1"), "extract/out/2611.33791v1/out");
  assert.equal(core.checkDir("2611.33791v1"), "extract/out/2611.33791v1/check");
  assert.deepEqual([core.REPORT, core.VERDICT, core.MANIFEST], ["validation_report.md", "verdict.json", "bundle-hashes.json"]);
  // extract-core.ts holds copies so the steps don't import sandbox.ts; these must match the template's.
  assert.equal(core.PAPER_EXTRACT_BIN, PAPER_EXTRACT_BIN);
  assert.deepEqual(core.EXTRACT_ENV, EXTRACT_ENV);
  assert.equal(String(core.ARXIV_VERSIONED_ID), String(ARXIV_VERSIONED_ID));
  for (const id of ["2611.33791v1", "2611.3379v12", "2611.33791v10"]) {
    assert.ok(ARXIV_VERSIONED_ID.test(id), id);
    assert.ok(core.ARXIV_VERSIONED_ID.test(id), id);
  }
  // One spelling per version: no v0 and no leading zeros, so one paper can't land twice under two folder names.
  for (const id of ["2611.33791", "2611.33791v", "2611.33791v0", "2611.33791v01", "2611.33791v0001", "2611.33791v1; rm -rf /", "../2611.33791v1", "2611.33791V1"]) {
    assert.ok(!ARXIV_VERSIONED_ID.test(id), id);
    assert.ok(!core.ARXIV_VERSIONED_ID.test(id), id);
  }
});

test("the listings are cut one byte past their cap, and the page count keeps only pdfinfo's Pages line", () => {
  for (const folder of ["out", "check"] as const)
    assert.equal(core.listingCommand("2611.33791v1", folder), `set -o pipefail; /opt/paper-extract/jail/paper-jail list 2611.33791v1 ${folder} | head -c 262145`);
  assert.equal(
    core.pageCountCommand("2611.33791v1"),
    "set -o pipefail; timeout -k 5 60 /opt/paper-extract/jail/paper-jail pages 2611.33791v1 2>/dev/null | grep '^Pages:' | head -c 256",
  );
  assert.equal(core.parsePageCount("Pages:          28\n"), 28);
  assert.equal(core.parsePageCount("Pages: 150"), 150);
  // Anything but one Pages line with a positive count is unreadable: two lines (a title can't add one), none, zero.
  for (const out of ["", "Pages: 0\n", "Pages: 12\nPages: 1\n", "Pages: -3\n", "Pages: 3 x\n", "Title: Pages: 4\n"]) assert.equal(core.parsePageCount(out), null, JSON.stringify(out));
  assert.equal(core.MAX_PAGES, 150);
});

/** paper-jail takes the same ids as the server: one it refuses exits 2 before it touches anything. */
test("paper-jail and the server accept the same arXiv ids", () => {
  const jail = join(dirname(new URL(import.meta.url).pathname), "../agent/subagents/extractor/sandbox/workspace/paper_jail/paper-jail");
  for (const id of ["2611.33791v1", "2611.3379v12", "2611.33791v10", "2611.33791", "2611.33791v0", "2611.33791v01", "2611.33791V1", "../2611.33791v1", "2611.33791v1;id", "2611.33791v1\n", " 2611.33791v1"]) {
    // `pages` refuses an unstaged paper with exit 1, after its argument check and before anything else
    const r = spawnSync("bash", [jail, "pages", id], { encoding: "utf8", env: { PATH: "/usr/bin:/bin" } });
    assert.equal(r.status, core.ARXIV_VERSIONED_ID.test(id) ? 1 : 2, `${JSON.stringify(id)}: ${r.stderr}`);
  }
});

/** listing.py's output, as test/paper-jail.test.ts pins it, and every other shape refused. */
test("the server reads paper-jail's listing JSON and nothing else", () => {
  const good = '{"ok": true, "entries": [{"path": "parts", "type": "d", "bytes": 0}, {"path": "parts/01.md", "type": "f", "bytes": 1}]}';
  assert.deepEqual(core.parseListing(good), [
    { path: "parts", type: "d", bytes: 0 },
    { path: "parts/01.md", type: "f", bytes: 1 },
  ]);
  assert.deepEqual(core.parseListing('{"ok": true, "entries": []}'), []);
  for (const bad of [
    '{"ok": false, "refused": "x: not a regular file"}',
    '{"ok": true}',
    '{"ok": true, "entries": {}}',
    '{"ok": true, "entries": [{"path": "a", "type": "x", "bytes": 0}]}',
    '{"ok": true, "entries": [{"path": "a", "type": "f", "bytes": -1}]}',
    '{"ok": true, "entries": [{"path": "a", "type": "f", "bytes": 1.5}]}',
    '{"ok": true, "entries": [{"path": "a", "type": "d", "bytes": 4}]}',
    '{"ok": true, "entries": [{"path": "", "type": "f", "bytes": 0}]}',
    '{"ok": true, "entries": [{"path": "a", "type": "f", "bytes": 0, "sha256": "x"}]}',
    '{"ok": true, "entries": [{"path": "a", "type": "f", "bytes": 0}, {"path": "a", "type": "f", "bytes": 0}]}',
    '{"ok": true, "entries": [null]}',
    '{"ok": true, "entries": [',
    "[]",
  ])
    assert.equal(core.parseListing(bad), null, bad);
});

test("the server reads the validate stage's hashes in one shape: out/'s files, and its own report and verdict", () => {
  const h = { bytes: 3, sha256: "a".repeat(64) };
  const good = { ok: true, out: { "paper.md": h }, check: { "validation_report.md": h, "verdict.json": h } };
  const m = core.parseManifest(JSON.stringify(good))!;
  assert.deepEqual([...m.out], [["paper.md", h]]);
  assert.deepEqual([...m.check.keys()].sort(), ["validation_report.md", "verdict.json"]);
  for (const [name, bad] of [
    ["a refusal", { ok: false, refused: "x" }],
    ["another key", { ...good, extra: 1 }],
    ["no verdict", { ...good, check: { "validation_report.md": h } }],
    ["another check file", { ...good, check: { ...good.check, "x.md": h } }],
    ["a short hash", { ...good, out: { "paper.md": { bytes: 3, sha256: "a".repeat(63) } } }],
    ["an upper-case hash", { ...good, out: { "paper.md": { bytes: 3, sha256: "A".repeat(64) } } }],
    ["a negative size", { ...good, out: { "paper.md": { bytes: -1, sha256: "a".repeat(64) } } }],
    ["another key in an entry", { ...good, out: { "paper.md": { ...h, mode: 1 } } }],
    ["out as a list", { ...good, out: [] }],
  ] as const)
    assert.equal(core.parseManifest(JSON.stringify(bad)), null, name);
  assert.equal(core.parseManifest("{"), null);
});

test("a report under out/ is refused: the bundle's report comes only from the validate stage's folder", () => {
  assert.equal(core.classifyOutPath("validation_report.md"), "reject");
  assert.equal(core.classifyBundlePath("validation_report.md"), "keep");
  for (const p of ["paper.md", "parts/01.md", "figures/fig1.png"]) assert.equal(core.classifyOutPath(p), core.classifyBundlePath(p), p);
});

test("a PDF redirect may only go to this paper's own /pdf/ path on arxiv.org", () => {
  const ok = (u: string) => isPdfRedirect(new URL(u), "2611.33791v1");
  assert.ok(ok("https://arxiv.org/pdf/2611.33791v1"));
  assert.ok(ok("https://arxiv.org/pdf/2611.33791v1.pdf"));
  for (const u of [
    "https://arxiv.org/pdf/2611.33791v2",
    "https://arxiv.org/pdf/2611.00001v1",
    "https://arxiv.org/pdf/2611.33791v1/",
    "https://arxiv.org/abs/2611.33791v1",
    "https://arxiv.org/pdf/2611.33791v1?x=1",
    "https://arxiv.org/pdf/2611.33791v1#p2",
    "http://arxiv.org/pdf/2611.33791v1",
    "https://export.arxiv.org/pdf/2611.33791v1",
    "https://user@arxiv.org/pdf/2611.33791v1",
  ])
    assert.ok(!ok(u), u);
});

test("a bundle's tag is named from the id and the PDF hash; cleanup lists one paper's tags or every paper's", () => {
  const sha = "a".repeat(64);
  assert.equal(core.bundleTag("2611.33791v1", sha), `extract-bundle/2611.33791v1/${sha}`);
  assert.throws(() => core.bundleTag("2611.33791v01", sha));
  assert.throws(() => core.bundleTag("2611.33791v1", "abc"));
  assert.ok(core.isBundleTagFor(`refs/tags/extract-bundle/2611.33791v1/${sha}`, "2611.33791v1"));
  // matching-refs is a string prefix match: v1's prefix also finds v10's tags, which cleanup must leave alone.
  assert.ok(!core.isBundleTagFor(`refs/tags/extract-bundle/2611.33791v10/${sha}`, "2611.33791v1"));
  assert.ok(!core.isBundleTagFor(`refs/tags/extract-bundle/2611.33791v1/${sha}/x`, "2611.33791v1"));
  assert.ok(!core.isBundleTagFor(`refs/heads/extract-bundle/2611.33791v1/${sha}`, "2611.33791v1"));
  // The listing prefix ends in a slash, so GitHub doesn't list v10's tags under v1 in the first place.
  assert.equal(core.bundleTagListPrefix("2611.33791v1"), "tags/extract-bundle/2611.33791v1/");
  assert.equal(core.bundleTagListPrefix(), "tags/extract-bundle/");
  assert.throws(() => core.bundleTagListPrefix("2611.33791"));
  // The end-of-run sweep takes a bundle tag of any paper, and only one of the shape uploadBundle writes.
  for (const id of ["2611.33791v1", "2611.33791v10", "2611.27106v2"]) assert.ok(core.isBundleTag(`refs/tags/extract-bundle/${id}/${sha}`), id);
  for (const ref of [
    `refs/tags/extract-bundle/2611.33791/${sha}`,
    `refs/tags/extract-bundle/2611.33791v01/${sha}`,
    `refs/tags/extract-bundle/2611.33791v1/${"A".repeat(64)}`,
    `refs/tags/extract-bundle/2611.33791v1/${sha}/x`,
    `refs/tags/extract-bundle/${sha}`,
    `refs/tags/v1.0`,
    `refs/heads/extract-bundle/2611.33791v1/${sha}`,
  ])
    assert.ok(!core.isBundleTag(ref), ref);
});

test("hidden text is counted per file: control characters but tab, newline and CRLF; format characters; HTML comments", () => {
  assert.deepEqual(core.hiddenTextCounts("plain text\twith a tab\n"), { control: 0, format: 0, html_comments: 0 });
  // The harness writes its CSVs with CRLF line endings; those are newlines, not control characters.
  assert.deepEqual(core.hiddenTextCounts("a,b\r\n1,2\r\n"), { control: 0, format: 0, html_comments: 0 });
  assert.deepEqual(core.hiddenTextCounts("bell\u0007 lone\r null\u0000 del\u007f"), { control: 4, format: 0, html_comments: 0 });
  assert.deepEqual(core.hiddenTextCounts("zero\u200bwidth \u202eevil\u202c soft\u00adhyphen \ufeff"), { control: 0, format: 5, html_comments: 0 });
  assert.deepEqual(core.hiddenTextCounts("a <!-- hidden --> b <!--x-->"), { control: 0, format: 0, html_comments: 2 });
  // A byte-order mark at the start of a file is a format character too, when the decoder keeps it.
  const bom = new Uint8Array([0xef, 0xbb, 0xbf, ...new TextEncoder().encode("text\n")]);
  assert.deepEqual(core.hiddenTextCounts(new TextDecoder("utf-8", { ignoreBOM: true }).decode(bom)), { control: 0, format: 1, html_comments: 0 });
  assert.deepEqual(core.hiddenTextCounts(new TextDecoder().decode(bom)), { control: 0, format: 0, html_comments: 0 }, "the default decoder drops it");
});

test("a bundle keeps the harness's text and data files, leaves out the PNG crops and refuses anything else", () => {
  for (const p of ["paper.md", "paper.slim.md", "index.json", "equations.json", "references.json", "validation_report.md", "parts/table04.md", "parts/references.md", "tables/table01.csv", "tables/table01.json", "figures/figure2.json"])
    assert.equal(core.classifyBundlePath(p), "keep", p);
  for (const p of ["figures/figure1.png", "equations/eq3.png"]) assert.equal(core.classifyBundlePath(p), "crop", p);
  for (const p of ["extraction.json", "code/run.py", "figures/figure1.svg", "parts/a/b.md", "parts/../x.md", "../paper.md", "/paper.md", "parts/.hidden.md", "tables/t.csv\nx", "README.md", "parts/x.md.sh"])
    assert.equal(core.classifyBundlePath(p), "reject", JSON.stringify(p));
});

test("an empty table part is only fences and whitespace", () => {
  assert.equal(core.isEmptyPart("```text\n\n```\n"), true);
  assert.equal(core.isEmptyPart("\n"), true);
  assert.equal(core.isEmptyPart("```text\na | b\n```\n"), false);
  assert.equal(core.isEmptyPart("**Table 1.** Results\n"), false);
});

test("the report parser reads the verdict and the two shares", () => {
  const report = "# Validation\n\n**Verdict: PASS**\n\n- Exact 8-gram coverage (strictest view): **99.75%**\n- Accounted for: **100.00%**\n";
  assert.deepEqual(core.parseReport(report), { verdict: "PASS", accounted: 100, exact: 99.75 });
  assert.deepEqual(core.parseReport("**Verdict: FAIL** (failures: unaccounted text)"), { verdict: "FAIL", accounted: null, exact: null });
  assert.deepEqual(core.parseReport("no verdict here"), { verdict: null, accounted: null, exact: null });
});

test("the root's tree check takes only allowed plain files within the caps, with every required file", () => {
  const sha = "a".repeat(40);
  const blob = (path: string, size = 10) => ({ path, type: "blob", mode: "100644", sha, size });
  const good = [
    ...["paper.md", "paper.slim.md", "index.json", "validation_report.md", "extraction.json", "parts/table04.md"].map((p) => blob(p)),
    { path: "parts", type: "tree", mode: "040000", sha },
  ];
  assert.deepEqual(core.checkBundleTree(good, false).problems, []);
  assert.equal(core.checkBundleTree(good, false).blobs.length, 6);
  const problems = (entries: core.TreeEntry[], truncated = false) => core.checkBundleTree(entries, truncated).problems;
  assert.deepEqual(problems(good, true), ["tree_truncated"]);
  assert.deepEqual(problems([...good, blob("evil.sh")]), ["path_not_allowed"]);
  assert.deepEqual(problems([...good, blob("figures/figure1.png")]), ["path_not_allowed"]);
  assert.deepEqual(problems([...good, { ...blob("parts/x.md"), mode: "100755" }]), ["entry_not_a_file"]);
  assert.deepEqual(problems([...good, { ...blob("parts/x.md"), mode: "120000" }]), ["entry_not_a_file"]);
  assert.deepEqual(problems([...good, { path: "code", type: "tree", mode: "040000", sha }]), ["dir_not_allowed"]);
  assert.deepEqual(problems([...good, blob("parts/big.md", core.MAX_FILE_BYTES + 1)]), ["file_too_large"]);
  assert.deepEqual(problems(good.filter((e) => e.path !== "extraction.json")), ["required_file_missing"]);
  const many = Array.from({ length: core.MAX_FILES }, (_, i) => blob(`parts/p${i}.md`));
  assert.deepEqual(problems([...good, ...many]), ["too_many_files"]);
  const heavy = Array.from({ length: 6 }, (_, i) => blob(`parts/h${i}.md`, core.MAX_FILE_BYTES));
  assert.deepEqual(problems([...good, ...heavy]), ["bundle_too_large"]);
});

test("the attribution names the source, licence and PDF hash, and carries the abs page's names only as plain text", () => {
  const md = core.attributionMarkdown({
    arxivId: "2611.33791v1",
    title: "A <b>title</b> with [a link](https://evil.example) and `code`",
    authors: ["Ada Lovelace", "Alan *Turing*", "\u202eevil\u202c Name"],
    license: { url: "https://creativecommons.org/licenses/by/4.0/", name: "CC BY 4.0" },
    pdfSha256: "f".repeat(64),
    pdfBytes: 1234,
    paperDeskCommit: "c".repeat(40),
    verdict: "PASS",
    accounted: 100,
    exact: 99.75,
    emptyParts: ["parts/table04.md"],
    omittedCrops: 7,
    hiddenText: [
      { path: "paper.md", control: 0, format: 2, html_comments: 1 },
      { path: "tables/table01.csv", control: 1, format: 0, html_comments: 0 },
    ],
  });
  assert.match(md, /^# 2611\.33791v1: attribution$/m);
  assert.match(md, /^- arXiv: https:\/\/arxiv\.org\/abs\/2611\.33791v1$/m);
  assert.match(md, /^- Licence: CC BY 4\.0, https:\/\/creativecommons\.org\/licenses\/by\/4\.0\/$/m);
  assert.match(md, new RegExp(`SHA-256 \`${"f".repeat(64)}\``));
  assert.match(md, /paper-extract \(commit 2428939/);
  assert.match(md, /converted from its PDF and annotated/);
  assert.match(md, /`parts\/table04\.md`/);
  assert.match(md, /7 left out/);
  // The abs page's text arrives without markup, links, code spans or bidi controls.
  assert.doesNotMatch(md, /<b>|evil\.example|\u202e|\u202c/);
  assert.match(md, /- Title: A title with a link and \\`code\\`/);
  // Markdown characters are escaped, so they show as typed instead of formatting.
  assert.match(md, /Alan \\\*Turing\\\*/);
  // Text a rendered view doesn't show is listed per file, with only the non-zero counts.
  assert.match(md, /^## Text a rendered view doesn't show$/m);
  assert.match(md, /^- `paper\.md`: 2 format characters, 1 HTML comment$/m);
  assert.match(md, /^- `tables\/table01\.csv`: 1 control character$/m);
  const clean = core.attributionMarkdown({
    arxivId: "2611.33791v1",
    title: "T",
    authors: [],
    license: { url: "https://creativecommons.org/licenses/by/4.0/", name: "CC BY 4.0" },
    pdfSha256: "f".repeat(64),
    pdfBytes: 1,
    paperDeskCommit: null,
    verdict: "PASS",
    accounted: 100,
    exact: 99,
    emptyParts: [],
    omittedCrops: 0,
    hiddenText: [],
  });
  assert.match(clean, /No file has control characters other than tab and newline/);
});
