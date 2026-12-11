import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { linkSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { afterEach, test } from "node:test";
import { fileURLToPath } from "node:url";
import { hasPython, runPython } from "./support/python";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const JAIL = join(ROOT, "agent/subagents/extractor/sandbox/workspace/paper_jail");
const temps: string[] = [];
afterEach(() => {
  for (const d of temps.splice(0)) rmSync(d, { recursive: true, force: true });
});
const uid = process.getuid!();

function tree(files: Record<string, string>): string {
  const dir = mkdtempSync(join(tmpdir(), "paper-desk-jail-"));
  temps.push(dir);
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), text);
  }
  return dir;
}

function listing(dir: string, owner = uid): { status: number | null; out: { ok: boolean; entries?: unknown[]; refused?: string } } {
  const r = runPython([join(JAIL, "listing.py"), dir, String(owner)]);
  return { status: r.status, out: JSON.parse(r.stdout) };
}

/**
 * paper-jail's listing is the only view of out/ the server reads before it reads a file: every entry is matched by
 * name, type, owner and links, from out/ down, without following a link at any depth, and the output is JSON.
 */
test("the listing gives folders and files with their sizes, sorted, as JSON", { skip: !hasPython }, () => {
  const dir = tree({ "paper.md": "abc", "parts/01-intro.md": "x", "tables/table-1.csv": "1,2", "figures/fig1.json": "{}" });
  const { status, out } = listing(dir);
  assert.equal(status, 0);
  assert.deepEqual(out, {
    ok: true,
    entries: [
      { path: "figures", type: "d", bytes: 0 },
      { path: "figures/fig1.json", type: "f", bytes: 2 },
      { path: "paper.md", type: "f", bytes: 3 },
      { path: "parts", type: "d", bytes: 0 },
      { path: "parts/01-intro.md", type: "f", bytes: 1 },
      { path: "tables", type: "d", bytes: 0 },
      { path: "tables/table-1.csv", type: "f", bytes: 3 },
    ],
  });
});

test("the listing refuses a link, a hard-linked file, another owner and a special file", { skip: !hasPython }, () => {
  const cases: [string, (d: string) => void, RegExp][] = [
    ["a symlinked file", (d) => symlinkSync("/etc/hosts", join(d, "evil.md")), /evil\.md: not a regular file/],
    ["a symlinked folder", (d) => symlinkSync("/etc", join(d, "parts2")), /parts2: not a regular file/],
    ["a symlinked folder partway down", (d) => { mkdirSync(join(d, "x")); symlinkSync("/etc", join(d, "x", "y")); }, /x\/y: not a regular file/],
    ["a hard link", (d) => linkSync(join(d, "paper.md"), join(d, "copy.md")), /2 links/],
    ["a FIFO", (d) => { const r = spawnSync("mkfifo", [join(d, "pipe")]); assert.equal(r.status, 0); }, /pipe: not a regular file/],
  ];
  for (const [name, make, reason] of cases) {
    const dir = tree({ "paper.md": "abc" });
    make(dir);
    const { status, out } = listing(dir);
    assert.equal(status, 1, name);
    assert.equal(out.ok, false, name);
    assert.match(out.refused!, reason, name);
  }
  const dir = tree({ "paper.md": "abc" });
  const { status, out } = listing(dir, uid + 1);
  assert.equal(status, 1);
  assert.match(out.refused!, new RegExp(`owner ${uid}, not ${uid + 1}`));
});

test("the listing refuses a name outside the pattern, and no name shapes its output", { skip: !hasPython }, () => {
  for (const name of ["a\nb.md", 'quote".md', ".hidden", "-dash", "naïve.md", "a..b", "x".repeat(129), "tab\t.md", "back\\slash"]) {
    const dir = tree({ "paper.md": "abc" });
    writeFileSync(join(dir, name), "x");
    const r = runPython([join(JAIL, "listing.py"), dir, String(uid)]);
    assert.equal(r.status, 1, JSON.stringify(name));
    assert.equal(r.stdout.trim().split("\n").length, 1, JSON.stringify(name));
    const out = JSON.parse(r.stdout);
    assert.equal(out.ok, false);
    assert.match(out.refused, /name outside the allowed pattern/);
    assert.doesNotMatch(r.stdout, /[^\x20-\x7e\n]/, "the output is ASCII");
  }
});

test("the listing refuses a tree deeper than four levels or a top that is a link", { skip: !hasPython }, () => {
  const deep = tree({ "a/b/c/d/e.md": "x" });
  assert.match(listing(deep).out.refused!, /deeper than 4 levels/);
  const real = tree({ "paper.md": "abc" });
  const parent = tree({});
  symlinkSync(real, join(parent, "out"));
  const r = runPython([join(JAIL, "listing.py"), join(parent, "out"), String(uid)]);
  assert.equal(r.status, 1);
  assert.match(JSON.parse(r.stdout).refused, /ELOOP|ENOTDIR|errno/);
});

