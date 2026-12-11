import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { basename, dirname, join, relative, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { hasPython, runPython } from "./support/python";

/**
 * The vendored paper-extract harness keeps only `run`, `worklist` and `read`, and it starts other programs only
 * through harness/safe_exec.py. These tests fail if a removed command, module or setting comes back, or if a module
 * starts a program some other way. The smoke run in the extractor's sandbox template checks the same at run time.
 */
const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const VENDOR = join(ROOT, "agent/subagents/extractor/sandbox/workspace/paper_extract");
const HARNESS = join(VENDOR, "harness");

const walk = (dir: string): string[] =>
  readdirSync(dir, { withFileTypes: true }).flatMap((e) =>
    e.name === "__pycache__" ? [] : e.isDirectory() ? walk(join(dir, e.name)) : [join(dir, e.name)],
  );
const FILES = walk(VENDOR);
const TEXT_FILES = FILES.filter((p) => !/\.(pdf|png)$/i.test(p));
const rel = (p: string) => relative(VENDOR, p);
const read = (p: string) => readFileSync(p, "utf8");

test("the CLI has only the run, worklist and read subcommands", () => {
  const cli = read(join(HARNESS, "cli.py"));
  const subcommands = [...cli.matchAll(/add_parser\(\s*"([^"]+)"/g)].map((m) => m[1]);
  assert.deepEqual(subcommands, ["run", "worklist", "read"]);
});

test("removed modules and settings stay removed", () => {
  const removedModules = ["claude_reader.py", "codex_reader.py", "extract_table.py", "test_extract_table.py"];
  assert.deepEqual(FILES.filter((p) => removedModules.includes(basename(p))).map(rel), []);
  // Settings that named an agent command, a chart-reader command, a model API or a path to run tesseract or
  // ocrmypdf from.
  const removedNames = [
    "PAPER_EXTRACT_AGENT",
    "PAPER_EXTRACT_READER",
    "OPENROUTER_API_KEY",
    "openrouter.ai",
    "PAPER_EXTRACT_TESSERACT",
    "PAPER_EXTRACT_OCRMYPDF",
    "--agent-cmd",
  ];
  const found = TEXT_FILES.flatMap((p) => removedNames.filter((n) => read(p).includes(n)).map((n) => `${rel(p)}: ${n}`));
  assert.deepEqual(found, []);
  // VENDORED.md names the removed subcommand; no code or other doc does. The hyphenation word list
  // (harness/data/en_US.txt, SCOWL) lists "decompose" as an English word, and is not code or a doc.
  const WORD_LIST = "harness/data/en_US.txt";
  const decompose = TEXT_FILES.filter(
    (p) => basename(p) !== "VENDORED.md" && rel(p) !== WORD_LIST && /decompose/i.test(read(p)),
  ).map(rel);
  assert.deepEqual(decompose, []);
});

test("the harness package installs the word list hyphenation.py reads", () => {
  // setuptools installs only .py files from a package unless package-data names the others
  assert.match(read(join(VENDOR, "pyproject.toml")),
    /^\[tool\.setuptools\.package-data\]\n(?:#.*\n)*harness = \[(?:"[^"\n]*", )*"data\/\*"(?:, "[^"\n]*")*\]$/m);
  assert.ok(FILES.includes(join(HARNESS, "data/en_US.txt")));
});

test("only safe_exec.py starts other programs", () => {
  const spawn =
    /\bsubprocess\b|\bPopen\b|\bos\.(?:system|popen|exec[a-z]*|spawn[a-z]*|posix_spawn[a-z]*|fork[a-z]*)\b|\bpty\b|\bmultiprocessing\b|create_subprocess|\bshutil\.which\b/;
  const python = FILES.filter((p) => p.endsWith(".py"));
  assert.ok(python.some((p) => basename(p) === "safe_exec.py"));
  assert.deepEqual(python.filter((p) => basename(p) !== "safe_exec.py" && spawn.test(read(p))).map(rel), []);
});

test("the TeX route runs pandoc with --sandbox", () => {
  // one call, with safe_exec's one argv for pandoc; safe_exec refuses any other (test/build-tex.test.ts)
  const src = read(join(HARNESS, "assemble.py"));
  assert.equal([...src.matchAll(/safe_exec\.run\(safe_exec\.pandoc_argv\(/g)].length, 1);
  assert.doesNotMatch(src, /"pandoc"/);
  assert.match(read(join(HARNESS, "safe_exec.py")), /return \["pandoc", \*PANDOC_RTS, "--sandbox", src, /);
});

test("safe_exec allows the harness's own Python and a fixed list of tools from PATH", () => {
  const src = read(join(HARNESS, "safe_exec.py"));
  const block = /^TOOLS = frozenset\(\{([\s\S]*?)\}\)/m.exec(src);
  assert.ok(block, "TOOLS is a frozenset literal");
  const tools = [...block[1]!.matchAll(/"([^"]+)"/g)].map((m) => m[1]).sort();
  assert.deepEqual(tools, ["biber", "bibtex", "docling", "ocrmypdf", "pandoc", "pdfinfo", "pdflatex", "pdftoppm", "tesseract", "xelatex"]);
  assert.match(src, /if kwargs\.get\("shell"\):\n\s+raise PermissionError/);
  assert.match(src, /for key in \("executable", "preexec_fn"\):\n\s+if key in kwargs:\n\s+raise PermissionError/);
  assert.match(src, /if exe != sys\.executable:/);
  assert.match(src, /if exe not in \(name, path\):\n\s+raise PermissionError/);
});

test("after kill_children_on_exit, safe_exec starts programs only from the main thread", { skip: !hasPython && "no python3 on this machine" }, () => {
  // Linux sends the parent-death signal when the thread that started a program ends, so a program started from a pool
  // thread would be stopped when that thread ends. The refusal holds on every system, whether or not it has the signal.
  const script = `
import sys, threading
sys.path.insert(0, sys.argv[1])
from harness import safe_exec
def from_thread():
    out = []
    def go():
        try:
            out.append(safe_exec.run([sys.executable, "-c", "print(1)"], capture_output=True, text=True).stdout.strip())
        except PermissionError as e:
            out.append(str(e))
    t = threading.Thread(target=go)
    t.start()
    t.join()
    return out[0]
print(from_thread())
safe_exec.kill_children_on_exit()
print(from_thread())
print(safe_exec.run([sys.executable, "-c", "print(2)"], capture_output=True, text=True).stdout.strip())
`;
  const r = runPython(["-c", script, VENDOR]);
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(r.stdout.trim().split("\n"), [
    "1",
    "after kill_children_on_exit(), programs start only from the main thread",
    "2",
  ]);
});

test("safe_exec refuses a shell, another executable and a preexec_fn, and runs the harness's own Python", { skip: !hasPython && "no python3 on this machine" }, () => {
  // runPython starts python3 -I -B: -I ignores the environment and the user site; -B writes no __pycache__ into the
  // template's workspace.
  const script = `
import sys
sys.path.insert(0, sys.argv[1])
from harness import safe_exec
def refused(cmd, **kw):
    try:
        safe_exec.run(cmd, capture_output=True, **kw)
    except PermissionError as e:
        return str(e)
    return None
print(refused([sys.executable, "-c", "pass"], executable="/bin/sh"))
print(refused([sys.executable, "-c", "pass"], preexec_fn=print))
print(refused([sys.executable, "-c", "pass"], shell=True))
print(refused(["sh", "-c", "true"]))
print(safe_exec.run([sys.executable, "-c", "print(42)"], capture_output=True, text=True).stdout.strip())
`;
  const r = runPython(["-c", script, VENDOR]);
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(r.stdout.trim().split("\n"), [
    "executable= is not allowed",
    "preexec_fn= is not allowed",
    "a shell is not allowed",
    "not an allowed tool: 'sh'",
    "42",
  ]);
});
