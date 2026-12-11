import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { closeSync, mkdtempSync, openSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import * as core from "../agent/lib/extract-core";
import { hasPython, runPython } from "./support/python";

/**
 * The seccomp filter every extraction command runs under (workspace/seccomp_filter.py, loaded by setpriv
 * --seccomp-filter). The build writes it from source and installs it only if its SHA-256 matches the one pinned in
 * extract-core.ts and sandbox.ts; this file holds the program to what it is meant to do by running it on a small BPF
 * evaluator, and checks that each way of weakening the source changes what the program returns.
 */
const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const BUILDER = join(ROOT, "agent/subagents/extractor/sandbox/workspace/seccomp_filter.py");
const AARCH64_SHA256 = "f0546ae735ed294261a5979d51c4f7d2eb0b8dc4d143cf7b6beaa19789654704";

const ALLOW = 0x7fff0000;
const KILL_PROCESS = 0x80000000;
const errno = (n: number) => 0x00050000 | n;
const EAFNOSUPPORT = 97;
const ENOSYS = 38;

/** Runs the builder as the build does, with its output written straight to a file, and returns the bytes. */
function build(machine: string, source = BUILDER): Buffer {
  const dir = mkdtempSync(join(tmpdir(), "seccomp-"));
  const out = join(dir, "filter.bpf");
  const fd = openSync(out, "w");
  try {
    const r = runPython([source, machine], { stdio: ["ignore", fd, "pipe"] });
    assert.equal(r.status, 0, r.stderr);
    return readFileSync(out);
  } finally {
    closeSync(fd);
    rmSync(dir, { recursive: true, force: true });
  }
}

type Data = { nr: number; arch: number; arg0: number };

/**
 * Runs a classic BPF program as seccomp would, on the four instructions the filter uses (any other is an error), after
 * the checks the kernel makes when it loads one: at most 4096 instructions, every jump forward and inside the program,
 * and a return at the end.
 */
function evaluate(program: Buffer, data: Data): number {
  assert.equal(program.length % 8, 0, "whole instructions");
  const count = program.length / 8;
  assert.ok(count > 0 && count <= 4096);
  const at = (i: number) => ({ op: program.readUInt16LE(i * 8), jt: program[i * 8 + 2]!, jf: program[i * 8 + 3]!, k: program.readUInt32LE(i * 8 + 4) });
  assert.equal(at(count - 1).op, 0x06, "ends with a return");
  for (let i = 0; i < count; i++) {
    const { op, jt, jf } = at(i);
    if (op === 0x15 || op === 0x35) assert.ok(i + 1 + Math.max(jt, jf) < count, `jump at ${i} stays inside`);
  }
  const word = (offset: number) => {
    if (offset === 0) return data.nr;
    if (offset === 4) return data.arch;
    if (offset === 16) return data.arg0;
    throw new Error(`load from offset ${offset}`);
  };
  let a = 0;
  for (let pc = 0; pc < count; ) {
    const { op, jt, jf, k } = at(pc);
    if (op === 0x20) {
      a = word(k);
      pc += 1;
    } else if (op === 0x15) pc += 1 + (a === k ? jt : jf);
    else if (op === 0x35) pc += 1 + (a >>> 0 >= k ? jt : jf);
    else if (op === 0x06) return k >>> 0;
    else throw new Error(`opcode ${op.toString(16)} at ${pc}`);
  }
  throw new Error("ran off the end");
}

const MACHINES = {
  x86_64: { arch: 0xc000003e, other: 0x40000003, socket: 41, socketpair: 53, calls: [0, 1, 2, 56, 59, 257, 424, 434, 435, 439] },
  aarch64: { arch: 0xc00000b7, other: 0x40000028, socket: 198, socketpair: 199, calls: [56, 57, 63, 64, 220, 221, 424, 434, 435, 439] },
} as const;
type Machine = keyof typeof MACHINES;

/** What the filter must return, as (what it is, seccomp_data, expected) cases for one machine. */
function cases(machine: Machine): [string, Data, number][] {
  const m = MACHINES[machine];
  const at = (nr: number, arg0 = 0, arch: number = m.arch): Data => ({ nr, arch, arg0 });
  const out: [string, Data, number][] = [];
  for (const nr of [...m.calls, m.socket, 425]) out.push([`another architecture's call ${nr}`, at(nr, 2, m.other), KILL_PROCESS]);
  for (const nr of m.calls) out.push([`call ${nr}`, at(nr), ALLOW]);
  for (const fam of [1, 2, 10]) out.push([`socket(${fam})`, at(m.socket, fam), ALLOW]);
  // AF_UNSPEC, AF_NETLINK, AF_PACKET, AF_VSOCK, AF_XDP, and families past the last one
  for (const fam of [0, 3, 16, 17, 40, 44, 46, 255, 0x10002, 0xffffffff]) out.push([`socket(${fam})`, at(m.socket, fam), errno(EAFNOSUPPORT)]);
  out.push(["socketpair(AF_UNIX)", at(m.socketpair, 1), ALLOW]);
  for (const fam of [0, 2, 10, 16, 40]) out.push([`socketpair(${fam})`, at(m.socketpair, fam), errno(EAFNOSUPPORT)]);
  for (const nr of [425, 426, 427, 438]) out.push([`call ${nr}`, at(nr), errno(ENOSYS)]);
  if (machine === "x86_64") {
    // x32: the same numbers with bit 30 set, socket's included
    for (const nr of [0x40000000, 0x40000000 + 41, 0x40000000 + 425, 0x7fffffff, 0xffffffff]) out.push([`x32 call ${nr}`, at(nr, 1), KILL_PROCESS]);
  }
  return out;
}

function failing(program: Buffer, machine: Machine): string[] {
  return cases(machine).flatMap(([what, data, want]) => {
    const got = evaluate(program, data);
    return got === want ? [] : [`${what}: ${got.toString(16)}, not ${want.toString(16)}`];
  });
}

test("the seccomp filter the build writes is the one the wrapper checks for, and does what it is meant to", { skip: !hasPython && "no python3" }, () => {
  const x86 = build("x86_64");
  assert.equal(createHash("sha256").update(x86).digest("hex"), core.SECCOMP_SHA256);
  assert.equal(x86.length, 22 * 8);
  assert.deepEqual(failing(x86, "x86_64"), []);
  // the arm64 program, for a check on an arm64 machine; the build never writes it
  const arm = build("aarch64");
  assert.equal(createHash("sha256").update(arm).digest("hex"), AARCH64_SHA256);
  assert.deepEqual(failing(arm, "aarch64"), []);
  // one machine's program kills every call from the other
  for (const [what, data] of cases("aarch64")) assert.equal(evaluate(x86, data), KILL_PROCESS, what);
  for (const [what, data] of cases("x86_64")) assert.equal(evaluate(arm, data), KILL_PROCESS, what);
  // anything but the two machines is refused, and writes nothing
  const r = runPython([BUILDER, "i386"]);
  assert.notEqual(r.status, 0);
  assert.equal(r.stdout, "");
});

test("each way of weakening the filter's source changes what it returns", { skip: !hasPython && "no python3" }, () => {
  const source = readFileSync(BUILDER, "utf8");
  const mutants: [string, string, string][] = [
    ["the arch check removed", '    ins(JEQ_K, arch, 0, "kill")\n', ""],
    ["the arch check passes everything", 'ins(JEQ_K, arch, 0, "kill")', "ins(JEQ_K, arch, 0, 0)"],
    ["the x32 check removed", '        ins(JGE_K, 0x40000000, "kill", 0)\n', "        pass\n"],
    ["AF_VSOCK allowed", '    ins(JEQ_K, AF_INET6, "allow", 0)\n', '    ins(JEQ_K, AF_INET6, "allow", 0)\n    ins(JEQ_K, 40, "allow", 0)\n'],
    ["any socket family allowed", "    ins(RET_K, RET_ERRNO | EAFNOSUPPORT)\n    label(\"socketpair\")", '    ins(RET_K, RET_ALLOW)\n    label("socketpair")'],
    ["socketpair unchecked", '    ins(JEQ_K, socketpair_nr, "socketpair", 0)\n', ""],
    ["io_uring_setup allowed", "NOSYS_CALLS = (425, 426, 427, 438)", "NOSYS_CALLS = (426, 427, 438)"],
    ["pidfd_getfd allowed", "NOSYS_CALLS = (425, 426, 427, 438)", "NOSYS_CALLS = (425, 426, 427)"],
    ["refused calls allowed", "    ins(RET_K, RET_ERRNO | ENOSYS)", "    ins(RET_K, RET_ALLOW)"],
    ["a refusal that kills nothing", "    ins(RET_K, RET_KILL_PROCESS)", "    ins(RET_K, RET_ALLOW)"],
    ["the wrong argument read", "NR, ARCH, ARG0 = 0, 4, 16", "NR, ARCH, ARG0 = 0, 4, 20"],
  ];
  const dir = mkdtempSync(join(tmpdir(), "seccomp-mutants-"));
  try {
    for (const [what, from, to] of mutants) {
      assert.equal(source.split(from).length, 2, `${what}: the text to change appears once`);
      const mutant = join(dir, "seccomp_filter.py");
      writeFileSync(mutant, source.replace(from, to));
      const program = build("x86_64", mutant);
      assert.notEqual(createHash("sha256").update(program).digest("hex"), core.SECCOMP_SHA256, `${what}: the pinned hash changes`);
      // the evaluator refusing the program outright (a jump that leaves it, a load it doesn't know) counts too
      let failed: string[];
      try {
        failed = failing(program, "x86_64");
      } catch (e) {
        failed = [String(e)];
      }
      assert.ok(failed.length > 0, `${what} passes every case`);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
