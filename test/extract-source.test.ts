import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { posix } from "node:path";
import { afterEach, test } from "node:test";
import { gzipSync } from "node:zlib";
import { bundleDir } from "../agent/lib/extract-core";
import {
  fetchArxivSource,
  isSourceRedirect,
  MAX_SOURCE_BYTES,
  MAX_SOURCE_MEMBER_BYTES,
  MAX_SOURCE_MEMBERS,
  MAX_SOURCE_UNPACKED_BYTES,
  SOURCE_TIMEOUT_MS,
  sourceDir,
  sourceFilePath,
  unpackSource,
} from "../agent/lib/extract-source";
import { USER_AGENT } from "../agent/lib/night-io";

/** Everything here is built from synthetic bytes: a small ustar writer, zlib, and a fake fetch. No paper content. */

const enc = new TextEncoder();
const MiB = 1024 * 1024;
const ID = "2611.33791v1";

type Entry = {
  name?: string | Uint8Array;
  type?: string; // typeflag character; "0" by default, "\0" for NUL
  data?: Uint8Array | string;
  size?: number; // declared size, when it differs from data
  prefix?: string;
  /** GNU tar's header: its "ustar  \0" magic, with these octal atime and ctime where POSIX keeps the path prefix. */
  gnu?: { atime: string; ctime: string };
  linkname?: string;
  badChecksum?: boolean;
};

function put(b: Uint8Array, at: number, v: string | Uint8Array, max: number) {
  const bytes = typeof v === "string" ? enc.encode(v) : v;
  assert.ok(bytes.length <= max, "field too long for the header");
  b.set(bytes, at);
}

function header(e: Entry): Uint8Array {
  const h = new Uint8Array(512);
  const data = typeof e.data === "string" ? enc.encode(e.data) : (e.data ?? new Uint8Array(0));
  put(h, 0, e.name ?? "x", 100);
  put(h, 100, "0000644\0", 8);
  put(h, 108, "0000000\0", 8);
  put(h, 116, "0000000\0", 8);
  put(h, 124, `${(e.size ?? data.length).toString(8).padStart(11, "0")}\0`, 12);
  put(h, 136, "00000000000\0", 12);
  h.fill(0x20, 148, 156);
  h[156] = (e.type ?? "0") === "\0" ? 0 : (e.type ?? "0").charCodeAt(0);
  put(h, 157, e.linkname ?? "", 100);
  if (e.gnu) {
    put(h, 257, "ustar  \0", 8);
    put(h, 345, `${e.gnu.atime}\0`, 12);
    put(h, 357, `${e.gnu.ctime}\0`, 12);
  } else {
    put(h, 257, "ustar\0" + "00", 8);
    put(h, 345, e.prefix ?? "", 155);
  }
  let sum = 0;
  for (const c of h) sum += c;
  if (e.badChecksum) sum += 1;
  put(h, 148, `${sum.toString(8).padStart(6, "0")}\0 `, 8);
  return h;
}

const pad = (n: number) => new Uint8Array((512 - (n % 512)) % 512);

/** A tar; `end` false leaves off the two zero blocks. A size override writes the header only, as a truncated member needs. */
function tar(entries: Entry[], end = true): Uint8Array {
  const parts: Uint8Array[] = [];
  for (const e of entries) {
    parts.push(header(e));
    const data = typeof e.data === "string" ? enc.encode(e.data) : (e.data ?? new Uint8Array(0));
    if (e.size === undefined) parts.push(data, pad(data.length));
  }
  if (end) parts.push(new Uint8Array(1024));
  return Buffer.concat(parts);
}

const file = (name: string, data = "x"): Entry => ({ name, data });
const dir = (name: string): Entry => ({ name, type: "5" });

function paxRecord(key: string, value: string): string {
  const body = ` ${key}=${value}\n`;
  let len = enc.encode(body).length + 1;
  while (String(len).length + enc.encode(body).length !== len) len = String(len).length + enc.encode(body).length;
  return `${len}${body}`;
}
const pax = (...records: [string, string][]): Entry => ({ name: "PaxHeader", type: "x", data: records.map(([k, v]) => paxRecord(k, v)).join("") });

const text = (b: Uint8Array) => new TextDecoder().decode(b);

