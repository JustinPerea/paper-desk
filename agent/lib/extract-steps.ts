import type { WorkflowStepToolContext } from "eve/tools";
import { FatalError } from "eve/workflow";
import { requireJustin } from "./caller";
import * as core from "./extract-core";
import type { ExtractResult, PaperGate } from "./extract-flow";
import { fetchArxivPdf, pdfUrl, readAbs } from "./extract-io";
import { gh, GitHubError, OWNER, REPO, repoPath } from "./github";
import { NETWORK_PROBE } from "./video-config";
import { blobBytes, createBlob, sha256 } from "./video-io";

/**
 * The "use step" functions of a paper extraction: four for the root's extract_paper (the caller check, the gate, the
 * PR and the bundle tag's removal), and three for the extractor's extract_pdf, which run against the extractor's own
 * sandbox. Steps return codes, hashes, counts and the abs page's names; the PDF's and the bundle's bytes never enter
 * workflow history.
 */

type ExtractError = NonNullable<ExtractResult["error"]>;
type Sandbox = Awaited<ReturnType<WorkflowStepToolContext["getSandbox"]>>;

/**
 * A sandbox file read as a stream that stops once it passes `max` bytes, so a file that grew after it was listed
 * never sits whole in this server's memory. Null when the file is missing; "too_large" past the cap.
 */
async function readBounded(sandbox: Sandbox, path: string, max: number): Promise<Uint8Array | null | "too_large"> {
  const stream = await sandbox.readFile({ path });
  if (!stream) return null;
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > max) {
        await reader.cancel().catch(() => {});
        return "too_large";
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const c of chunks) {
    bytes.set(c, offset);
    offset += c.byteLength;
  }
  return bytes;
}

function requireId(id: string): void {
  if (!core.ARXIV_VERSIONED_ID.test(id)) throw new FatalError("a paper extraction takes a versioned arXiv id");
}

/**
 * extract_paper's first step. Extraction is started by hand, so only Justin's GitHub comment passes, not the nightly
 * schedule. A refused caller gets a FatalError, so eve doesn't retry the step.
 */
export async function checkExtractRunner(auth: unknown): Promise<void> {
  "use step";
  try {
    requireJustin(auth as Parameters<typeof requireJustin>[0], "extract_paper");
  } catch {
    throw new FatalError("extract_paper runs only for Justin");
  }
}

/**
 * The root's own reads before any model turn: the abs page of exactly this version (licence, title, authors) and the
 * PDF's SHA-256, which the bundle must later record. Only CC BY 4.0 and CC0 1.0 go on.
 */
export async function gatePaper(id: string): Promise<PaperGate> {
  "use step";
  requireId(id);
  const abs = await readAbs(id);
  if (!abs) return { ok: false, code: "abs_unavailable" };
  const license = core.gateLicense(abs.license);
  if (!license.ok) return { ok: false, code: license.code };
  const pdf = await fetchArxivPdf(id);
  if (!pdf.ok) return { ok: false, code: pdf.code };
  return {
    ok: true,
    license: { url: license.url, name: license.name },
    title: abs.title,
    authors: abs.authors,
    pdf_sha256: pdf.sha256,
    pdf_bytes: pdf.bytes.length,
  };
}

/**
 * extract_pdf's first step. Checks the caller, runs the network probe in the sandbox before any input goes in, checks
 * the licence again (the id reached this tool through a model turn), fetches the PDF here on the eve server and writes
 * its bytes into the sandbox as extract/<id>.pdf, and paper-jail makes the paper's folder from it. The harness takes the
 * bundle's id from that file name. Then poppler counts the pages in a jail, and a PDF over MAX_PAGES, or one it can't
 * read, goes no further.
 */
