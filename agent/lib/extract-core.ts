import { cleanText, LIMITS } from "../../lib/sanitize";

/**
 * The rules of a paper extraction, as plain functions: which licences allow it, which files a bundle may hold, how the
 * harness's report is read, how the root checks a bundle's tree, and the attribution file. No I/O, so the tests run
 * them directly. Only step bodies import this module.
 */

/**
 * A versioned arXiv id. The abs page, the PDF and the bundle's folder all use this exact string. Versions start at 1
 * and have no leading zero, so one paper has one spelling.
 */
export const ARXIV_VERSIONED_ID = /^\d{4}\.\d{4,5}v[1-9]\d*$/;

/** The harness as installed in the extractor's sandbox. sandbox.ts holds the same literals; a test keeps them equal. */
export const PAPER_EXTRACT_BIN = "/opt/paper-extract/venv/bin/paper-extract";
export const EXTRACT_ENV = { TIKTOKEN_CACHE_DIR: "/opt/paper-extract/tiktoken" };
export const HARNESS = { name: "paper-extract", commit: "2428939" } as const;

/**
 * The jail's command. The extractor's steps run the harness only through it: each stage runs as its own uid in fresh
 * namespaces and its own cgroup, with no capabilities, no network and a read-only root, and the validate stage writes
 * its report, its verdict and the bundle's file hashes into a folder only it can write. sandbox.ts installs it and
 * holds the same literal; a test keeps them equal.
 */
export const PAPER_JAIL = "/opt/paper-extract/jail/paper-jail";

/** Where the server writes the PDF, and the paper's folder paper-jail makes from it (the folder keeps the id's dots). */
export const pdfPath = (id: string) => `extract/${id}.pdf`;
export const paperDir = (id: string) => `extract/out/${id}`;
/** The harness's output: owned by the extraction stage's uid, read back only through `paper-jail list` and the hashes. */
export const bundleDir = (id: string) => `${paperDir(id)}/out`;
/** The validate stage's own folder, and the three files it writes there. */
export const checkDir = (id: string) => `${paperDir(id)}/check`;
export const REPORT = "validation_report.md";
export const VERDICT = "verdict.json";
export const MANIFEST = "bundle-hashes.json";

/** Removes extract/ and every stage process; the first command of each extraction. */
export const resetCommand = `${PAPER_JAIL} reset`;
/** Makes the paper's folder from extract/<id>.pdf: raw/ and agent/ read-only to the stages, a folder per stage. */
export const stageCommand = (id: string) => `${PAPER_JAIL} stage ${id}`;
/** The command the extractor runs: the extraction stages, then validate in a fresh jail. Pinned by test/extract.test.ts. */
export const extractCommand = (id: string) => `${PAPER_JAIL} run ${id} pdf`;
/** Where the harness's output goes: eve keeps a command's whole stdout and stderr in memory, so they stay in the sandbox. */
export const RUN_LOG = "extract/run.log";
/**
 * coreutils timeout around the harness: TERM after 600 s, KILL 30 s later. paper-jail ends every stage process when it
 * gets TERM, and the kernel does when paper-jail is killed. The five measured papers took 14 to 47 s. The whole command
 * fits inside one workflow step (eve gives its workflow functions Vercel's maximum duration).
 */
export const HARNESS_TIME_LIMIT = "timeout -k 30 600";
/**
 * timeout's exit status when it stopped the command: 124 after TERM, 137 (128 + 9) when KILL was needed. A process the
 * kernel kills for running out of memory also exits 137, and is reported as a timeout as well.
 */
export const TIMED_OUT_EXIT_CODES: readonly number[] = [124, 137];
/** The command the extractor's sandbox runs: the harness command under the time limit, its output sent to RUN_LOG. */
export const runCommand = (id: string) => `${HARNESS_TIME_LIMIT} ${extractCommand(id)} > ${RUN_LOG} 2>&1`;
/** The listing's longest output; a longer one is refused, not cut short. */
export const MAX_LISTING_BYTES = 256 * 1024;
/**
 * The entries of the paper's out/ or check/ folder as JSON, from `paper-jail list`: it first ends every stage process,
 * then walks the folder without following a link, and refuses a name outside its pattern, an entry the stage's uid
 * doesn't own, a file with another link, a special file, or a tree deeper than four levels. Cut at one byte past
 * MAX_LISTING_BYTES; with pipefail a cut listing exits non-zero. The template's smoke run runs the same command.
 */
export const listingCommand = (id: string, folder: "out" | "check") =>
  `set -o pipefail; ${PAPER_JAIL} list ${id} ${folder} | head -c ${MAX_LISTING_BYTES + 1}`;