function unpacksTo(bytes: Uint8Array) {
  const r = unpackSource(bytes);
  assert.ok(r.ok, `expected to unpack, got ${JSON.stringify(r)}`);
  return r;
}
function failsWith(bytes: Uint8Array, code: string, reason: string) {
  const r = unpackSource(bytes);
  assert.equal(r.ok, false);
  if (!r.ok) assert.deepEqual({ code: r.code, reason: r.reason }, { code, reason });
}
const rejected = (bytes: Uint8Array, reason: string) => failsWith(bytes, "source_rejected", reason);

// ---------- accepted ----------

test("a tar with nested folders unpacks, plain and gzipped, with files in archive order and directories dropped", () => {
  const t = tar([dir("src/"), file("src/main.tex", "\\input{sec/a}"), dir("src/sec/"), file("src/sec/a.tex", "A"), file("refs.bib", "@a{}")]);
  for (const bytes of [t, gzipSync(t)]) {
    const r = unpacksTo(bytes);
    assert.equal(r.kind, "tar");
    assert.deepEqual(r.files.map((f) => f.path), ["src/main.tex", "src/sec/a.tex", "refs.bib"]);
    assert.equal(text(r.files[1]!.bytes), "A");
  }
});

test("./ prefixes and the archive's own ./ entry are accepted; files may sit under folders the archive never lists", () => {
  const r = unpacksTo(tar([dir("./"), file("./a/b.tex", "B"), dir("a/"), file("c.tex")]));
  assert.deepEqual(r.files.map((f) => f.path), ["a/b.tex", "c.tex"]);
});

test("a file whose path is split into ustar prefix and name unpacks under the joined path", () => {
  const r = unpacksTo(tar([{ name: "deep.tex", prefix: "a/b", data: "x" }]));
  assert.deepEqual(r.files.map((f) => f.path), ["a/b/deep.tex"]);
});

test("a GNU tar header's atime and ctime are not read as a path prefix", () => {
  const gnu = { atime: "15117450347", ctime: "15117450350" };
  const r = unpacksTo(tar([{ name: "main.tex", gnu, data: "x" }, { name: "sec/a.tex", gnu, data: "y" }]));
  assert.deepEqual(r.files.map((f) => f.path), ["main.tex", "sec/a.tex"]);
  // The same bytes under a POSIX header would be a prefix, which is why only POSIX headers get one.
  assert.deepEqual(unpacksTo(tar([{ name: "main.tex", prefix: gnu.atime, data: "x" }])).files.map((f) => f.path), [`${gnu.atime}/main.tex`]);
});

test("a single-file gzip e-print is one main.tex", () => {
  const r = unpacksTo(gzipSync(enc.encode("\\documentclass{article}\n\\begin{document}Hi\\end{document}\n")));
  assert.equal(r.kind, "single");
  assert.deepEqual(r.files.map((f) => f.path), ["main.tex"]);
  assert.match(text(r.files[0]!.bytes), /documentclass/);
});

test("a PAX path header gives the long path, and a GNU long-name header does too", () => {
  const long = `${"d".repeat(60)}/${"e".repeat(60)}/${"f".repeat(60)}.tex`;
  assert.ok(long.length > 100 && long.length <= 255);
  const viaPax = unpacksTo(tar([pax(["path", long]), file("short")]));
  assert.deepEqual(viaPax.files.map((f) => f.path), [long]);
  const viaGnu = unpacksTo(tar([{ name: "././@LongLink", type: "L", data: `${long}\0` }, file("short")]));
  assert.deepEqual(viaGnu.files.map((f) => f.path), [long]);
});

test("a .gz member inside the archive stays its compressed bytes", () => {
  const inner = gzipSync(enc.encode("inner text"));
  const r = unpacksTo(gzipSync(tar([{ name: "figs/data.gz", data: inner }, { name: "a.tar", data: tar([file("z")]) }])));
  assert.deepEqual(Buffer.from(r.files[0]!.bytes), inner);
  assert.equal(r.files[1]!.path, "a.tar");
  assert.equal(r.files[1]!.bytes.length, 2048);
});

test("a member of exactly the member cap is accepted", () => {
  const r = unpacksTo(tar([{ name: "big.bin", data: new Uint8Array(MAX_SOURCE_MEMBER_BYTES) }]));
  assert.equal(r.files[0]!.bytes.length, MAX_SOURCE_MEMBER_BYTES);
});

// ---------- not TeX ----------