export async function stagePaper(
  ctx: WorkflowStepToolContext,
  id: string,
): Promise<{ ok: true; pdf_sha256: string; pdf_bytes: number } | { ok: false; code: ExtractError }> {
  "use step";
  try {
    requireJustin(ctx.session.auth.current as Parameters<typeof requireJustin>[0], "extract_pdf");
  } catch {
    throw new FatalError("extract_pdf runs only for Justin");
  }
  requireId(id);
  const sandbox = await ctx.getSandbox();
  const probe = await sandbox.run({ command: NETWORK_PROBE });
  if (probe.exitCode !== 0) return { ok: false, code: "network_open" };
  const abs = await readAbs(id);
  if (!abs) return { ok: false, code: "abs_unavailable" };
  const license = core.gateLicense(abs.license);
  if (!license.ok) return { ok: false, code: license.code };
  const pdf = await fetchArxivPdf(id);
  if (!pdf.ok) return { ok: false, code: pdf.code };
  const clear = await sandbox.run({ command: core.resetCommand });
  if (clear.exitCode !== 0) throw new Error(`extract_pdf: could not clear extract/ (exit ${clear.exitCode})`);
  await sandbox.writeFiles({ files: [{ path: core.pdfPath(id), content: pdf.bytes }] });
  const staged = await sandbox.run({ command: core.stageCommand(id) });
  if (staged.exitCode !== 0) throw new Error(`extract_pdf: could not stage the paper (exit ${staged.exitCode})`);
  const info = await sandbox.run({ command: core.pageCountCommand(id) });
  const pages = info.exitCode === 0 ? core.parsePageCount(info.stdout) : null;
  if (pages === null) return { ok: false, code: "pdf_unreadable" };
  if (pages > core.MAX_PAGES) return { ok: false, code: "pdf_too_long" };
  return { ok: true, pdf_sha256: pdf.sha256, pdf_bytes: pdf.bytes.length };
}

export interface ExtractionRun {
  /** From the report this run's validate stage wrote: paper-jail removes an earlier one before validate starts. */
  verdict: "PASS" | "FAIL" | "MISSING";
  /** The harness command's exit status. `run` exits 0 only for PASS with a clean validate stage, 1 for FAIL and for a crash. */
  exit_code: number;
  timed_out: boolean;
  accounted: number | null;
  exact: number | null;
}

/**
 * The validate stage's report: listed by `paper-jail list <id> check` (every stage process ended, the entry a plain
 * file of the validate stage's own), then read once, refused unless the bytes read are exactly the listed size.
 */
async function readReport(sandbox: Sandbox, id: string): Promise<Uint8Array | null> {
  const ls = await sandbox.run({ command: core.listingCommand(id, "check") });
  if (ls.exitCode !== 0 || Buffer.byteLength(ls.stdout, "utf8") > core.MAX_LISTING_BYTES) return null;
  const entry = core.parseListing(ls.stdout)?.find((e) => e.path === core.REPORT && e.type === "f");
  if (!entry || entry.bytes > core.MAX_REPORT_BYTES) return null;
  const bytes = await readBounded(sandbox, `${core.checkDir(id)}/${core.REPORT}`, entry.bytes);
  return bytes instanceof Uint8Array && bytes.length === entry.bytes ? bytes : null;
}

/**
 * The harness's one command under its time limit, its output kept in the sandbox's run log, then its verdict from
 * the validate stage's report. A run the time limit stopped is not read further.
 */
export async function runExtraction(ctx: WorkflowStepToolContext, id: string): Promise<ExtractionRun> {
  "use step";
  requireId(id);
  const sandbox = await ctx.getSandbox();
  const r = await sandbox.run({ command: core.runCommand(id), env: { ...core.EXTRACT_ENV } });
  const timedOut = core.TIMED_OUT_EXIT_CODES.includes(r.exitCode);
  const report = timedOut ? null : await readReport(sandbox, id);
  if (!report) {
    const tail = await sandbox.run({ command: `tail -c 1000 ${core.RUN_LOG}` });
    console.warn(`extract_pdf: ${timedOut ? "the harness hit its time limit" : "no readable validation report"} (exit ${r.exitCode}): ${tail.stdout}`);
    return { verdict: "MISSING", exit_code: r.exitCode, timed_out: timedOut, accounted: null, exact: null };
  }
  const parsed = core.parseReport(new TextDecoder().decode(report));
  const verdict = parsed.verdict === "PASS" || parsed.verdict === "FAIL" ? parsed.verdict : "MISSING";
  return { verdict, exit_code: r.exitCode, timed_out: false, accounted: parsed.accounted, exact: parsed.exact };
}

