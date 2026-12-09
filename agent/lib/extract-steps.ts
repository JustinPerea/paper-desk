import type { WorkflowStepToolContext } from "eve/tools";
import { FatalError } from "eve/workflow";
import { requireNightRunner } from "./caller";
import * as core from "./extract-core";
import type { ExtractResult, PaperGate } from "./extract-flow";
import { fetchArxivPdf, pdfUrl, readAbs } from "./extract-io";
import { gh, GitHubError, OWNER, REPO, repoPath } from "./github";
import { NETWORK_PROBE } from "./video-config";
import { blobBytes, createBlob, sha256 } from "./video-io";

/**
 * The "use step" functions of a paper extraction: two for the root's extract_paper (the gate and the PR), and three for
 * the extractor's extract_pdf, which run against the extractor's own sandbox. Steps return codes, hashes, counts and
 * the abs page's names; the PDF's and the bundle's bytes never enter workflow history.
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

/** extract_paper's first step. A refused caller gets a FatalError, so eve doesn't retry the step. */
export async function checkExtractRunner(auth: unknown): Promise<void> {
  "use step";
  try {
    requireNightRunner(auth as Parameters<typeof requireNightRunner>[0], "extract_paper");
  } catch {
    throw new FatalError("extract_paper runs only in the nightly session or for Justin");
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
 * its bytes into the sandbox as extract/<id>.pdf. The harness takes the bundle's id from that file name.
 */
export async function stagePaper(
  ctx: WorkflowStepToolContext,
  id: string,
): Promise<{ ok: true; pdf_sha256: string; pdf_bytes: number } | { ok: false; code: ExtractError }> {
  "use step";
  try {
    requireNightRunner(ctx.session.auth.current as Parameters<typeof requireNightRunner>[0], "extract_pdf");
  } catch {
    throw new FatalError("extract_pdf runs only in the nightly session or for Justin");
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
  const clear = await sandbox.run({ command: "rm -rf extract && mkdir -p extract" });
  if (clear.exitCode !== 0) throw new Error(`extract_pdf: could not clear extract/ (exit ${clear.exitCode})`);
  await sandbox.writeFiles({ files: [{ path: core.pdfPath(id), content: pdf.bytes }] });
  return { ok: true, pdf_sha256: pdf.sha256, pdf_bytes: pdf.bytes.length };
}

/**
 * The harness's one command, its output kept in the sandbox's run log, then its verdict from the report. `run` exits
 * 1 for FAIL and for a crash alike.
 */
export async function runExtraction(
  ctx: WorkflowStepToolContext,
  id: string,
): Promise<{ verdict: "PASS" | "FAIL" | "MISSING"; accounted: number | null; exact: number | null }> {
  "use step";
  requireId(id);
  const sandbox = await ctx.getSandbox();
  const r = await sandbox.run({ command: core.runCommand(id), env: { ...core.EXTRACT_ENV } });
  const report = await readBounded(sandbox, `${core.bundleDir(id)}/validation_report.md`, core.MAX_REPORT_BYTES);
  if (!(report instanceof Uint8Array)) {
    const tail = await sandbox.run({ command: `tail -c 1000 ${core.RUN_LOG}` });
    console.warn(`extract_pdf: no readable validation report (exit ${r.exitCode}): ${tail.stdout}`);
    return { verdict: "MISSING", accounted: null, exact: null };
  }
  const parsed = core.parseReport(new TextDecoder().decode(report));
  const verdict = parsed.verdict === "PASS" || parsed.verdict === "FAIL" ? parsed.verdict : "MISSING";
  return { verdict, accounted: parsed.accounted, exact: parsed.exact };
}

/**
 * Reads a PASS bundle back on the eve server and uploads it as git blobs and one tree, which belongs to no commit until
 * the root's openPaperPr checks it. Only allowed paths go in; the PNG crops are left out and listed. A symlink, an
 * unexpected path, a file over the caps or an index.json naming another paper refuses the whole bundle. extraction.json
 * is written here, from this step's own values.
 */
export async function uploadBundle(ctx: WorkflowStepToolContext, id: string, pdf: { sha256: string; bytes: number }): Promise<ExtractResult> {
  "use step";
  requireId(id);
  const refuse = (error: ExtractError): ExtractResult => ({ extracted: false, tree_sha: null, verdict: "PASS", files: null, error });
  const sandbox = await ctx.getSandbox();
  const dir = core.bundleDir(id);
  // The listing is cut at one byte past its cap, so a longer one is seen and refused rather than read whole.
  const ls = await sandbox.run({
    command: `set -o pipefail; find ${dir} -mindepth 1 \\( -type d -printf 'd\\t0\\t%P\\n' \\) -o \\( -type f -printf 'f\\t%s\\t%P\\n' \\) -o -printf 'x\\t0\\t%P\\n' | head -c ${core.MAX_LISTING_BYTES + 1}`,
  });
  if (ls.exitCode !== 0 || ls.stdout.length > core.MAX_LISTING_BYTES) return refuse("extraction_failed");
  const keep: { path: string; size: number }[] = [];
  const crops: string[] = [];
  for (const line of ls.stdout.split("\n").filter(Boolean)) {
    const [kind, size, ...rest] = line.split("\t");
    const path = rest.join("\t");
    if (kind === "d") {
      if (!core.BUNDLE_DIRS.has(path) && path !== "equations") return refuse("bundle_rejected");
      continue;
    }
    if (kind !== "f") return refuse("bundle_rejected");
    const c = core.classifyBundlePath(path);
    if (c === "reject") return refuse("bundle_rejected");
    if (c === "crop") {
      crops.push(path);
      continue;
    }
    const n = Number(size);
    if (!Number.isInteger(n) || n > core.MAX_FILE_BYTES) return refuse("bundle_rejected");
    keep.push({ path, size: n });
  }
  if (keep.length + 1 > core.MAX_FILES || keep.reduce((n, k) => n + k.size, 0) > core.MAX_BUNDLE_BYTES) return refuse("bundle_rejected");
  if (core.REQUIRED.some((r) => r !== core.EXTRACTION_JSON && !keep.some((k) => k.path === r))) return refuse("bundle_rejected");

  const files: { path: string; bytes: Uint8Array }[] = [];
  for (const k of keep.sort((a, b) => a.path.localeCompare(b.path))) {
    // read no more than the size the listing gave: together those stay within MAX_BUNDLE_BYTES
    const bytes = await readBounded(sandbox, `${dir}/${k.path}`, k.size);
    if (!(bytes instanceof Uint8Array) || bytes.length !== k.size) return refuse("bundle_rejected");
    files.push({ path: k.path, bytes });
  }
  const text = (p: string) => new TextDecoder().decode(files.find((f) => f.path === p)!.bytes);
  let index: { arxiv_id?: unknown; tokenizer?: unknown };
  try {
    index = JSON.parse(text("index.json"));
  } catch {
    return refuse("bundle_rejected");
  }
  if (index.arxiv_id !== id) return refuse("id_mismatch");
  const report = core.parseReport(text("validation_report.md"));
  if (report.verdict !== "PASS") return { ...refuse("verdict_fail"), verdict: report.verdict === "FAIL" ? "FAIL" : "MISSING" };

  const extraction = {
    arxiv_id: id,
    pdf: { url: pdfUrl(id), sha256: pdf.sha256, bytes: pdf.bytes },
    command: core.extractCommand(id),
    harness: core.HARNESS,
    paper_desk_commit: process.env.VERCEL_GIT_COMMIT_SHA ?? null,
    verdict: report.verdict,
    accounted: report.accounted,
    exact: report.exact,
    tokenizer: typeof index.tokenizer === "string" ? index.tokenizer : null,
    files: files.map((f) => ({ path: f.path, bytes: f.bytes.length, sha256: sha256(f.bytes) })),
    omitted_crops: crops.sort(),
    empty_parts: files.filter((f) => f.path.startsWith("parts/") && core.isEmptyPart(text(f.path))).map((f) => f.path),
  };
  files.push({ path: core.EXTRACTION_JSON, bytes: new TextEncoder().encode(`${JSON.stringify(extraction, null, 2)}\n`) });
  const tree: { path: string; mode: "100644"; type: "blob"; sha: string }[] = [];
  for (const f of files) tree.push({ path: f.path, mode: "100644", type: "blob", sha: await createBlob(f.bytes) });
  const t = await gh<{ sha: string }>("POST", repoPath("/git/trees"), { tree });
  return { extracted: true, tree_sha: t.sha, verdict: "PASS", files: tree.length, error: null };
}

export type PaperPr =
  | { ok: true; number: number; url: string; head_sha: string; files: number; empty_parts: number; omitted_crops: number }
  | { ok: false; code: string };

/** Parts at or under this size are read to see whether they are empty; the empty ones the harness writes are 13 bytes. */
const SMALL_PART_BYTES = 256;

/**
 * extract_paper's last step. The tree sha from the extractor's turn only names which tree to check; nothing in it is
 * trusted. The root reads the tree back from GitHub and requires: allowed paths and sizes, a PASS report, index.json and
 * extraction.json naming this id, and extraction.json's PDF hash equal to the one gatePaper took itself. Then it commits
 * papers/<id>/ with ATTRIBUTION.md (built from the gate's abs-page facts) on top of main, creates paper/<id> at that
 * commit in one atomic call, and opens a PR to main. It never merges: bundle PRs are merged by hand.
 */
export async function openPaperPr(id: string, treeSha: string, gate: Extract<PaperGate, { ok: true }>): Promise<PaperPr> {
  "use step";
  requireId(id);
  if (!/^[0-9a-f]{40}$/.test(treeSha)) return { ok: false, code: "tree_invalid" };
  let listing: { truncated?: boolean; tree?: core.TreeEntry[] };
  try {
    listing = await gh("GET", repoPath(`/git/trees/${treeSha}?recursive=1`));
  } catch (e) {
    if (e instanceof GitHubError && (e.status === 404 || e.status === 422)) return { ok: false, code: "tree_missing" };
    throw e;
  }
  const check = core.checkBundleTree(listing.tree ?? [], listing.truncated === true);
  if (check.problems.length) return { ok: false, code: `tree_rejected (${check.problems.join(", ")})` };
  const blobOf = (p: string) => check.blobs.find((b) => b.path === p)!;
  const text = async (p: string) => new TextDecoder().decode(await blobBytes(blobOf(p).sha));

  const report = core.parseReport(await text("validation_report.md"));
  if (report.verdict !== "PASS") return { ok: false, code: "report_not_pass" };
  let index: { arxiv_id?: unknown };
  let extraction: { arxiv_id?: unknown; pdf?: { sha256?: unknown }; files?: unknown; omitted_crops?: unknown };
  try {
    index = JSON.parse(await text("index.json"));
    extraction = JSON.parse(await text(core.EXTRACTION_JSON));
  } catch {
    return { ok: false, code: "bundle_json_invalid" };
  }
  if (index.arxiv_id !== id || extraction.arxiv_id !== id) return { ok: false, code: "id_mismatch" };
  if (extraction.pdf?.sha256 !== gate.pdf_sha256) return { ok: false, code: "pdf_hash_mismatch" };
  // The record lists exactly the files beside it, with their sizes, so it describes what the PR publishes.
  const recorded = Array.isArray(extraction.files) ? extraction.files.map((f: { path?: unknown; bytes?: unknown }) => `${String(f?.path)} ${String(f?.bytes)}`).sort() : [];
  const present = check.blobs.filter((b) => b.path !== core.EXTRACTION_JSON).map((b) => `${b.path} ${b.size}`).sort();
  if (recorded.join("\n") !== present.join("\n")) return { ok: false, code: "record_mismatch" };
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
          "",
          "Opened by extract_paper. Bundle PRs are merged by hand after review.",
        ].join("\n"),
      })
    ).number;
  return { ok: true, number, url: `https://github.com/${OWNER}/${REPO}/pull/${number}`, head_sha: head, files: entries.length, empty_parts: emptyParts.length, omitted_crops: omittedCrops };
}