/**
 * The validate stage writes check/bundle-hashes.json from out/ and its own report and verdict. The server uploads a
 * file only when its bytes hash to the entry here.
 */
test("the hash step hashes out/ and validate's own report and verdict", { skip: !hasPython }, () => {
  const paper = tree({
    "out/paper.md": "body",
    "out/parts/p1.md": "part",
    "check/validation_report.md": "**Verdict: PASS**\n",
    "check/verdict.json": '{"verdict":"PASS"}',
  });
  const r = runPython([join(JAIL, "seal.py"), paper, String(uid)]);
  assert.equal(r.status, 0, r.stderr);
  const sha = (s: string) => createHash("sha256").update(s).digest("hex");
  const m = JSON.parse(readFileSync(join(paper, "check/bundle-hashes.json"), "utf8"));
  assert.deepEqual(m, {
    ok: true,
    out: { "paper.md": { bytes: 4, sha256: sha("body") }, "parts/p1.md": { bytes: 4, sha256: sha("part") } },
    check: {
      "validation_report.md": { bytes: 18, sha256: sha("**Verdict: PASS**\n") },
      "verdict.json": { bytes: 18, sha256: sha('{"verdict":"PASS"}') },
    },
  });
  assert.equal(statSync(join(paper, "check/bundle-hashes.json")).mode & 0o777, 0o600);
});

test("the hash step writes a refusal, never a partial manifest", { skip: !hasPython }, () => {
  const noVerdict = tree({ "out/paper.md": "body", "check/validation_report.md": "x" });
  let r = runPython([join(JAIL, "seal.py"), noVerdict, String(uid)]);
  assert.equal(r.status, 1);
  assert.deepEqual(JSON.parse(readFileSync(join(noVerdict, "check/bundle-hashes.json"), "utf8")), { ok: false, refused: "check/verdict.json is missing" });
  const linked = tree({ "out/paper.md": "body", "check/validation_report.md": "x", "check/verdict.json": "{}" });
  symlinkSync("/etc/hosts", join(linked, "out/hosts.md"));
  r = runPython([join(JAIL, "seal.py"), linked, String(uid)]);
  assert.equal(r.status, 1);
  const m = JSON.parse(readFileSync(join(linked, "check/bundle-hashes.json"), "utf8"));
  assert.equal(m.ok, false);
  assert.match(m.refused, /hosts\.md: not a regular file/);
  assert.equal(m.out, undefined);
});

/** paper-jail checks its arguments before it touches anything: a bad step, id, route, rerun word or folder exits 2. */
test("paper-jail refuses a bad step, id, route or folder before doing anything", () => {
  const bad = [
    [],
    ["bogus"],
    ["stage"],
    ["stage", "1234.5678"],
    ["stage", "../x"],
    ["stage", "2401.00001v1/../x"],
    ["stage", "2401.00001v1", "extra"],
    ["stage", "2401.00001v1\n"],
    ["run", "2401.00001v1", "TeX"],
    ["run", "2401.00001v1", "latex"],
    ["run", "2401.00001v1"],
    // the fallback rerun takes one fixed word, on the PDF route only
    ["run", "2401.00001v1", "auto", "tex_verdict"],
    ["run", "2401.00001v1", "tex", "tex_verdict"],
    ["run", "2401.00001v1", "tex", "pdf"],
    ["run", "2401.00001v1", "pdf", "tex_verdict2"],
    ["run", "2401.00001v1", "pdf", "--fallback-reason"],
    ["run", "2401.00001v1", "pdf", "tex_verdict", "x"],
    ["list", "2401.00001v1", "raw"],
    ["list", "2401.00001v1", "../check"],
    ["agent-files", "2401.00001v0"],
    // reassembly takes the route the caller kept, and auto is never one
    ["assemble-validate", "2401.00001v1"],
    ["assemble-validate", "2401.00001v1", "auto"],
    ["assemble-validate", "2401.00001v1", "tex", "pdf"],
    ["selftest", "2401.00001v1", "sh"],
    ["reset", "now"],
  ];
  for (const args of bad) {
    const r = spawnSync("bash", [join(JAIL, "paper-jail"), ...args], { encoding: "utf8", env: { PATH: "/usr/bin:/bin" } });
    assert.equal(r.status, 2, JSON.stringify(args));
    assert.match(r.stderr, /^paper-jail: usage:/, JSON.stringify(args));
  }
});