/**
 * Reads a PASS bundle back on the eve server and uploads it as git blobs and one tree, then a parentless commit of that
 * tree and the bundle's tag (core.bundleTag: this id and the PDF hash this tool took). The root's openPaperPr finds the
 * bundle by that tag, never by a value the extractor's turn relays. The files are those `paper-jail list` gives for
 * out/, plus the report from the validate stage's own folder; each must be in the hashes the validate stage wrote, at
 * the size listed, and each is read once and uploaded only when the bytes read hash to that entry. Only allowed paths
 * go in; the PNG crops are left out and listed. A link, an unexpected path, a file the hashes don't name or that
 * doesn't match them, a file over the caps or an index.json naming another paper refuses the whole bundle. extraction.json is written here, from this step's own values, with the hidden-text counts of every
 * file that has any.
 */
export async function uploadBundle(ctx: WorkflowStepToolContext, id: string, pdf: { sha256: string; bytes: number }, run: ExtractionRun): Promise<ExtractResult> {
  "use step";
  requireId(id);
  // only the bundle of a run that exited 0 with a PASS report of its own, whoever calls this
  if (run.timed_out || run.exit_code !== 0 || run.verdict !== "PASS")
    return { extracted: false, verdict: run.timed_out ? null : run.verdict, files: null, error: run.verdict === "FAIL" ? "verdict_fail" : "extraction_failed" };
  const refuse = (error: ExtractError): ExtractResult => ({ extracted: false, verdict: "PASS", files: null, error });
  const sandbox = await ctx.getSandbox();
  // Both listings end every stage process first; they are cut at one byte past their cap, so a longer one is refused.
  // listing.py's own refusal (a link, a name or owner it doesn't allow) refuses the bundle; any other failure is the run's.
  const list = async (folder: "out" | "check"): Promise<core.ListingEntry[] | "refused" | null> => {
    const ls = await sandbox.run({ command: core.listingCommand(id, folder) });
    if (Buffer.byteLength(ls.stdout, "utf8") > core.MAX_LISTING_BYTES) return null;
    if (ls.exitCode === 1 && core.parseJsonObject(ls.stdout)?.ok === false) return "refused";
    return ls.exitCode === 0 ? core.parseListing(ls.stdout) : null;
  };
  const out = await list("out");
  const check = await list("check");
  if (out === "refused" || check === "refused") return refuse("bundle_rejected");
  if (!out || !check) return refuse("extraction_failed");
  // the hashes the validate stage wrote after validating: read once, from a plain file of its own
  const m = check.find((e) => e.path === core.MANIFEST && e.type === "f");
  if (!m || m.bytes > core.MAX_MANIFEST_BYTES) return refuse("bundle_rejected");
  const mBytes = await readBounded(sandbox, `${core.checkDir(id)}/${core.MANIFEST}`, m.bytes);
  const manifest = mBytes instanceof Uint8Array && mBytes.length === m.bytes ? core.parseManifest(new TextDecoder().decode(mBytes)) : null;
  if (!manifest) return refuse("bundle_rejected");

  const keep: { path: string; size: number }[] = [];
  const crops: string[] = [];
  const listed = new Set<string>();
  for (const e of out) {
    if (e.type === "d") {
      if (!core.BUNDLE_DIRS.has(e.path) && e.path !== "equations") return refuse("bundle_rejected");
      continue;
    }
    listed.add(e.path);
    // every file under out/ is one the validate stage hashed, at the size it hashed
    if (manifest.out.get(e.path)?.bytes !== e.bytes) return refuse("bundle_rejected");
    const c = core.classifyOutPath(e.path);
    if (c === "reject") return refuse("bundle_rejected");
    if (c === "crop") {
      crops.push(e.path);
      continue;
    }
    if (e.bytes > core.MAX_FILE_BYTES) return refuse("bundle_rejected");
    keep.push({ path: e.path, size: e.bytes });
  }
  if (listed.size !== manifest.out.size) return refuse("bundle_rejected");
  const listedReport = check.find((e) => e.path === core.REPORT && e.type === "f");
  if (!listedReport || manifest.check.get(core.REPORT)?.bytes !== listedReport.bytes || listedReport.bytes > core.MAX_FILE_BYTES)
    return refuse("bundle_rejected");
  keep.push({ path: core.REPORT, size: listedReport.bytes });
  if (keep.length + 1 > core.MAX_FILES || keep.reduce((n, k) => n + k.size, 0) > core.MAX_BUNDLE_BYTES) return refuse("bundle_rejected");
  if (core.REQUIRED.some((r) => r !== core.EXTRACTION_JSON && !keep.some((k) => k.path === r))) return refuse("bundle_rejected");

  // Each file is read once, and the bytes read are the bytes uploaded: exactly the listed size, with the SHA-256 the
  // validate stage recorded. Together the sizes stay within MAX_BUNDLE_BYTES.
  const files: { path: string; bytes: Uint8Array }[] = [];
  for (const k of keep.sort((a, b) => a.path.localeCompare(b.path))) {
    const fromCheck = k.path === core.REPORT;
    const bytes = await readBounded(sandbox, `${fromCheck ? core.checkDir(id) : core.bundleDir(id)}/${k.path}`, k.size);
    const want = (fromCheck ? manifest.check : manifest.out).get(k.path);
    if (!(bytes instanceof Uint8Array) || bytes.length !== k.size || !want || sha256(bytes) !== want.sha256) return refuse("bundle_rejected");
    files.push({ path: k.path, bytes });
  }
  const text = (p: string) => new TextDecoder().decode(files.find((f) => f.path === p)!.bytes);
  // The default decoder drops a leading byte-order mark; the hidden-text counts keep it.
  const withBom = new TextDecoder("utf-8", { ignoreBOM: true });
  const index = core.parseJsonObject(text("index.json"));
  if (!index) return refuse("bundle_rejected");
  if (index.arxiv_id !== id) return refuse("id_mismatch");
  const report = core.parseReport(text("validation_report.md"));
  if (report.verdict !== "PASS") return { ...refuse("verdict_fail"), verdict: report.verdict === "FAIL" ? "FAIL" : "MISSING" };

  const extraction = {
    arxiv_id: id,
    pdf: { url: pdfUrl(id), sha256: pdf.sha256, bytes: pdf.bytes },
    command: core.extractCommand(id),
    harness: core.HARNESS,
    paper_desk_commit: process.env.VERCEL_GIT_COMMIT_SHA ?? null,
    exit_code: run.exit_code,
    verdict: report.verdict,
    accounted: report.accounted,
    exact: report.exact,
    tokenizer: typeof index.tokenizer === "string" ? index.tokenizer : null,
    files: files.map((f) => ({ path: f.path, bytes: f.bytes.length, sha256: sha256(f.bytes) })),
    omitted_crops: crops.sort(),
    empty_parts: files.filter((f) => f.path.startsWith("parts/") && core.isEmptyPart(text(f.path))).map((f) => f.path),
    hidden_text: files
      .map((f) => ({ path: f.path, ...core.hiddenTextCounts(withBom.decode(f.bytes)) }))
      .filter((h) => h.control || h.format || h.html_comments),
  };
  files.push({ path: core.EXTRACTION_JSON, bytes: new TextEncoder().encode(`${JSON.stringify(extraction, null, 2)}\n`) });
  const tree: { path: string; mode: "100644"; type: "blob"; sha: string }[] = [];
  for (const f of files) tree.push({ path: f.path, mode: "100644", type: "blob", sha: await createBlob(f.bytes) });
  const t = await gh<{ sha: string }>("POST", repoPath("/git/trees"), { tree });
  const commit = await gh<{ sha: string }>("POST", repoPath("/git/commits"), { message: `Extracted bundle for ${id}, before review`, tree: t.sha, parents: [] });
  const tag = core.bundleTag(id, pdf.sha256);
  try {
    await gh("POST", repoPath("/git/refs"), { ref: `refs/tags/${tag}`, sha: commit.sha });
  } catch (e) {
    if (!(e instanceof GitHubError && e.status === 422)) throw e;
    // The tag exists: a retry of this step, or a second call in the same turn. Each is this code's own upload of a
    // bundle from the same PDF, so the latest one replaces it.
    await gh("PATCH", repoPath(`/git/refs/tags/${tag}`), { sha: commit.sha, force: true });
  }
  return { extracted: true, verdict: "PASS", files: tree.length, error: null };
}