test("a PDF, PostScript, HTML and arbitrary bytes are no_tex_source, also inside a gzip", () => {
  const pdf = enc.encode("%PDF-1.7\n...");
  const ps = enc.encode("%!PS-Adobe-3.0\n...");
  failsWith(pdf, "no_tex_source", "pdf");
  failsWith(ps, "no_tex_source", "postscript");
  failsWith(enc.encode("<!DOCTYPE html><title>Not found</title>"), "no_tex_source", "not_an_archive");
  failsWith(enc.encode("PK\u0003\u0004zip"), "no_tex_source", "not_an_archive");
  failsWith(gzipSync(pdf), "no_tex_source", "pdf");
  failsWith(gzipSync(ps), "no_tex_source", "postscript");
});

test("a gzip of nothing is no_tex_source", () => {
  failsWith(gzipSync(new Uint8Array(0)), "no_tex_source", "empty");
});

// ---------- archive rejections ----------

test("a gzip over the unpacked cap stops at the cap", () => {
  const bomb = gzipSync(new Uint8Array(MAX_SOURCE_UNPACKED_BYTES + 1));
  assert.ok(bomb.length < 1024 * 1024);
  rejected(bomb, "unpacked_too_large");
});

test("a single file over the member cap is rejected", () => {
  rejected(gzipSync(new Uint8Array(MAX_SOURCE_MEMBER_BYTES + 1).fill(0x61)), "member_too_large");
});

test("a truncated gzip and a corrupt gzip are rejected", () => {
  const full = gzipSync(tar([file("a.tex", "a".repeat(5000))]));
  rejected(full.subarray(0, full.length - 20), "bad_gzip");
  const corrupt = Buffer.from(full);
  corrupt[corrupt.length - 12]! ^= 0xff;
  corrupt[12]! ^= 0xff;
  rejected(corrupt, "bad_gzip");
});

test("a truncated tar is rejected: cut inside a header, inside data, and before the end blocks", () => {
  const t = tar([file("a.tex", "a".repeat(2000)), file("b.tex", "b")]);
  rejected(t.subarray(0, 512 + 2048 + 100), "truncated");
  rejected(t.subarray(0, 512 + 1000), "truncated");
  rejected(tar([file("a.tex"), file("b.tex")], false), "truncated");
  rejected(t.subarray(0, t.length - 512), "truncated");
  rejected(t.subarray(0, t.length - 1024 + 100), "truncated");
});

test("a lone zero block followed by more archive is rejected", () => {
  const t = tar([file("a.tex")], false);
  rejected(Buffer.concat([t, new Uint8Array(512), header(file("b.tex")), new Uint8Array(1024)]), "bad_end_marker");
});

test("a bad header checksum is rejected: the first header, a later one, and inside a gzip", () => {
  rejected(tar([{ ...file("a.tex"), badChecksum: true }]), "bad_checksum");
  const later = tar([file("a.tex"), { ...file("b.tex"), badChecksum: true }]);
  rejected(later, "bad_checksum");
  rejected(gzipSync(later), "bad_checksum");
  rejected(gzipSync(tar([{ ...file("a.tex"), badChecksum: true }])), "bad_checksum");
});

test("a size field that is not octal is rejected", () => {
  const t = Buffer.from(tar([file("a.tex")]));
  t.write("9999999\0", 124); // keeps the sum valid only after fixing it, so fix it
  let sum = 0;
  for (let i = 0; i < 512; i++) sum += i >= 148 && i < 156 ? 0x20 : t[i]!;
  t.write(`${sum.toString(8).padStart(6, "0")}\0 `, 148);
  rejected(t, "bad_size");
});

for (const [label, type, reason] of [
  ["a symlink", "2", "entry_type"],
  ["a hard link", "1", "entry_type"],
  ["a character device", "3", "entry_type"],
  ["a block device", "4", "entry_type"],
  ["a FIFO", "6", "entry_type"],
  ["a contiguous file", "7", "entry_type"],
  ["a PAX global header", "g", "entry_type"],
  ["a GNU long link name header", "K", "entry_type"],
] as const) {
  test(`${label} is rejected, also behind a good entry and inside a gzip`, () => {
    const t = tar([file("ok.tex"), { name: "bad", type, linkname: "/etc/passwd" }]);
    rejected(t, reason);
    rejected(gzipSync(t), reason);
  });
}

test("a directory that carries data is rejected", () => {
  rejected(tar([{ name: "d/", type: "5", data: "zz" }]), "dir_with_data");
});

