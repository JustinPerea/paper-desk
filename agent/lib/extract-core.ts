import { cleanText, LIMITS } from "../../lib/sanitize";

/**
 * The rules of a paper extraction, as plain functions: which licences allow it, which files a bundle may hold, how the
 * harness's report is read, how the root checks a bundle's tree, and the attribution file. No I/O, so the tests run
 * them directly. Only step bodies import this module.
 */

/** A versioned arXiv id. The abs page, the PDF and the bundle's folder all use this exact string. */
export const ARXIV_VERSIONED_ID = /^\d{4}\.\d{4,5}v\d+$/;

/** The harness as installed in the extractor's sandbox. sandbox.ts holds the same literals; a test keeps them equal. */
export const PAPER_EXTRACT_BIN = "/opt/paper-extract/venv/bin/paper-extract";
export const EXTRACT_ENV = { TIKTOKEN_CACHE_DIR: "/opt/paper-extract/tiktoken" };
export const HARNESS = { name: "paper-extract", commit: "2428939" } as const;

/** Where the PDF goes in the sandbox, and the harness's paper folder for it (the folder keeps the id's dots). */
export const pdfPath = (id: string) => `extract/${id}.pdf`;
export const bundleDir = (id: string) => `extract/out/${id}/out`;

/** The one command the extractor runs. Pinned by test/extract.test.ts. */
export const extractCommand = (id: string) => `${PAPER_EXTRACT_BIN} run ${pdfPath(id)} --route pdf --out extract/out`;
/** Where the harness's output goes: eve keeps a command's whole stdout and stderr in memory, so they stay in the sandbox. */
export const RUN_LOG = "extract/run.log";
/** The command the extractor's sandbox runs: the harness command, its output sent to RUN_LOG. */
export const runCommand = (id: string) => `${extractCommand(id)} > ${RUN_LOG} 2>&1`;
/** The bundle listing's longest output; a longer one is refused, not cut short. */
export const MAX_LISTING_BYTES = 256 * 1024;
/** The validation report's largest size. */
export const MAX_REPORT_BYTES = 1024 * 1024;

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

/** A part that is only code fences and whitespace: the harness found a table there but extracted no cells. */
export function isEmptyPart(text: string): boolean {
  return text
    .split("\n")
    .filter((line) => !line.trim().startsWith("```"))
    .join("")
    .trim() === "";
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
}

const MAX_LISTED_AUTHORS = 50;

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
  return lines.join("\n") + "\n";
}