export interface ListingEntry {
  path: string;
  type: "d" | "f";
  bytes: number;
}

/** listing.py's JSON: `{"ok": true, "entries": [...]}` with every entry well formed, else null. */
export function parseListing(stdout: string): ListingEntry[] | null {
  const v = parseJsonObject(stdout);
  if (!v || v.ok !== true || !Array.isArray(v.entries)) return null;
  const out: ListingEntry[] = [];
  for (const e of v.entries as unknown[]) {
    if (!e || typeof e !== "object") return null;
    const { path, type, bytes, ...rest } = e as Record<string, unknown>;
    if (Object.keys(rest).length || typeof path !== "string" || !path || (type !== "d" && type !== "f")) return null;
    if (typeof bytes !== "number" || !Number.isSafeInteger(bytes) || bytes < 0 || (type === "d" && bytes !== 0)) return null;
    out.push({ path, type, bytes });
  }
  return new Set(out.map((e) => e.path)).size === out.length ? out : null;
}

/** The hash manifest's largest size. */
export const MAX_MANIFEST_BYTES = 512 * 1024;

export interface FileHash {
  bytes: number;
  sha256: string;
}
export interface Manifest {
  out: ReadonlyMap<string, FileHash>;
  check: ReadonlyMap<string, FileHash>;
}

/**
 * check/bundle-hashes.json, which the validate stage writes after validating: every file under out/ and its own report
 * and verdict, each with its size and SHA-256. Null for a refusal or any other shape.
 */
export function parseManifest(text: string): Manifest | null {
  const v = parseJsonObject(text);
  if (!v || v.ok !== true || Object.keys(v).sort().join() !== "check,ok,out") return null;
  const map = (o: unknown): Map<string, FileHash> | null => {
    if (!o || typeof o !== "object" || Array.isArray(o)) return null;
    const m = new Map<string, FileHash>();
    for (const [path, h] of Object.entries(o)) {
      if (!h || typeof h !== "object" || Object.keys(h).sort().join() !== "bytes,sha256") return null;
      const { bytes, sha256 } = h as Record<string, unknown>;
      if (typeof bytes !== "number" || !Number.isSafeInteger(bytes) || bytes < 0) return null;
      if (typeof sha256 !== "string" || !/^[0-9a-f]{64}$/.test(sha256)) return null;
      m.set(path, { bytes, sha256 });
    }
    return m;
  };
  const out = map(v.out);
  const check = map(v.check);
  if (!out || !check || [...check.keys()].sort().join() !== [REPORT, VERDICT].sort().join()) return null;
  return { out, check };
}

