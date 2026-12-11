import { createHash } from "node:crypto";
import { posix } from "node:path";
import { gunzipSync } from "node:zlib";
import { bundleDir } from "./extract-core";
import { ARXIV_VERSIONED_ID } from "./extract-flow";
import { fetchBoundedBytes, ResponseTooLargeError } from "./fetch";
import { USER_AGENT } from "./night-io";

/**
 * A paper's arXiv TeX source for the TeX route: fetched from arxiv.org/src/<id>, typed by magic bytes and unpacked by
 * a tar reader written here. The archive is untrusted. Everything is all-or-nothing: any limit, path rule or format
 * error rejects the whole archive, and nothing partial is returned. Plain helpers: only step bodies call them, never a
 * workflow body. Nothing here is wired into extraction yet.
 */

export const MAX_SOURCE_BYTES = 50 * 1024 * 1024;
export const MAX_SOURCE_MEMBERS = 2000;
export const MAX_SOURCE_MEMBER_BYTES = 50 * 1024 * 1024;
export const MAX_SOURCE_UNPACKED_BYTES = 200 * 1024 * 1024;
export const SOURCE_TIMEOUT_MS = 60_000;
const MAX_REDIRECTS = 3;
const MAX_PATH_BYTES = 255;
const MAX_PATH_SEGMENTS = 16;
/** A PAX or GNU long-name header carries one path; anything bigger is not one. */
const MAX_META_BYTES = 8192;
const BLOCK = 512;
/** Files a TeX tool reads as its own configuration when one sits in the working folder. */
const RESERVED_NAMES = new Set(["biber.conf", ".latexmkrc", "latexmkrc", "texmf.cnf"]);
/** The key two paths share when a case-insensitive file system would see one file: NFC, then case folded. */
const fold = (s: string) => s.normalize("NFC").toUpperCase().toLowerCase().normalize("NFC");

export const sourceUrl = (id: string) => `https://arxiv.org/src/${id}`;

/**
 * Where the source goes in the sandbox: `raw/src` in the harness's paper folder (run.sh's $P, the parent of
 * bundleDir), where run.sh looks for it to choose the TeX route and build_tex.py and prepare_tex.py read it. It is a
 * folder of its own: never the paper folder, and not an ancestor of anything else the harness keeps there (out/,
 * work/, build/, cache/, raw/paper.pdf). A member named like one of those, such as `cache/ocr/x.json`, lands under
 * raw/src.
 */
export function sourceDir(id: string): string {
  if (!ARXIV_VERSIONED_ID.test(id)) throw new Error("sourceDir takes a versioned arXiv id");
  return posix.join(posix.dirname(bundleDir(id)), "raw/src");
}

/**
 * A source file's path in the sandbox. The file's path must pass unpackSource's path rules again here, so no
 * absolute path and no `.` or `..` segment reaches posix.join; anything else throws.
 */
export function sourceFilePath(id: string, path: string): string {
  const checked = checkPath(new TextEncoder().encode(path), false);
  if ("reason" in checked) throw new Error(`not a source file path: ${checked.reason}`);
  return posix.join(sourceDir(id), checked.path);
}

export type SourceFile = { path: string; bytes: Uint8Array };
export type SourceFailureCode = "source_fetch_unavailable" | "source_fetch_too_large" | "no_tex_source" | "source_rejected";
/**
 * `reason` is a fixed token from this file (never a path or any archive text), so it is safe in logs and tests. The
 * `code` is what callers act on.
 */
export type SourceFailure = { ok: false; code: SourceFailureCode; reason: string };
export type Unpacked = { ok: true; kind: "tar" | "single"; files: SourceFile[] } | SourceFailure;
export type SourceFetch = { ok: true; kind: "tar" | "single"; files: SourceFile[]; sha256: string } | SourceFailure;

const fail = (code: SourceFailureCode, reason: string): SourceFailure => ({ ok: false, code, reason });
const reject = (reason: string) => fail("source_rejected", reason);

/** Where a source redirect may go: https://arxiv.org/src/<this id> and nothing else in the URL. */
export function isSourceRedirect(next: URL, id: string): boolean {
  if (next.protocol !== "https:" || next.host !== "arxiv.org" || next.username || next.password || next.search || next.hash) return false;
  return next.pathname === `/src/${id}`;
}