const badPaths: [string, string | Uint8Array, string][] = [
  ["an absolute path", "/etc/cron.d/x", "absolute_path"],
  ["a .. segment", "a/../b.tex", "dotdot_segment"],
  ["a leading .. segment", "../b.tex", "dotdot_segment"],
  ["a . segment", "a/./b.tex", "dot_segment"],
  ["a second leading ./", "././b.tex", "dot_segment"],
  ["an empty segment", "a//b.tex", "empty_segment"],
  ["a trailing slash on a file", "a/b.tex/", "empty_segment"],
  ["a backslash", "a\\b.tex", "backslash"],
  ["a control character", "a\u0007b.tex", "control_character"],
  ["a DEL character", "a\u007fb.tex", "control_character"],
  ["a newline", "a\nb.tex", "control_character"],
  ["a segment that starts with a dash", "a/-rf.tex", "dash_segment"],
  ["a leading dash", "-x.tex", "dash_segment"],
  ["bytes that are not UTF-8", new Uint8Array([0x61, 0xff, 0xfe, 0x2e]), "bad_utf8"],
  ["an empty name", "", "empty_segment"],
  ["a right-to-left override", "a\u202Eb.tex", "format_character"],
  ["a zero-width space", "a\u200Bb.tex", "format_character"],
  ["a byte order mark", "\uFEFFmain.tex", "format_character"],
  ["texmf.cnf", "texmf.cnf", "reserved_name"],
  ["biber.conf in a folder", "sec/biber.conf", "reserved_name"],
  [".latexmkrc", ".latexmkrc", "reserved_name"],
  ["latexmkrc", "latexmkrc", "reserved_name"],
  ["a reserved name in another case", "TeXmf.CNF", "reserved_name"],
  ["a reserved name as a folder", "latexmkrc/x.tex", "reserved_name"],
];
for (const [label, name, reason] of badPaths) {
  test(`${label} is rejected`, () => {
    rejected(tar([file("ok.tex"), { name, data: "x" }]), reason);
  });
}

test("a path over 255 bytes is rejected, counted in bytes, and 255 is accepted", () => {
  rejected(tar([pax(["path", `${"a".repeat(256)}`]), file("s")]), "path_too_long");
  const wide = "é".repeat(128); // 256 bytes, 128 characters
  rejected(tar([pax(["path", wide]), file("s")]), "path_too_long");
  const r = unpacksTo(tar([pax(["path", "a".repeat(255)]), file("s")]));
  assert.equal(r.files[0]!.path.length, 255);
});

test("a path of 17 segments is rejected and 16 is accepted", () => {
  rejected(tar([file(Array.from({ length: 17 }, () => "a").join("/"))]), "too_many_segments");
  unpacksTo(tar([file(Array.from({ length: 16 }, () => "a").join("/"))]));
});

test("a duplicate path is rejected, for files and for directories", () => {
  rejected(tar([file("a.tex"), file("b.tex"), file("a.tex")]), "duplicate_path");
  rejected(tar([file("./a.tex"), file("a.tex")]), "duplicate_path");
  rejected(tar([dir("d/"), dir("d/")]), "duplicate_path");
});

test("two spellings that normalize to the same NFC path are a duplicate", () => {
  const composed = "caf\u00e9.tex";
  const decomposed = "cafe\u0301.tex";
  assert.notEqual(composed, decomposed);
  rejected(tar([file(composed), file(decomposed)]), "duplicate_path");
  rejected(tar([file(decomposed), file(`${composed}/b.tex`)]), "file_is_prefix");
  rejected(tar([file(composed), file(`${decomposed}/b.tex`)]), "file_is_prefix");
  rejected(tar([dir(`${composed}/`), dir(`${decomposed}/`)]), "duplicate_path");
  rejected(tar([file(`d/${decomposed}`), file(`d/${composed}`)]), "duplicate_path");
});

test("a path that is both a file and a directory is rejected, in either order", () => {
  rejected(tar([file("a"), dir("a/")]), "file_dir_conflict");
  rejected(tar([dir("a/"), file("a")]), "file_dir_conflict");
  rejected(tar([file("a/b"), file("a")]), "file_dir_conflict");
});

test("a file that is a prefix of another entry's path is rejected", () => {
  rejected(tar([file("a"), file("a/b.tex")]), "file_is_prefix");
  rejected(tar([file("a"), dir("a/b/")]), "file_is_prefix");
  rejected(tar([file("a"), file("A/b.tex"), file("a/c/d.tex")]), "file_is_prefix");
});

test("a PAX header that sets anything but path is rejected", () => {
  for (const key of ["linkpath", "size", "mtime", "uid", "path.extra"]) {
    rejected(tar([pax(["path", "a.tex"], [key, "1"]), file("s")]), "pax_key");
    rejected(tar([pax([key, "1"]), file("s")]), "pax_key");
  }
});

