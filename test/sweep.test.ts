import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { lstatSync, mkdirSync, mkdtempSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { INBOX_PDF, INBOX_SEAL, SWEEP_COMMAND } from "../agent/lib/extract-core";
import { EXPECT, MUTANTS, mutate, runCases } from "./support/sweep-cases";

/**
 * The sweep and the seal run in the sandbox with its full capabilities, so these tests run them for real, as root,
 * on Linux: the sweep against processes in PID namespaces of their own (test/support/sweep_cases.sh), the seal
 * against files in a scratch folder. They need sudo without a password, which CI's runner has; elsewhere they are
 * skipped, but never on CI, where a missing sudo fails them.
 */
const linux = process.platform === "linux";
const sudo = linux && spawnSync("sudo", ["-n", "true"]).status === 0;
const ci = process.env.GITHUB_ACTIONS === "true";
const skip = !sudo && !ci && (linux ? "no sudo without a password on this machine" : "Linux only");

test("CI runs the sweep and seal tests rather than skipping them", { skip: !ci && "not on CI" }, () => {
  assert.ok(linux, "CI runs on Linux");
  assert.ok(sudo, "sudo -n works on CI's runner");
});

test("each mutant's text is in the sweep exactly once", () => {
  for (const m of MUTANTS) assert.notEqual(mutate(m), SWEEP_COMMAND, m.name);
});

test("the sweep kills what earlier commands left, passes over zombies, and fails while processes remain", { skip }, () => {
  const got = runCases(SWEEP_COMMAND);
  assert.deepEqual(Object.keys(got).sort(), Object.keys(EXPECT).sort(), JSON.stringify(got));
  for (const [name, expect] of Object.entries(EXPECT)) {
    const o = got[name];
    assert.ok(o, `the ${name} case printed nothing`);
    assert.equal(expect(o), null, `${name}: ${JSON.stringify(o)}`);
  }
});

test("each change to the sweep below is caught by a case", { skip }, () => {
  for (const m of MUTANTS) {
    const got = runCases(mutate(m), [m.caught])[m.caught];
    assert.ok(got, `${m.name}: the ${m.caught} case printed nothing`);
    assert.notEqual(EXPECT[m.caught](got), null, `${m.name} passes the ${m.caught} case: ${JSON.stringify(got)}`);
  }
});

/** Runs a seal's text as root with the inbox at `inbox`; returns its exit status. */
function seal(text: string, inbox: string): number | null {
  return spawnSync("sudo", ["-n", "/bin/bash", "-c", text.replaceAll(INBOX_PDF, inbox)], { encoding: "utf8", timeout: 30_000 }).status;
}

/** The seal's cases, each in a fresh scratch folder; returns why the seal's text failed one, or null. */
function sealFails(text: string): string | null {
  const dir = mkdtempSync(join(tmpdir(), "seal-"));
  try {
    // a plain file becomes root's and read-only
    const plain = join(dir, "plain.pdf");
    writeFileSync(plain, "%PDF-1.4\n");
    if (seal(text, plain) !== 0) return "the seal failed on a plain file";
    const st = statSync(plain);
    if (st.uid !== 0 || st.gid !== 0 || (st.mode & 0o7777) !== 0o444) return `a sealed file is ${st.uid}:${st.gid} ${(st.mode & 0o7777).toString(8)}`;
    // a symlink fails it, and what it points to stays as it was
    const target = join(dir, "target");
    writeFileSync(target, "x");
    const link = join(dir, "link.pdf");
    symlinkSync(target, link);
    const before = statSync(target);
    if (seal(text, link) === 0) return "the seal passed a symlink";
    const after = statSync(target);
    if (after.uid !== before.uid || after.mode !== before.mode) return "the seal changed a symlink's target";
    // as do a folder and a missing file
    const folder = join(dir, "folder.pdf");
    mkdirSync(folder);
    if (seal(text, folder) === 0) return "the seal passed a folder";
    if (lstatSync(folder).uid !== before.uid) return "the seal changed a folder";
    if (seal(text, join(dir, "missing.pdf")) === 0) return "the seal passed a missing file";
    return null;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test("the seal makes the inbox's plain file root's and read-only, and fails on anything else", { skip }, () => {
  assert.equal(sealFails(INBOX_SEAL), null);
  const cuts: [string, string][] = [
    [`test ! -L ${INBOX_PDF} && `, "the symlink test removed"],
    [`test -f ${INBOX_PDF} && `, "the plain-file test removed"],
    [` && /usr/bin/chmod 0444 ${INBOX_PDF}`, "the chmod removed"],
  ];
  for (const [from, name] of cuts) {
    assert.equal(INBOX_SEAL.split(from).length, 2, name);
    assert.notEqual(sealFails(INBOX_SEAL.replace(from, "")), null, name);
  }
});