/**
 * The source of exactly this version, from arxiv.org only. The id must be a validated versioned id (it throws on
 * anything else, before any request). Redirects are followed by hand, at most MAX_REDIRECTS, only to this paper's own
 * /src/ path. Each request is capped at MAX_SOURCE_BYTES and SOURCE_TIMEOUT_MS. The type comes from the bytes alone.
 */
export async function fetchArxivSource(id: string): Promise<SourceFetch> {
  if (!ARXIV_VERSIONED_ID.test(id)) throw new Error("fetchArxivSource takes a versioned arXiv id");
  let url = sourceUrl(id);
  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    let res: Awaited<ReturnType<typeof fetchBoundedBytes>>;
    try {
      res = await fetchBoundedBytes(url, {
        headers: { "user-agent": USER_AGENT, "accept-encoding": "identity" },
        maxBytes: MAX_SOURCE_BYTES,
        timeoutMs: SOURCE_TIMEOUT_MS,
        redirect: "manual",
        onlyReadStatus: 200,
        refuseContentEncoding: true,
      });
    } catch (e) {
      return e instanceof ResponseTooLargeError ? fail("source_fetch_too_large", "download_too_large") : fail("source_fetch_unavailable", "network");
    }
    if (res.status >= 300 && res.status < 400 && res.location) {
      let next: URL;
      try {
        next = new URL(res.location, url);
      } catch {
        return fail("source_fetch_unavailable", "bad_redirect");
      }
      if (!isSourceRedirect(next, id)) return fail("source_fetch_unavailable", "bad_redirect");
      url = next.toString();
      continue;
    }
    if (res.status !== 200) return fail("source_fetch_unavailable", "status");
    // Asked for identity: an encoded body would be decoded by fetch before the cap and the hash saw it.
    if (res.contentEncoding !== null) return fail("source_fetch_unavailable", "content_encoding");
    const unpacked = unpackSource(res.bytes);
    if (!unpacked.ok) return unpacked;
    return { ...unpacked, sha256: createHash("sha256").update(res.bytes).digest("hex") };
  }
  return fail("source_fetch_unavailable", "too_many_redirects");
}

const startsWith = (b: Uint8Array, magic: string, at = 0) => b.length >= at + magic.length && [...magic].every((c, i) => b[at + i] === c.charCodeAt(0));
const isPdfBytes = (b: Uint8Array) => startsWith(b, "%PDF-");
const isPostScript = (b: Uint8Array) => startsWith(b, "%!PS");
const isGzip = (b: Uint8Array) => b.length >= 2 && b[0] === 0x1f && b[1] === 0x8b;
/** A tar header, by its ustar magic. Every header's checksum is then verified by the reader, the first one included. */
const looksLikeTar = (b: Uint8Array) => b.length >= BLOCK && startsWith(b, "ustar", 257);
/**
 * Only a POSIX ustar header ("ustar\0" and version "00") has a path prefix at offset 345. GNU tar's header
 * ("ustar  \0", which arXiv's archives use) keeps atime, ctime and sparse data there, never part of the path.
 */
const isPosixUstar = (b: Uint8Array, at: number) => startsWith(b, "ustar\0", at + 257) && b[at + 263] === 0x30 && b[at + 264] === 0x30;

/**
 * Types the bytes by their magic and unpacks them. Gzip is inflated once, capped at MAX_SOURCE_UNPACKED_BYTES, and what
 * comes out is a tar or a single file. A member that is itself an archive stays opaque bytes.
 */
export function unpackSource(bytes: Uint8Array): Unpacked {
  let data = bytes;
  const gz = isGzip(bytes);
  if (gz) {
    try {
      data = gunzipSync(bytes, { maxOutputLength: MAX_SOURCE_UNPACKED_BYTES });
    } catch (e) {
      return reject((e as { code?: string }).code === "ERR_BUFFER_TOO_LARGE" ? "unpacked_too_large" : "bad_gzip");
    }
  }
  if (isPdfBytes(data)) return fail("no_tex_source", "pdf");
  if (isPostScript(data)) return fail("no_tex_source", "postscript");
  if (looksLikeTar(data)) return readTar(data);
  if (!gz) return fail("no_tex_source", "not_an_archive");
  if (data.length === 0) return fail("no_tex_source", "empty");
  if (data.length > MAX_SOURCE_MEMBER_BYTES) return reject("member_too_large");
  return { ok: true, kind: "single", files: [{ path: "main.tex", bytes: data }] };
}