test("a malformed PAX record, a repeated path, stacked path headers and a dangling one are rejected", () => {
  rejected(tar([{ name: "P", type: "x", data: "0x10 path=a.tex\n" }, file("s")]), "bad_pax");
  rejected(tar([{ name: "P", type: "x", data: "nospaceatall" }, file("s")]), "bad_pax");
  rejected(tar([{ name: "P", type: "x", data: "x path=a.tex\n" }, file("s")]), "bad_pax");
  rejected(tar([{ name: "P", type: "x", data: "15 pathaex.tex\n" }, file("s")]), "bad_pax");
  rejected(tar([{ name: "P", type: "x", data: "5 path=a.tex\n" }, file("s")]), "bad_pax");
  rejected(tar([{ name: "P", type: "x", data: "99 path=a.tex\n" }, file("s")]), "bad_pax");
  rejected(tar([{ name: "P", type: "x", data: "12 path=a.tex" }, file("s")]), "bad_pax");
  rejected(tar([{ name: "P", type: "x", data: "" }, file("s")]), "bad_pax");
  rejected(tar([pax(["path", "a.tex"], ["path", "b.tex"]), file("s")]), "bad_pax");
  rejected(tar([pax(["path", "a.tex"]), pax(["path", "b.tex"]), file("s")]), "stacked_path_headers");
  rejected(tar([file("ok"), pax(["path", "a.tex"])]), "dangling_path_header");
});

test("a path header over its size cap is rejected", () => {
  rejected(tar([{ name: "L", type: "L", size: 100_000 }]), "meta_too_large");
});

test("a member over the member cap is rejected from its header, before any data", () => {
  rejected(tar([{ name: "big", size: MAX_SOURCE_MEMBER_BYTES + 1 }], false), "member_too_large");
});

test("all files together over the unpacked cap are rejected", () => {
  const chunk = new Uint8Array(MAX_SOURCE_MEMBER_BYTES);
  const four = tar([0, 1, 2, 3].map((i) => ({ name: `f${i}`, data: chunk })));
  assert.equal(unpacksTo(four).files.length, 4); // exactly the cap
  const five: Entry[] = [0, 1, 2, 3].map((i) => ({ name: `f${i}`, data: chunk }));
  five.push({ name: "one-more", data: "x" });
  rejected(tar(five), "unpacked_too_large");
});

test("more than the member cap of entries is rejected, directories and empty files included", () => {
  rejected(tar(Array.from({ length: MAX_SOURCE_MEMBERS + 1 }, (_, i) => ({ name: `f${i}` }))), "too_many_members");
  rejected(tar(Array.from({ length: MAX_SOURCE_MEMBERS + 1 }, (_, i) => dir(`d${i}/`))), "too_many_members");
  assert.equal(unpacksTo(tar(Array.from({ length: MAX_SOURCE_MEMBERS }, (_, i) => ({ name: `f${i}` })))).files.length, MAX_SOURCE_MEMBERS);
});

test("the reader stops at the first limit: 2001 empty headers, then a bad checksum, fail for the count", () => {
  const entries: Entry[] = Array.from({ length: MAX_SOURCE_MEMBERS + 1 }, (_, i) => ({ name: `f${i}` }));
  entries.push({ name: "bad", badChecksum: true });
  rejected(tar(entries), "too_many_members");
  // The same archive cut to 2000 headers does reach the bad one.
  rejected(tar([...entries.slice(0, MAX_SOURCE_MEMBERS - 1), entries.at(-1)!]), "bad_checksum");
});

test("the count is checked before the checksum: a bad checksum on the 2001st header fails for the count", () => {
  const entries: Entry[] = Array.from({ length: MAX_SOURCE_MEMBERS }, (_, i) => ({ name: `f${i}` }));
  rejected(tar([...entries, { name: "bad", badChecksum: true }]), "too_many_members");
});

test("paths that differ only in case are duplicates, as on a case-insensitive file system", () => {
  rejected(tar([file("A.tex"), file("a.tex")]), "duplicate_path");
  rejected(tar([file("Main.TEX"), file("main.tex")]), "duplicate_path");
  rejected(tar([file("stra\u00dfe.tex"), file("STRASSE.tex")]), "duplicate_path");
  rejected(tar([dir("Sec/"), file("sec")]), "file_dir_conflict");
  rejected(tar([file("Figs"), file("figs/a.png")]), "file_is_prefix");
  // Each keeps its own spelling when the other is absent.
  assert.deepEqual(unpacksTo(tar([file("Sec/A.tex"), file("sec2/a.tex")])).files.map((f) => f.path), ["Sec/A.tex", "sec2/a.tex"]);
});