test("the jail's shell scripts parse", () => {
  for (const f of ["paper-jail", "jail-enter", "tex-view", "jail-smoke"]) {
    const r = spawnSync("bash", ["-n", join(JAIL, f)], { encoding: "utf8" });
    assert.equal(r.status, 0, `${f}: ${r.stderr}`);
    assert.equal(statSync(join(JAIL, f)).mode & 0o111, 0o111, `${f} is executable`);
  }
});

/** jailcheck.py's capability check refuses each wrong or missing field: the smoke run's control. */
test("the jail's status check refuses each synthetic bad status", { skip: !hasPython }, () => {
  const r = runPython([join(JAIL, "jailcheck.py"), "status-controls"]);
  assert.equal(r.status, 0, r.stderr || r.stdout);
});

/** jailcheck.py's helpers, run on synthetic input: the mount flags of the mount that holds a path, and the OCR cache. */
function jailcheck(code: string): { status: number | null; stdout: string; stderr: string } {
  const dir = tree({ "t.py": `import json, sys\nsys.path.insert(0, sys.argv[1])\nimport jailcheck\n${code}\n` });
  return runPython([join(dir, "t.py"), JAIL]);
}

test("the mount check reads the visible mount that holds each path", { skip: !hasPython }, () => {
  const r = jailcheck(String.raw`
info = "\n".join([
    "22 1 8:1 / / rw,relatime - xfs /dev/root rw",
    "30 22 7:0 / /w/out/x rw,nosuid,nodev,noexec,nosymfollow - ext4 /dev/loop0 rw",
    "31 30 7:0 /work /w/out/x/work rw,nosuid,nodev,noexec,nosymfollow - ext4 /dev/loop0 rw",
    "32 30 7:0 /work /w/out/x/work ro,nosuid,nodev,noexec - ext4 /dev/loop0 rw",
    "33 22 0:5 / /a\\040b rw,noexec - tmpfs tmpfs rw",
])
print(json.dumps({p: sorted(jailcheck.mount_flags(p, info)) for p in ["/w/out/x/raw", "/w/out/x/work/f", "/w/out/xy", "/a b/c", "/"]}))`);
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(JSON.parse(r.stdout), {
    "/w/out/x/raw": ["nodev", "noexec", "nosuid", "nosymfollow", "rw"],
    // stacked mounts: the last listed is the visible one
    "/w/out/x/work/f": ["nodev", "noexec", "nosuid", "ro"],
    // a mount point holds a path only at a path boundary
    "/w/out/xy": ["relatime", "rw"],
    "/a b/c": ["noexec", "rw"],
    "/": ["relatime", "rw"],
  });
});

test("the OCR cache check sees each way to plant a result, and each refusal", { skip: !hasPython || uid === 0 }, () => {
  const base = tree({});
  const r = jailcheck(String.raw`
import os
d = os.path.join(sys.argv[2], "cache", "ocr")
ok = jailcheck.cache_ops(d, "ok")
os.chmod(os.path.join(sys.argv[2], "cache"), 0)
try:
    closed = jailcheck.cache_ops(d, "EACCES")
finally:
    os.chmod(os.path.join(sys.argv[2], "cache"), 0o700)
print(json.dumps({"ok": ok, "closed": closed, "entries": sorted(n.split("-")[0] for n in os.listdir(d))}))`.replaceAll("sys.argv[2]", JSON.stringify(base)));
  assert.equal(r.status, 0, r.stderr);
  // every operation worked where it may, and every one failed with EACCES where it may not
  assert.deepEqual(JSON.parse(r.stdout), { ok: {}, closed: {}, entries: ["c", "entry.json", "s"] });
});

/** The paper image's sizes and mount options, where jail-smoke's sed reads them, and the folder jail-enter hides. */
test("paper-jail's image constants, and the folder every jail hides", () => {
  const src = readFileSync(join(JAIL, "paper-jail"), "utf8");
  const constant = (name: string) => src.match(new RegExp(`^readonly .*\\b${name}=([^ \\n]*)`, "m"))?.[1];
  assert.equal(constant("IMAGE_BYTES"), String(4 * 2 ** 30));
  assert.equal(constant("IMAGE_INODES"), "65536");
  assert.equal(constant("RESERVE_BYTES"), String(2 * 2 ** 30));
  assert.equal(constant("MOUNT_OPTS"), "nosuid,nodev,noexec,nosymfollow");
  assert.equal(constant("IMAGE_HOME"), "/var/lib/paper-jail");
  assert.equal(src.match(/^readonly RESERVE_BYTES=/gm)?.length, 1, "the smoke's guard copy changes this one line");
  assert.match(readFileSync(join(JAIL, "jail-enter"), "utf8"), /^mount -t tmpfs -o ro,nosuid,nodev,noexec,mode=000,[^ ]* tmpfs \/var\/lib\/paper-jail$/m);
});