type Kind = "file" | "dir" | "implicit";

/** One path check for a tar entry; returns the cleaned path and its segments, or a failure reason. */
function checkPath(raw: Uint8Array, isDir: boolean): { path: string; segments: string[] } | { reason: string } {
  let path: string;
  try {
    path = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(raw);
  } catch {
    return { reason: "bad_utf8" };
  }
  if (path.startsWith("./")) path = path.slice(2);
  if (isDir && path.endsWith("/")) path = path.slice(0, -1);
  if (new TextEncoder().encode(path).length > MAX_PATH_BYTES) return { reason: "path_too_long" };
  if (path.startsWith("/")) return { reason: "absolute_path" };
  if (path.includes("\\")) return { reason: "backslash" };
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u001f\u007f-\u009f]/.test(path)) return { reason: "control_character" };
  // Invisible format characters (bidi overrides, zero-width spaces, a byte order mark) make a name read as another.
  if (/\p{Cf}/u.test(path)) return { reason: "format_character" };
  const segments = path.split("/");
  if (segments.length > MAX_PATH_SEGMENTS) return { reason: "too_many_segments" };
  for (const s of segments) {
    if (s === "") return { reason: "empty_segment" };
    if (s === ".") return { reason: "dot_segment" };
    if (s === "..") return { reason: "dotdot_segment" };
    if (s.startsWith("-")) return { reason: "dash_segment" };
    if (RESERVED_NAMES.has(fold(s))) return { reason: "reserved_name" };
  }
  return { path, segments };
}

const isZero = (b: Uint8Array, from: number) => {
  for (let i = from; i < from + BLOCK; i++) if (b[i] !== 0) return false;
  return true;
};

/** A header's numeric field: octal digits, padded with spaces or NULs. Null for anything else (base-256 included). */
function octal(b: Uint8Array, from: number, len: number): number | null {
  let s = "";
  for (let i = from; i < from + len; i++) s += String.fromCharCode(b[i]!);
  const m = /^ *([0-7]+)[\0 ]*$/.exec(s);
  return m ? parseInt(m[1]!, 8) : null;
}

function checksumOk(b: Uint8Array, at: number): boolean {
  const stored = octal(b, at + 148, 8);
  if (stored === null) return false;
  let sum = 0;
  for (let i = 0; i < BLOCK; i++) sum += i >= 148 && i < 156 ? 0x20 : b[at + i]!;
  return sum === stored;
}

const cString = (b: Uint8Array, from: number, len: number) => {
  let end = from;
  while (end < from + len && b[end] !== 0) end++;
  return b.subarray(from, end);
};

/** A PAX extended header's records. Only `path` is allowed; any other key, a repeated key or a malformed record rejects. */
function parsePax(data: Uint8Array): { path: Uint8Array } | { reason: string } {
  let at = 0;
  let path: Uint8Array | null = null;
  while (at < data.length) {
    const sp = data.indexOf(0x20, at);
    const lenText = sp < 0 ? "" : new TextDecoder().decode(data.subarray(at, sp));
    if (!/^[1-9]\d{0,5}$/.test(lenText)) return { reason: "bad_pax" };
    const len = Number(lenText);
    const end = at + len;
    if (end > data.length || len <= sp - at + 1 || data[end - 1] !== 0x0a) return { reason: "bad_pax" };
    const record = data.subarray(sp + 1, end - 1);
    const eq = record.indexOf(0x3d);
    if (eq < 0) return { reason: "bad_pax" };
    const key = new TextDecoder().decode(record.subarray(0, eq));
    if (key !== "path") return { reason: "pax_key" };
    if (path !== null) return { reason: "bad_pax" };
    path = record.subarray(eq + 1);
    at = end;
  }
  return path === null ? { reason: "bad_pax" } : { path };
}

/**
 * Reads a tar header by header and stops at the first limit or rule it breaks, without reading further. Regular files
 * and directories only. Needs the two zero blocks that end an archive; fewer means truncated. Only zero bytes may
 * follow them.
 */