test("only zero bytes may follow the end blocks: GNU tar's record padding passes, anything else is trailing data", () => {
  const body = tar([file("main.tex")]);
  const padded = new Uint8Array(10240);
  padded.set(body);
  assert.deepEqual(unpacksTo(padded).files.map((f) => f.path), ["main.tex"]);
  assert.deepEqual(unpacksTo(gzipSync(padded)).files.map((f) => f.path), ["main.tex"]);
  rejected(Buffer.concat([body, enc.encode("x")]), "trailing_data");
  const late = new Uint8Array(padded);
  late[10239] = 1;
  rejected(late, "trailing_data");
  rejected(gzipSync(Buffer.concat([body, tar([file("hidden.tex")])])), "trailing_data");
});

test("a member's data is never read past its limit: a huge declared size with no data fails on the cap, not on missing data", () => {
  rejected(tar([file("ok"), { name: "huge", size: 8 ** 11 - 1 }], false), "member_too_large");
});

// ---------- fetch ----------

type Reply = Response | Error;
const realFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = realFetch;
});

function fakeFetch(replies: Reply[] | ((url: string, n: number) => Reply)) {
  const seen: { url: string; init?: RequestInit }[] = [];
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input instanceof Request ? input.url : input);
    const n = seen.length;
    seen.push({ url, init });
    const r = typeof replies === "function" ? replies(url, n) : (replies[n] ?? new Response("", { status: 500 }));
    if (r instanceof Error) throw r;
    return r;
  }) as typeof fetch;
  return seen;
}
const redirectTo = (location: string, status = 302) => new Response(null, { status, headers: { location } });
const SRC = `https://arxiv.org/src/${ID}`;
const good = () => gzipSync(tar([file("main.tex", "\\documentclass{article}")]));

test("a good download is unpacked and its sha256 is of the downloaded bytes; one request, the right URL, manual redirects", async () => {
  const body = good();
  const seen = fakeFetch([new Response(body)]);
  const r = await fetchArxivSource(ID);
  assert.ok(r.ok);
  if (r.ok) {
    assert.equal(r.kind, "tar");
    assert.equal(r.sha256, createHash("sha256").update(body).digest("hex"));
    assert.deepEqual(r.files.map((f) => f.path), ["main.tex"]);
  }
  assert.equal(seen.length, 1);
  assert.equal(seen[0]!.url, SRC);
  assert.equal(seen[0]!.init?.redirect, "manual");
  assert.deepEqual(seen[0]!.init?.headers, { "user-agent": USER_AGENT, "accept-encoding": "identity" });
  assert.ok(seen[0]!.init?.signal);
});

test("a PDF served as the source is no_tex_source", async () => {
  fakeFetch([new Response(enc.encode("%PDF-1.5\nbody"), { headers: { "content-type": "application/x-eprint-tar" } })]);
  const r = await fetchArxivSource(ID);
  assert.deepEqual(r, { ok: false, code: "no_tex_source", reason: "pdf" });
});

test("an HTML error page served with 200 is no_tex_source, whatever its Content-Type says", async () => {
  fakeFetch([new Response("<html><body>Withdrawn</body></html>", { headers: { "content-type": "application/x-gzip" } })]);
  const r = await fetchArxivSource(ID);
  assert.deepEqual(r, { ok: false, code: "no_tex_source", reason: "not_an_archive" });
});

test("a tar is typed by its bytes even when it is served as text/html", async () => {
  fakeFetch([new Response(tar([file("a.tex")]) as BodyInit, { headers: { "content-type": "text/html" } })]);
  const r = await fetchArxivSource(ID);
  assert.ok(r.ok);
});

test("a response with any Content-Encoding is refused and its body never read", async () => {
  for (const encoding of ["gzip", "x-gzip", "br", "identity"]) {
    let pulled = false;
    const body = new ReadableStream<Uint8Array>({ pull(c) { pulled = true; c.enqueue(good()); c.close(); } }, { highWaterMark: 0 });
    fakeFetch([new Response(body, { headers: { "content-encoding": encoding } })]);
    const r = await fetchArxivSource(ID);
    assert.deepEqual(r, { ok: false, code: "source_fetch_unavailable", reason: "content_encoding" }, encoding);
    assert.equal(pulled, false, `${encoding}: the body was read`);
  }
});