/**
 * Removes bundle tags. A tag already gone is fine.
 *
 * With an id, every tag of that paper (core.isBundleTagFor: `extract-bundle/<id>/<sha256>`, whatever the hash).
 * extract_paper runs this before the extractor's turn, so a tag an earlier run left can't stand in for this run's bundle.
 *
 * Without one, every bundle tag of any paper (core.isBundleTag). extract_paper runs this when the run ends, after the
 * PR branch exists or on a failure. That clears this paper's tag, one named from different PDF bytes than the root
 * read, and one for another paper the extractor's turn uploaded. An extraction of another paper running at the same
 * moment loses its tag too and stops with bundle_missing: it publishes nothing, and Justin can ask again.
 */
export async function dropBundleTags(id?: string): Promise<void> {
  "use step";
  if (id !== undefined) requireId(id);
  const refs = await gh<{ ref?: unknown }[]>("GET", repoPath(`/git/matching-refs/${core.bundleTagListPrefix(id)}`));
  for (const r of Array.isArray(refs) ? refs : []) {
    const ref = typeof r?.ref === "string" ? r.ref : "";
    if (!(id === undefined ? core.isBundleTag(ref) : core.isBundleTagFor(ref, id))) continue;
    try {
      await gh("DELETE", repoPath(`/git/${ref}`));
    } catch (e) {
      if (!(e instanceof GitHubError && (e.status === 404 || e.status === 422))) throw e;
    }
  }
}