function readTar(b: Uint8Array): Unpacked {
  const files: SourceFile[] = [];
  const kinds = new Map<string, Kind>();
  let at = 0;
  let headers = 0;
  let total = 0;
  let pendingPath: Uint8Array | null = null;
  for (;;) {
    if (at + BLOCK > b.length) return reject("truncated");
    if (isZero(b, at)) {
      if (at + 2 * BLOCK > b.length) return reject("truncated");
      if (!isZero(b, at + BLOCK)) return reject("bad_end_marker");
      if (pendingPath !== null) return reject("dangling_path_header");
      // GNU tar pads an archive to its record size with zeros; anything else after the end is refused.
      for (let i = at + 2 * BLOCK; i < b.length; i++) if (b[i] !== 0) return reject("trailing_data");
      return { ok: true, kind: "tar", files };
    }
    if (++headers > MAX_SOURCE_MEMBERS) return reject("too_many_members");
    if (!checksumOk(b, at)) return reject("bad_checksum");
    const size = octal(b, at + 124, 12);
    if (size === null) return reject("bad_size");
    const type = b[at + 156]!;
    const char = type === 0 ? "\0" : String.fromCharCode(type);
    const isMeta = char === "x" || char === "L";
    if (char === "0" || char === "\0") {
      if (size > MAX_SOURCE_MEMBER_BYTES) return reject("member_too_large");
    } else if (isMeta) {
      if (size > MAX_META_BYTES) return reject("meta_too_large");
    } else if (char === "5") {
      if (size !== 0) return reject("dir_with_data");
    } else {
      return reject("entry_type");
    }
    const dataStart = at + BLOCK;
    // A member whose data (or its padding) runs past the end leaves `at` beyond the buffer, and the header-block check at the
    // top of the loop reports it as truncated.
    const next = dataStart + Math.ceil(size / BLOCK) * BLOCK;
    const data = b.subarray(dataStart, dataStart + size);
    at = next;

    if (isMeta) {
      if (pendingPath !== null) return reject("stacked_path_headers");
      if (char === "x") {
        const pax = parsePax(data);
        if ("reason" in pax) return reject(pax.reason);
        pendingPath = pax.path;
      } else {
        pendingPath = data.length > 0 && data[data.length - 1] === 0 ? data.subarray(0, data.length - 1) : data;
      }
      continue;
    }

    let rawPath: Uint8Array;
    if (pendingPath !== null) {
      rawPath = pendingPath;
      pendingPath = null;
    } else {
      const name = cString(b, dataStart - BLOCK, 100);
      const prefix = isPosixUstar(b, dataStart - BLOCK) ? cString(b, dataStart - BLOCK + 345, 155) : new Uint8Array(0);
      if (prefix.length === 0) rawPath = name;
      else {
        rawPath = new Uint8Array(prefix.length + 1 + name.length);
        rawPath.set(prefix, 0);
        rawPath[prefix.length] = 0x2f;
        rawPath.set(name, prefix.length + 1);
      }
    }
    const isDir = char === "5";
    // The archive's own root ("./" or "."), as `tar c .` writes it, creates nothing.
    if (isDir && ((rawPath.length === 2 && startsWith(rawPath, "./")) || (rawPath.length === 1 && startsWith(rawPath, ".")))) continue;
    const checked = checkPath(rawPath, isDir);
    if ("reason" in checked) return reject(checked.reason);

    const { path, segments } = checked;
    for (let i = 1; i < segments.length; i++) {
      const prefixKey = fold(segments.slice(0, i).join("/"));
      const k = kinds.get(prefixKey);
      if (k === "file") return reject("file_is_prefix");
      if (k === undefined) kinds.set(prefixKey, "implicit");
    }
    const key = fold(path);
    const existing = kinds.get(key);
    if (isDir) {
      if (existing === "file") return reject("file_dir_conflict");
      if (existing === "dir") return reject("duplicate_path");
      kinds.set(key, "dir");
    } else {
      if (existing === "file") return reject("duplicate_path");
      if (existing !== undefined) return reject("file_dir_conflict");
      kinds.set(key, "file");
      total += size;
      if (total > MAX_SOURCE_UNPACKED_BYTES) return reject("unpacked_too_large");
      files.push({ path, bytes: data });
    }
  }
}