test("a response that is not 200 is never read: an oversized 404 body is unavailable, not too large", async () => {
  fakeFetch([new Response(null, { status: 404, headers: { "content-length": String(MAX_SOURCE_BYTES + 1) } })]);
  assert.deepEqual(await fetchArxivSource(ID), { ok: false, code: "source_fetch_unavailable", reason: "status" });
});

test("each request gets the source timeout", async () => {
  const realTimeout = AbortSignal.timeout;
  const asked: number[] = [];
  AbortSignal.timeout = (ms: number) => {
    asked.push(ms);
    return realTimeout.call(AbortSignal, ms);
  };
  try {
    fakeFetch([redirectTo(SRC), new Response(good())]);
    await fetchArxivSource(ID);
  } finally {
    AbortSignal.timeout = realTimeout;
  }
  assert.deepEqual(asked, [SOURCE_TIMEOUT_MS, SOURCE_TIMEOUT_MS]);
});

for (const status of [403, 404, 410, 500, 204, 304]) {
  test(`status ${status} is source_fetch_unavailable and its body is not read`, async () => {
    fakeFetch([new Response(status === 204 || status === 304 ? null : good(), { status })]);
    const r = await fetchArxivSource(ID);
    assert.deepEqual(r, { ok: false, code: "source_fetch_unavailable", reason: "status" });
  });
}

test("a network error and a timeout are source_fetch_unavailable", async () => {
  fakeFetch([new TypeError("fetch failed")]);
  assert.deepEqual(await fetchArxivSource(ID), { ok: false, code: "source_fetch_unavailable", reason: "network" });
  fakeFetch([Object.assign(new Error("timed out"), { name: "TimeoutError" })]);
  assert.deepEqual(await fetchArxivSource(ID), { ok: false, code: "source_fetch_unavailable", reason: "network" });
});

test("a redirect back to this paper's own source path is followed", async () => {
  const seen = fakeFetch([redirectTo(SRC, 301), redirectTo(`/src/${ID}`, 307), new Response(good())]);
  const r = await fetchArxivSource(ID);
  assert.ok(r.ok);
  assert.equal(seen.length, 3);
});

for (const [label, location] of [
  ["another id", "https://arxiv.org/src/2611.33791v2"],
  ["another paper", "https://arxiv.org/src/2611.99999v1"],
  ["another host", `https://export.arxiv.org/src/${ID}`],
  ["a look-alike host", `https://arxiv.org.evil.example/src/${ID}`],
  ["a host with credentials", `https://user:pw@arxiv.org/src/${ID}`],
  ["a host with a port", `https://arxiv.org:8443/src/${ID}`],
  ["http", `http://arxiv.org/src/${ID}`],
  ["a query string", `${SRC}?token=1`],
  ["a fragment", `${SRC}#x`],
  ["the PDF path", `https://arxiv.org/pdf/${ID}`],
  ["a longer path", `${SRC}/extra`],
  ["a protocol-relative URL to another host", `//example.com/src/${ID}`],
  ["a relative path to another id", "/src/2611.33791v3"],
] as const) {
  test(`a redirect to ${label} is source_fetch_unavailable and is not requested`, async () => {
    const seen = fakeFetch([redirectTo(location), new Response(good())]);
    const r = await fetchArxivSource(ID);
    assert.deepEqual(r, { ok: false, code: "source_fetch_unavailable", reason: "bad_redirect" });
    assert.equal(seen.length, 1);
  });
}

test("a redirect with no Location, or one that is not a URL, is unavailable", async () => {
  fakeFetch([new Response(null, { status: 302 })]);
  assert.equal((await fetchArxivSource(ID)).ok, false);
  fakeFetch([redirectTo("http://[bad")]);
  assert.deepEqual(await fetchArxivSource(ID), { ok: false, code: "source_fetch_unavailable", reason: "bad_redirect" });
});

test("three redirects are followed and a fourth is not", async () => {
  const three = fakeFetch([redirectTo(SRC), redirectTo(SRC), redirectTo(SRC), new Response(good())]);
  assert.ok((await fetchArxivSource(ID)).ok);
  assert.equal(three.length, 4);
  const four = fakeFetch(() => redirectTo(SRC));
  assert.deepEqual(await fetchArxivSource(ID), { ok: false, code: "source_fetch_unavailable", reason: "too_many_redirects" });
  assert.equal(four.length, 4);
});