export type PaperPr =
  | { ok: true; number: number; url: string; head_sha: string; files: number; empty_parts: number; omitted_crops: number; hidden_text_files: number }
  | { ok: false; code: string };

/** Parts at or under this size are read to see whether they are empty; the empty ones the harness writes are 13 bytes. */
const SMALL_PART_BYTES = 256;

/**
 * One extraction.json hidden_text entry, checked: a path among the bundle's files and three counts. Null when malformed.
 */
function hiddenTextEntry(v: unknown, paths: ReadonlySet<string>): core.HiddenText | null {
  if (v === null || typeof v !== "object") return null;
  const h = v as Record<string, unknown>;
  const count = (n: unknown) => (typeof n === "number" && Number.isInteger(n) && n >= 0 ? n : null);
  const [control, format, comments] = [count(h.control), count(h.format), count(h.html_comments)];
  if (typeof h.path !== "string" || !paths.has(h.path) || control === null || format === null || comments === null) return null;
  return { path: h.path, control, format, html_comments: comments };
}

/**
 * extract_paper's PR step. The root finds the bundle by its tag, a name it builds from its own id and the PDF hash
 * gatePaper took itself (core.bundleTag), which only extract_pdf's code writes; nothing the extractor's turn returns
 * chooses the tree. A missing tag is bundle_missing. Then it reads the tree back from GitHub and requires: allowed paths
 * and sizes, a PASS report, index.json and extraction.json naming this id, extraction.json's PDF hash equal to the
 * gate's, and extraction.json's file list equal to the files beside it. Then it commits papers/<id>/ with ATTRIBUTION.md
 * (built from the gate's abs-page facts and the record's hidden-text counts) on top of main, creates paper/<id> at that
 * commit in one atomic call, and opens a PR to main. It never merges: bundle PRs are merged by hand. The tag stays
 * until dropBundleTags, so a retry of this step still finds the bundle.
 */