/** A JSON object, or null for anything else (JSON.parse also returns null, arrays and plain values). */
export function parseJsonObject(text: string): Record<string, unknown> | null {
  try {
    const v: unknown = JSON.parse(text);
    return v !== null && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

/**
 * The most pages a PDF may have. The five test papers run 28 to about 40 pages and took 14 to 47 s; 150 pages at the
 * slowest measured rate (about 1.2 s a page) is about 3 minutes, under a third of the harness's time limit, which
 * leaves room for pages dense with figures while letting in long papers with appendices.
 */
export const MAX_PAGES = 150;
/**
 * poppler's page count for the staged PDF, run in a jail with its own short time limit. Only the `Pages:` line is kept,
 * and the output is capped, so the PDF's metadata (title, author) never leaves the sandbox. Run by stagePaper, and by
 * the template's smoke run on its test PDF.
 */
export const pageCountCommand = (id: string) => `set -o pipefail; timeout -k 5 60 ${PAPER_JAIL} pages ${id} 2>/dev/null | grep '^Pages:' | head -c 256`;
/** The page count from pageCountCommand's output: one `Pages: <n>` line, else null. */
export function parsePageCount(stdout: string): number | null {
  const m = /^Pages:[ \t]+(\d{1,9})\n?$/.exec(stdout);
  const n = m ? Number(m[1]) : NaN;
  return Number.isInteger(n) && n >= 1 ? n : null;
}
/** The validation report's largest size. */
export const MAX_REPORT_BYTES = 1024 * 1024;

// ---- the bundle's tag --------------------------------------------------------------------------------------------

/**
 * The tag extract_pdf's code writes for an uploaded bundle: a lightweight tag on a parentless commit of the bundle's
 * tree, named from the paper's id and the PDF's SHA-256. extract_paper builds the same name from its own id and the hash
 * it took itself, and reads the bundle from it, so no value relayed by a model decides which tree is published.
 * Writing a tag takes write access to the repo, and in the agent's code only uploadBundle writes one. A tag, not a
 * branch: Vercel builds previews of branch pushes, not tags. When a run ends, after the PR branch exists or on a
 * failure, every bundle tag is deleted, whichever paper it names.
 */
export const BUNDLE_TAG_PREFIX = "extract-bundle";
export function bundleTag(id: string, pdfSha256: string): string {
  if (!ARXIV_VERSIONED_ID.test(id) || !/^[0-9a-f]{64}$/.test(pdfSha256)) throw new Error("bundleTag takes a versioned arXiv id and a SHA-256");
  return `${BUNDLE_TAG_PREFIX}/${id}/${pdfSha256}`;
}
/** Whether a full ref name (refs/tags/...) is a bundle tag of exactly this paper, for any PDF hash. */
export function isBundleTagFor(ref: string, id: string): boolean {
  const prefix = `refs/tags/${BUNDLE_TAG_PREFIX}/${id}/`;
  return ref.startsWith(prefix) && /^[0-9a-f]{64}$/.test(ref.slice(prefix.length));
}
/** Whether a full ref name is a bundle tag of any paper: `refs/tags/extract-bundle/<versioned id>/<sha256>`. */
export function isBundleTag(ref: string): boolean {
  const m = new RegExp(`^refs/tags/${BUNDLE_TAG_PREFIX}/([^/]+)/[0-9a-f]{64}$`).exec(ref);
  return m?.[1] !== undefined && ARXIV_VERSIONED_ID.test(m[1]);
}
/**
 * The prefix to list bundle tags under with GitHub's matching-refs, which matches by string prefix: one paper's, with
 * a trailing slash so v10 is not listed under v1, or every paper's.
 */
export function bundleTagListPrefix(id?: string): string {
  if (id !== undefined && !ARXIV_VERSIONED_ID.test(id)) throw new Error("bundleTagListPrefix takes a versioned arXiv id");
  return id === undefined ? `tags/${BUNDLE_TAG_PREFIX}/` : `tags/${BUNDLE_TAG_PREFIX}/${id}/`;
}

// ---- licence -----------------------------------------------------------------------------------------------------

/** The licences that allow redistributing a converted paper, keyed by their normalised URL. */
export const LICENSES: Readonly<Record<string, string>> = {
  "https://creativecommons.org/licenses/by/4.0/": "CC BY 4.0",
  "https://creativecommons.org/publicdomain/zero/1.0/": "CC0 1.0",
};

export type LicenseGate = { ok: true; url: string; name: string } | { ok: false; code: "license_missing" | "license_not_allowed" };

/**
 * A Creative Commons licence URL in one form: https, no "www.", a trailing slash, and no port, credentials, query or
 * fragment (a URL with any of those is not normalised and fails the gate). arXiv links to http:// URLs, and
 * licenseFromAbsHtml upgrades them to https.
 */
export function normalizeLicenseUrl(raw: string): string | null {
  let u: URL;
  try {
    u = new URL(raw.trim());
  } catch {
    return null;
  }
  if (u.protocol !== "http:" && u.protocol !== "https:") return null;
  if (u.username || u.password || u.port || u.search || u.hash) return null;
  const host = u.hostname.toLowerCase().replace(/^www\./, "");
  const path = u.pathname.endsWith("/") ? u.pathname : `${u.pathname}/`;
  return `https://${host}${path}`;
}

/** CC BY 4.0 and CC0 1.0 pass; every other licence, arXiv's own included, and a missing one fail. */
export function gateLicense(raw: string | null): LicenseGate {
  if (!raw) return { ok: false, code: "license_missing" };
  const url = normalizeLicenseUrl(raw);
  const name = url ? LICENSES[url] : undefined;
  return url && name ? { ok: true, url, name } : { ok: false, code: "license_not_allowed" };
}

// ---- bundle files ------------------------------------------------------------------------------------------------

const NAME = "[A-Za-z0-9][A-Za-z0-9._-]{0,80}";
/** The harness's top-level files. extraction.json is written by extract_pdf's code, never taken from the sandbox. */
const TOP = new Set(["paper.md", "paper.slim.md", "index.json", "equations.json", "references.json", "validation_report.md"]);
const KEEP = [new RegExp(`^parts/${NAME}\\.md$`), new RegExp(`^tables/${NAME}\\.(?:csv|json)$`), new RegExp(`^figures/${NAME}\\.json$`)];
const CROP = new RegExp(`^(?:figures|equations)/${NAME}\\.png$`);
export const BUNDLE_DIRS = new Set(["parts", "tables", "figures"]);
export const REQUIRED = ["paper.md", "paper.slim.md", "index.json", "validation_report.md", "extraction.json"];
export const EXTRACTION_JSON = "extraction.json";

export const MAX_FILE_BYTES = 5 * 1024 * 1024;
export const MAX_BUNDLE_BYTES = 25 * 1024 * 1024;
export const MAX_FILES = 500;

/**
 * A path under the harness's out/ folder: "keep" goes into the bundle, "crop" is an image crop left out (and listed),
 * "reject" is anything else, which refuses the whole bundle.
 */
export function classifyBundlePath(rel: string): "keep" | "crop" | "reject" {
  if (rel.includes("..") || rel.startsWith("/") || rel.includes("\\")) return "reject";
  if (TOP.has(rel) || KEEP.some((re) => re.test(rel))) return "keep";
  if (CROP.test(rel)) return "crop";
  return "reject";
}

/**
 * A path in out/'s listing: as classifyBundlePath, except the report. The bundle's validation_report.md comes only from
 * the validate stage's own folder, so one under out/ refuses the bundle.
 */
export function classifyOutPath(rel: string): "keep" | "crop" | "reject" {
  return rel === REPORT ? "reject" : classifyBundlePath(rel);
}

/** A part that is only code fences and whitespace: the harness found a table there but extracted no cells. */
export function isEmptyPart(text: string): boolean {
  return text
    .split("\n")
    .filter((line) => !line.trim().startsWith("```"))
    .join("")
    .trim() === "";
}

/** Counts of text in one file that a rendered view of it doesn't show. */
export interface HiddenText {
  path: string;
  /** Unicode control characters (Cc) other than tab and newline. A CRLF line ending counts as a newline: the harness writes its CSVs that way. */
  control: number;
  /** Unicode format characters (Cf): zero-width and bidi marks, soft hyphens, a byte-order mark. */
  format: number;
  /** `<!--`, the start of an HTML comment. */
  html_comments: number;
}

const CONTROL = /[^\P{Cc}\t\n]/gu;
const FORMAT = /\p{Cf}/gu;

/**
 * A text file's hidden-text counts. A bundle is never refused for them; they are listed for the person reviewing the PR.
 * Decode the file with its byte-order mark kept (TextDecoder's ignoreBOM: true), so a leading one is counted.
 */
export function hiddenTextCounts(text: string): Omit<HiddenText, "path"> {
  const plain = text.replace(/\r\n/g, "\n");
  return {
    control: plain.match(CONTROL)?.length ?? 0,
    format: plain.match(FORMAT)?.length ?? 0,
    html_comments: plain.split("<!--").length - 1,
  };
}

/** The harness's verdict and shares from validation_report.md (the regexes cli.py's own parser uses). */
export function parseReport(text: string): { verdict: string | null; accounted: number | null; exact: number | null } {
  const verdict = /\*\*Verdict:\s*(\w+)\*\*/.exec(text)?.[1] ?? null;
  const accounted = /Accounted for:\s*\*\*([\d.]+)%\*\*/.exec(text)?.[1];
  const exact = /Exact 8-gram coverage[^*]*\*\*([\d.]+)%\*\*/.exec(text)?.[1];
  return { verdict, accounted: accounted ? Number(accounted) : null, exact: exact ? Number(exact) : null };
}

// ---- the root's check of a bundle tree ---------------------------------------------------------------------------

export interface TreeEntry {
  path: string;
  type: string;
  mode?: string;
  sha: string;
  size?: number;
}

/**
 * The root's check of the tree extract_pdf uploaded, read back from GitHub: only allowed paths, plain files, within the
 * caps, with every required file. Problems are codes, never paths or file content, so nothing from the sandbox reaches
 * the root model through them.
 */
export function checkBundleTree(entries: readonly TreeEntry[], truncated: boolean): { problems: string[]; blobs: TreeEntry[] } {
  const problems = new Set<string>();
  if (truncated) problems.add("tree_truncated");
  const blobs: TreeEntry[] = [];
  for (const e of entries) {
    if (e.type === "tree") {
      if (!BUNDLE_DIRS.has(e.path)) problems.add("dir_not_allowed");
      continue;
    }
    if (e.type !== "blob" || e.mode !== "100644") {
      problems.add("entry_not_a_file");
      continue;
    }
    if (e.path !== EXTRACTION_JSON && classifyBundlePath(e.path) !== "keep") problems.add("path_not_allowed");
    if (typeof e.size !== "number" || e.size > MAX_FILE_BYTES) problems.add("file_too_large");
    if (!/^[0-9a-f]{40}$/.test(e.sha)) problems.add("bad_sha");
    blobs.push(e);
  }
  if (blobs.length > MAX_FILES) problems.add("too_many_files");
  if (blobs.reduce((n, b) => n + (b.size ?? 0), 0) > MAX_BUNDLE_BYTES) problems.add("bundle_too_large");
  for (const r of REQUIRED) if (!blobs.some((b) => b.path === r)) problems.add("required_file_missing");
  return { problems: [...problems].sort(), blobs };
}

// ---- attribution -------------------------------------------------------------------------------------------------

/** Untrusted text for one Markdown line: cleaned (no markup, links, control or invisible characters), then escaped. */
export function mdText(raw: string | null | undefined, max: number): string {
  const s = cleanText(raw ?? "", max) ?? "";
  return s.replace(/[\\`*_{}\[\]()<>#+!|~]/g, (c) => `\\${c}`);
}

export interface Attribution {
  arxivId: string;
  title: string | null;
  authors: readonly string[];
  license: { url: string; name: string };
  pdfSha256: string;
  pdfBytes: number;
  paperDeskCommit: string | null;
  verdict: string;
  accounted: number | null;
  exact: number | null;
  emptyParts: readonly string[];
  omittedCrops: number;
  /** Only the files with a non-zero count. */
  hiddenText: readonly HiddenText[];
}

const MAX_LISTED_AUTHORS = 50;

const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;

/** ATTRIBUTION.md for papers/<id>/. Every value comes from the root's own reads: the abs page, the PDF and the tree. */
export function attributionMarkdown(a: Attribution): string {
  const authors = a.authors.slice(0, MAX_LISTED_AUTHORS).map((n) => mdText(n, LIMITS.title)).filter(Boolean);
  const more = a.authors.length > MAX_LISTED_AUTHORS ? `, and ${a.authors.length - MAX_LISTED_AUTHORS} more` : "";
  const pct = (n: number | null) => (n === null ? "unknown" : `${n}%`);
  const lines = [
    `# ${a.arxivId}: attribution`,
    "",
    `- Title: ${mdText(a.title, LIMITS.title) || "(not given on the abstract page)"}`,
    `- Authors: ${authors.length ? authors.join(", ") + more : "(not given on the abstract page)"}`,
    `- arXiv: https://arxiv.org/abs/${a.arxivId}`,
    `- Licence: ${a.license.name}, ${a.license.url}`,
    `- Source: https://arxiv.org/pdf/${a.arxivId}, ${a.pdfBytes} bytes, SHA-256 \`${a.pdfSha256}\``,
    `- Converted with: ${HARNESS.name} (commit ${HARNESS.commit}, vendored in this repository)` +
      (a.paperDeskCommit ? `, run by Paper Desk at commit \`${a.paperDeskCommit}\`` : ""),
    `- Validation: ${a.verdict}, ${pct(a.accounted)} of the PDF's words accounted for, ${pct(a.exact)} in exact 8-word matches (validation_report.md)`,
    "",
    "## Changes",
    "",
    "This folder is the paper converted from its PDF and annotated. The text is in paper.md, split into parts in parts/, " +
      "with tables extracted to tables/, an index (index.json), equations (equations.json), references (references.json) " +
      "and the converter's validation report. extraction.json records how it was made.",
    "",
    `The figure and equation image crops are not included (${a.omittedCrops} left out), so image links in paper.md point to files that are not in this folder.`,
  ];
  if (a.emptyParts.length)
    lines.push(
      "",
      `These table parts are empty: the converter found a table but extracted no cells. ${a.emptyParts.map((p) => `\`${p}\``).join(", ")}.`,
    );
  lines.push("", "## Text a rendered view doesn't show", "");
  if (!a.hiddenText.length)
    lines.push("No file has control characters other than tab and newline, Unicode format characters (such as zero-width or bidi marks) or HTML comments.");
  else {
    lines.push("Counted in each file that has any; check them before merging:", "");
    for (const h of a.hiddenText) {
      const parts = [
        h.control ? plural(h.control, "control character", "control characters") : "",
        h.format ? plural(h.format, "format character", "format characters") : "",
        h.html_comments ? plural(h.html_comments, "HTML comment", "HTML comments") : "",
      ].filter(Boolean);
      lines.push(`- \`${h.path}\`: ${parts.join(", ")}`);
    }
  }
  return lines.join("\n") + "\n";
}