test("a download over the cap is source_fetch_too_large: by its declared length and by its streamed bytes", async () => {
  fakeFetch([new Response(good(), { headers: { "content-length": String(MAX_SOURCE_BYTES + 1) } })]);
  assert.deepEqual(await fetchArxivSource(ID), { ok: false, code: "source_fetch_too_large", reason: "download_too_large" });
  fakeFetch([new Response(new Uint8Array(MAX_SOURCE_BYTES + 1))]);
  assert.deepEqual(await fetchArxivSource(ID), { ok: false, code: "source_fetch_too_large", reason: "download_too_large" });
  fakeFetch([new Response(new Uint8Array(MAX_SOURCE_BYTES).fill(0x61))]);
  assert.equal((await fetchArxivSource(ID) as { code?: string }).code, "no_tex_source"); // at the cap it is read, then typed
});

test("an archive failure through the fetch is source_rejected with no files", async () => {
  fakeFetch([new Response(tar([file("a.tex"), { name: "l", type: "2", linkname: "x" }]) as BodyInit)]);
  assert.deepEqual(await fetchArxivSource(ID), { ok: false, code: "source_rejected", reason: "entry_type" });
});

for (const id of ["2611.33791", "2611.33791v0", "2611.33791v01", "2611.33791v1/../x", "2611.33791v1?x=1", "../2611.33791v1", "math/0601001v1", "", " 2611.33791v1", "2611.33791v1\n", "2611.33791V1"]) {
  test(`id ${JSON.stringify(id)} throws and nothing is fetched`, async () => {
    const seen = fakeFetch([new Response(good())]);
    await assert.rejects(() => fetchArxivSource(id), /versioned arXiv id/);
    assert.equal(seen.length, 0);
  });
}

test("isSourceRedirect accepts only this id's own https arxiv.org/src path", () => {
  assert.ok(isSourceRedirect(new URL(SRC), ID));
  assert.ok(!isSourceRedirect(new URL(`${SRC}.pdf`), ID));
  assert.ok(!isSourceRedirect(new URL(SRC.replace("https", "http")), ID));
});

// ---------- where the files go ----------

const paperDir = posix.dirname(bundleDir(ID));

test("the source goes to raw/src in the paper folder: a folder of its own, never the paper folder or an ancestor of what the harness keeps there", () => {
  assert.equal(paperDir, `extract/out/${ID}`);
  const dir = sourceDir(ID);
  assert.equal(dir, `${paperDir}/raw/src`);
  for (const kept of ["", "raw", "raw/paper.pdf", "out", "work", "build", "cache", "cache/ocr"]) {
    const k = kept ? `${paperDir}/${kept}` : paperDir;
    assert.notEqual(dir, k);
    assert.ok(!`${k}/`.startsWith(`${dir}/`), `${dir} would hold ${k}`);
  }
  for (const inside of ["out", "work", "build", "cache"]) assert.ok(!dir.startsWith(`${paperDir}/${inside}/`), `${dir} is inside ${inside}/`);
  assert.throws(() => sourceDir("../x"), /versioned arXiv id/);
});

test("a member named for the OCR cache lands under raw/src, and one that climbs out of raw/src is refused", () => {
  const r = unpacksTo(tar([file("main.tex"), file("cache/ocr/x.json", "{}"), file("./cache/ocr/y.json", "{}")]));
  const paths = r.files.map((f) => sourceFilePath(ID, f.path));
  assert.deepEqual(paths, [`${paperDir}/raw/src/main.tex`, `${paperDir}/raw/src/cache/ocr/x.json`, `${paperDir}/raw/src/cache/ocr/y.json`]);
  for (const p of paths) assert.ok(!p.startsWith(`${paperDir}/cache/`), p);
  for (const name of ["../cache/ocr/x.json", "../../cache/ocr/x.json", "../../../cache/ocr/x.json", "a/../../../cache/ocr/x.json"]) {
    rejected(tar([file("main.tex"), file(name)]), "dotdot_segment");
    rejected(tar([pax(["path", name]), file("main.tex")]), "dotdot_segment");
    assert.throws(() => sourceFilePath(ID, name), /dotdot_segment/);
  }
  assert.throws(() => sourceFilePath(ID, `/${paperDir}/cache/ocr/x.json`), /absolute_path/);
  assert.throws(() => sourceFilePath(ID, "./../cache/ocr/x.json"), /dotdot_segment/);
  assert.throws(() => sourceFilePath(ID, "a/./b.tex"), /dot_segment/);
});