export async function openPaperPr(id: string, gate: Extract<PaperGate, { ok: true }>): Promise<PaperPr> {
  "use step";
  requireId(id);
  const tag = core.bundleTag(id, gate.pdf_sha256);
  let tagged: { object?: { type?: unknown; sha?: unknown } };
  try {
    tagged = await gh("GET", repoPath(`/git/ref/tags/${tag}`));
  } catch (e) {
    if (e instanceof GitHubError && e.status === 404) return { ok: false, code: "bundle_missing" };
    throw e;
  }
  const commitSha = tagged.object?.sha;
  if (tagged.object?.type !== "commit" || typeof commitSha !== "string" || !/^[0-9a-f]{40}$/.test(commitSha)) return { ok: false, code: "tag_invalid" };
  const bundleCommit = await gh<{ tree: { sha: string }; parents: unknown[] }>("GET", repoPath(`/git/commits/${commitSha}`));
  if (bundleCommit.parents.length !== 0) return { ok: false, code: "tag_invalid" };
  const listing = await gh<{ truncated?: boolean; tree?: core.TreeEntry[] }>("GET", repoPath(`/git/trees/${bundleCommit.tree.sha}?recursive=1`));
  const check = core.checkBundleTree(listing.tree ?? [], listing.truncated === true);
  if (check.problems.length) return { ok: false, code: `tree_rejected (${check.problems.join(", ")})` };
  const blobOf = (p: string) => check.blobs.find((b) => b.path === p)!;
  const text = async (p: string) => new TextDecoder().decode(await blobBytes(blobOf(p).sha));

  const report = core.parseReport(await text("validation_report.md"));
  if (report.verdict !== "PASS") return { ok: false, code: "report_not_pass" };
  const index = core.parseJsonObject(await text("index.json"));
  const extraction = core.parseJsonObject(await text(core.EXTRACTION_JSON));
  if (!index || !extraction) return { ok: false, code: "bundle_json_invalid" };
  // uploadBundle records the harness's exit status; a bundle from a run that did not exit 0 is not published
  if (extraction.exit_code !== 0) return { ok: false, code: "run_not_clean" };
  if (index.arxiv_id !== id || extraction.arxiv_id !== id) return { ok: false, code: "id_mismatch" };
  const pdf = extraction.pdf;
  if (pdf === null || typeof pdf !== "object" || (pdf as { sha256?: unknown }).sha256 !== gate.pdf_sha256) return { ok: false, code: "pdf_hash_mismatch" };
  // The record lists exactly the files beside it, with their sizes, so it describes what the PR publishes.
  const recorded = Array.isArray(extraction.files)
    ? extraction.files.map((f: unknown) => {
        const e = (f !== null && typeof f === "object" ? f : {}) as { path?: unknown; bytes?: unknown };
        return `${String(e.path)} ${String(e.bytes)}`;
      }).sort()
    : [];
  const present = check.blobs.filter((b) => b.path !== core.EXTRACTION_JSON).map((b) => `${b.path} ${b.size}`).sort();
  if (recorded.join("\n") !== present.join("\n")) return { ok: false, code: "record_mismatch" };
  const paths = new Set(check.blobs.map((b) => b.path));
  const rawHidden = extraction.hidden_text ?? [];
  if (!Array.isArray(rawHidden) || rawHidden.length > paths.size) return { ok: false, code: "bundle_json_invalid" };
  const hiddenText = rawHidden.map((h) => hiddenTextEntry(h, paths));
  if (hiddenText.some((h) => h === null)) return { ok: false, code: "bundle_json_invalid" };
  const emptyParts: string[] = [];
  for (const b of check.blobs)
    if (b.path.startsWith("parts/") && (b.size ?? 0) <= SMALL_PART_BYTES && core.isEmptyPart(await text(b.path))) emptyParts.push(b.path);
  const omittedCrops = Array.isArray(extraction.omitted_crops) ? extraction.omitted_crops.length : 0;

  const dir = `papers/${id}`;
  const onMain = await gh("GET", repoPath(`/contents/${dir}?ref=main`)).then(
    () => true,
    (e) => {
      if (e instanceof GitHubError && e.status === 404) return false;
      throw e;
    },
  );
  if (onMain) return { ok: false, code: "paper_exists" };

  const attribution = core.attributionMarkdown({
    arxivId: id,
    title: gate.title,
    authors: gate.authors,
    license: gate.license,
    pdfSha256: gate.pdf_sha256,
    pdfBytes: gate.pdf_bytes,
    paperDeskCommit: process.env.VERCEL_GIT_COMMIT_SHA ?? null,
    verdict: report.verdict,
    accounted: report.accounted,
    exact: report.exact,
    emptyParts,
    omittedCrops,
    hiddenText: hiddenText as core.HiddenText[],
  });
  const attributionSha = await createBlob(new TextEncoder().encode(attribution));
  const mainSha = (await gh<{ object: { sha: string } }>("GET", repoPath("/git/ref/heads/main"))).object.sha;
  const mainCommit = await gh<{ tree: { sha: string } }>("GET", repoPath(`/git/commits/${mainSha}`));
  const entries = [
    ...check.blobs.map((b) => ({ path: `${dir}/${b.path}`, mode: "100644", type: "blob", sha: b.sha })),
    { path: `${dir}/ATTRIBUTION.md`, mode: "100644", type: "blob", sha: attributionSha },
  ];
  const tree = await gh<{ sha: string }>("POST", repoPath("/git/trees"), { base_tree: mainCommit.tree.sha, tree: entries });
  const commit = await gh<{ sha: string }>("POST", repoPath("/git/commits"), { message: `Paper ${id}: extracted bundle`, tree: tree.sha, parents: [mainSha] });
  const branch = `paper/${id}`;
  let head = commit.sha;
  try {
    await gh("POST", repoPath("/git/refs"), { ref: `refs/heads/${branch}`, sha: commit.sha });
  } catch (e) {
    if (!(e instanceof GitHubError && e.status === 422)) throw e;
    // The branch exists. It is an earlier try of this step when its papers/<id>/ holds exactly these files (main may
    // have moved since, so the rest of its tree isn't compared). Anything else on that branch isn't ours.
    head = (await gh<{ object: { sha: string } }>("GET", repoPath(`/git/ref/heads/${branch}`))).object.sha;
    const existing = await gh<{ tree: { sha: string } }>("GET", repoPath(`/git/commits/${head}`));
    const theirs = await gh<{ truncated?: boolean; tree?: core.TreeEntry[] }>("GET", repoPath(`/git/trees/${existing.tree.sha}?recursive=1`));
    const listed = (xs: { path: string; sha: string }[]) => xs.map((e) => `${e.path} ${e.sha}`).sort().join("\n");
    const mine = (theirs.tree ?? []).filter((e) => e.type === "blob" && e.path.startsWith(`${dir}/`));
    if (theirs.truncated || listed(mine) !== listed(entries)) return { ok: false, code: "branch_exists" };
  }
  const open = await gh<{ number: number }[]>("GET", repoPath(`/pulls?state=open&head=${OWNER}:${encodeURIComponent(branch)}`));
  const number =
    open[0]?.number ??
    (
      await gh<{ number: number }>("POST", repoPath("/pulls"), {
        title: `Paper ${id}: extracted bundle`,
        head: branch,
        base: "main",
        body: [
          `Adds \`${dir}/\`: ${entries.length} files from the PDF-route extraction (verdict PASS, ${report.accounted ?? "unknown"}% accounted for).`,
          "",
          `- arXiv: https://arxiv.org/abs/${id}`,
          `- Licence: ${gate.license.name}, ${gate.license.url}`,
          `- PDF SHA-256: \`${gate.pdf_sha256}\``,
          `- Empty table parts, flagged in ATTRIBUTION.md: ${emptyParts.length}`,
          `- Image crops left out: ${omittedCrops}`,
          `- Files with text a rendered view doesn't show (control or format characters, HTML comments), listed in ATTRIBUTION.md: ${hiddenText.length}`,
          "",
          "Opened by extract_paper. Bundle PRs are merged by hand after review.",
        ].join("\n"),
      })
    ).number;
  return {
    ok: true,
    number,
    url: `https://github.com/${OWNER}/${REPO}/pull/${number}`,
    head_sha: head,
    files: entries.length,
    empty_parts: emptyParts.length,
    omitted_crops: omittedCrops,
    hidden_text_files: hiddenText.length,
  };
}
