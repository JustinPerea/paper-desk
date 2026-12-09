import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import * as core from "../agent/lib/extract-core";
import { ARXIV_VERSIONED_ID } from "../agent/lib/extract-flow";
import { EXTRACT_ENV, PAPER_EXTRACT_BIN } from "../agent/subagents/extractor/sandbox/sandbox";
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

test("the extractor runs exactly one command, with the paths and environment its sandbox template installed", () => {
  assert.equal(
    core.extractCommand("2611.33791v1"),
    "/opt/paper-extract/venv/bin/paper-extract run extract/2611.33791v1.pdf --route pdf --out extract/out",
  );
  // the sandbox runs it with its output sent to a log file, so eve never holds the harness's output in memory
  assert.equal(core.runCommand("2611.33791v1"), `${core.extractCommand("2611.33791v1")} > extract/run.log 2>&1`);
  assert.equal(core.bundleDir("2611.33791v1"), "extract/out/2611.33791v1/out");
  // extract-core.ts holds copies so the steps don't import sandbox.ts; these must match the template's.
  assert.equal(core.PAPER_EXTRACT_BIN, PAPER_EXTRACT_BIN);
  assert.deepEqual(core.EXTRACT_ENV, EXTRACT_ENV);
  assert.equal(String(core.ARXIV_VERSIONED_ID), String(ARXIV_VERSIONED_ID));
  for (const id of ["2611.33791v1", "2611.3379v12"]) assert.ok(ARXIV_VERSIONED_ID.test(id), id);
  for (const id of ["2611.33791", "2611.33791v", "2611.33791v1; rm -rf /", "../2611.33791v1", "2611.33791V1"]) assert.ok(!ARXIV_VERSIONED_ID.test(id), id);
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
});
