import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { mock, test } from "node:test";
import { fileURLToPath } from "node:url";
import * as core from "../agent/lib/extract-core";
import {
  EXTRACT_ENV,
  EXTRACT_HOME,
  FILTER_CONTROL,
  NETWORK_PROBE,
  NODE,
  NODE_PATH_CHECK,
  INBOX_CHECK_BYTES,
  INBOX_CHECK_STAGE,
  INBOX_SEAL,
  INSTALL_COMMANDS,
  LEFTOVER_CHECK,
  LEFTOVER_START,
  CLOSE_FDS,
  LOCKDOWN_COMMANDS,
  NAMESPACE_LIST,
  NAMESPACE_SETUP,
  PAPER_EXTRACT_BIN,
  PDF_INBOX,
  prepareTemplate,
  READ_CHECK_BATCHES,
  READ_CHECK_DIR,
  READ_CHECK_SETUP,
  readCheckCommand,
  SECCOMP_FILTER,
  SECCOMP_SHA256,
  SIGNAL_CHECK,
  SIGNAL_CHECK_MAX_MS,
  SIGNAL_CHECK_SECONDS,
  SMOKE_COMMAND,
  SMOKE_SECONDS,
  SMOKE_SENTINEL,
  SWEEP_COMMAND,
  SWEEP_GONE,
  SWEEP_PLANT,
  SWEEP_PLANTED,
  TEX_SMOKE_COMMAND,
  UNPRIVILEGED,
  unprivileged,
  USERNS_OFF,
  UTIL_LINUX_VERSION,
} from "../agent/subagents/extractor/sandbox/sandbox";
import { hasPython, runPython } from "./support/python";

/**
 * The extractor's sandbox: what its template installs, how it is pinned, and how sessions open it. eve's template key
 * hashes sandbox.ts's own text and the workspace files, not imported modules, so the pins live in sandbox.ts as
 * literals and are checked here.
 */
const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const read = (p: string) => readFileSync(join(ROOT, p), "utf8");
const EXTRACTOR = "agent/subagents/extractor";
const WORKSPACE = `${EXTRACTOR}/sandbox/workspace`;
const sandboxSrc = read(`${EXTRACTOR}/sandbox/sandbox.ts`);

const literal = (src: string, name: string) => {
  const m = new RegExp(`^const ${name} = "([^"]+)";$`, "m").exec(src);
  assert.ok(m, `${name} is not a string literal`);
  return m[1]!;
};

test("the extractor pins the same uv build as the renderer, as literals in its own sandbox file", () => {
  const renderer = read("agent/subagents/renderer/sandbox/sandbox.ts");
  for (const name of ["UV_VERSION", "UV_SHA256"]) assert.equal(literal(sandboxSrc, name), literal(renderer, name), name);
  assert.match(literal(sandboxSrc, "UV_SHA256"), /^[0-9a-f]{64}$/);
  const uv = INSTALL_COMMANDS.find((c) => c.includes("astral-sh/uv/releases/download"));
  assert.ok(uv, "uv is downloaded");
  assert.match(uv!, /sha256sum -c -/);
});

/**
 * The OCR cache (meaning._ocr_words, <paper>/cache/ocr) trusts that only the harness writes the paper folder: the
 * extractor's model has no shell and no file tools, and its one tool takes an arXiv id and runs fixed harness
 * commands. A subagent has only what its own folder gives it (tools/, skills/, connections/, subagents/, extensions/)
 * plus eve's default tools unless defaultTools is false. If this test has to change, revisit the cache's trust model.
 * The TeX route also writes into the paper folder, from the paper's source archive, which an attacker can shape: every
 * member goes through sourceFilePath, under sourceDir (raw/src), in agent/lib/extract-source.ts, never into cache/ocr or
 * a folder above it. test/extract-source.test.ts holds both: raw/src is no ancestor of cache/ocr, and a member named
 * cache/ocr/… lands under raw/src while one that climbs out is refused.
 */
test("the extractor's model has one tool, extract_pdf, which takes only an arXiv id, and no default tools", () => {
  assert.deepEqual(readdirSync(join(ROOT, EXTRACTOR)).sort(), ["agent.ts", "instructions.md", "sandbox", "tools"]);
  assert.deepEqual(readdirSync(join(ROOT, EXTRACTOR, "tools")), ["extract_pdf.ts"]);
  const agent = read(`${EXTRACTOR}/agent.ts`);
  assert.match(agent, /defaultTools: false,/);
  const config = agent.slice(agent.indexOf("defineAgent({"));
  assert.deepEqual([...config.matchAll(/^  (\.\.\.)?(\w+)/gm)].map((m) => m[0].trim()),
    ["description", "model", "...modelSettings", "tool", "defaultTools", "limits"]);
  const tool = read(`${EXTRACTOR}/tools/extract_pdf.ts`);
  assert.match(tool, /inputSchema: z\.object\(\{\n    arxiv_id: z\.string\(\)\.regex\(ARXIV_VERSIONED_ID\),\n  \}\),/);
});

test("the extractor is hidden from the root model, has no default tools and opens its own sandbox with no network", () => {
  const agent = read(`${EXTRACTOR}/agent.ts`);
  assert.match(agent, /tool: false,/);
  assert.match(agent, /defaultTools: false,/);
  assert.match(sandboxSrc, /environment\.open\(\{\n\s+networkPolicy: "deny-all",/);
  assert.doesNotMatch(sandboxSrc, /defineParentSandbox/);
  // A policy on environment() would apply to the template before prepare and change the template key; prepare
  // switches the template's firewall itself, after the installs.
  const env = sandboxSrc.slice(sandboxSrc.indexOf("VercelSandbox.environment("), sandboxSrc.indexOf("const DAY_MS"));
  assert.doesNotMatch(env, /networkPolicy:/);
  // Each persistent session sandbox keeps at most one snapshot, expiring a day after its last use.
  assert.match(sandboxSrc, /snapshotExpiration: DAY_MS,/);
  assert.match(sandboxSrc, /keepLastSnapshots: \{ count: 1, expiration: DAY_MS, deleteEvicted: true \}/);
  assert.match(sandboxSrc, /const DAY_MS = 24 \* 60 \* 60 \* 1000;/);
});

test("every Python package is installed from a hashed lock, and the harness offline with no build isolation", () => {
  const installs = INSTALL_COMMANDS.filter((c) => /\bpip install\b/.test(c));
  assert.equal(installs.length, 2);
  assert.match(installs[0]!, /pip install -q --require-hashes -r \/workspace\/extract-requirements\.txt -r \/workspace\/extract-build-requirements\.txt$/);
  assert.match(installs[1]!, /pip install -q --offline --no-deps --no-build-isolation \/tmp\/paper_extract /);
  for (const lock of ["extract-requirements.txt", "extract-build-requirements.txt"]) {
    const text = read(`${WORKSPACE}/${lock}`);
    const pins = [...text.matchAll(/^([A-Za-z0-9_.-]+)==([^ \\\n]+)/gm)];
    assert.ok(pins.length > 0, `${lock} pins nothing`);
    // Each requirement is `name==version \` followed by its --hash lines.
    for (const block of text.split(/\n(?=[A-Za-z0-9_.-]+==)/).filter((b) => /^[A-Za-z0-9_.-]+==/.test(b)))
      assert.match(block, /--hash=sha256:[0-9a-f]{64}/, `${lock}: ${block.split(" ")[0]} has no hash`);
  }
  assert.match(read(`${WORKSPACE}/extract-build-requirements.txt`), /^setuptools==\d/m);
  // The managed Python is uv's own download, checked against the hashes built into the pinned uv.
  assert.ok(INSTALL_COMMANDS.some((c) => c.includes("venv -q --python 3.12.16 --python-preference only-managed")));
});

test("the tiktoken vocabulary is prewarmed into the cache every harness command uses", () => {
  assert.equal(EXTRACT_ENV.TIKTOKEN_CACHE_DIR, `${EXTRACT_HOME}/tiktoken`);
  assert.deepEqual(Object.keys(EXTRACT_ENV), ["TIKTOKEN_CACHE_DIR"]);
  const warm = INSTALL_COMMANDS.find((c) => c.includes("get_encoding"));
  assert.ok(warm?.startsWith(`TIKTOKEN_CACHE_DIR=${EXTRACT_ENV.TIKTOKEN_CACHE_DIR} `), "prewarm writes the same cache");
  assert.match(warm!, /get_encoding\("o200k_base"\)/);
});

test("prepare ends with an offline smoke run of the extractor's own command", () => {
  const prepare = sandboxSrc.slice(sandboxSrc.indexOf("export async function prepareTemplate("), sandboxSrc.indexOf("const DAY_MS"));
  const order = ["for (const command of INSTALL_COMMANDS)", "sandbox.run({ command: NETWORK_PROBE })", "if (open.exitCode !== 3) throw", 'setNetworkPolicy("deny-all")', "must(sandbox, NETWORK_PROBE)", "must(sandbox, unprivileged(SMOKE_COMMAND, SMOKE_SECONDS), { ...EXTRACT_ENV })"].map((s) => prepare.indexOf(s));
  assert.ok(order.every((i) => i >= 0), `prepare is missing a phase: ${order}`);
  assert.deepEqual([...order].sort((a, b) => a - b), order, "installs, then the probe with the network open, then deny-all, then the probe again, then the smoke run");
  assert.ok(SMOKE_COMMAND.includes(`${PAPER_EXTRACT_BIN} run "$S/smoke.pdf" --route pdf --out "$S/out"`));
  assert.match(SMOKE_COMMAND, /\["tokenizer"\]; sys\.exit\(0 if t == "o200k_base"/);
  assert.match(SMOKE_COMMAND, /Verdict: \(PASS\|FAIL\)/);
  // The smoke input is the harness's own synthetic PDF, which carries no paper's licence.
  assert.ok(SMOKE_COMMAND.includes("/workspace/paper_extract/harness/tests/chart_panels/synth.pdf"));
  assert.ok(existsSync(join(ROOT, WORKSPACE, "paper_extract/harness/tests/chart_panels/synth.pdf")));
  // It also runs the other subcommands Paper Desk uses and checks the removals and the program allowlist in the image.
  assert.ok(SMOKE_COMMAND.includes(`${PAPER_EXTRACT_BIN} worklist "$S/out/smoke" --json`));
  assert.ok(SMOKE_COMMAND.includes(`${PAPER_EXTRACT_BIN} read "$S/out/smoke" --status --json`));
  assert.match(SMOKE_COMMAND, /\["id"\]; sys\.exit\(0 if i == "smoke"/);
  // OCR with the figure checks' own settings on the image's Tesseract and language data, and a hit from the OCR cache
  assert.ok(SMOKE_COMMAND.includes("words = meaning._ocr_words(img, d / \"cache\")"));
  assert.ok(SMOKE_COMMAND.includes("again = meaning._ocr_words(img, d / \"cache\")"));
  assert.match(SMOKE_COMMAND, /if not words or meaning\.WARNINGS:/);
  assert.ok(SMOKE_COMMAND.includes(`if ${PAPER_EXTRACT_BIN} decompose x >/dev/null 2>&1; then`));
  assert.ok(SMOKE_COMMAND.includes('refused(["sh", "-c", "true"]) and refused(["/tmp/tesseract", "--version"]) and refused(["pdfinfo", "-v"], shell=True)'));
  assert.ok(SMOKE_COMMAND.includes('refused(["pdfinfo", "-v"], executable="/bin/sh") and refused(["pdfinfo", "-v"], preexec_fn=print)'));
});

test("the template ends with the harness home and HOME root's, and its smoke runs are sent as the server sends commands", () => {
  // sandbox.ts holds its own copy of the wrapper, since the template key hashes only that file; it equals the server's
  assert.equal(NAMESPACE_SETUP, core.NAMESPACE_SETUP);
  assert.equal(UNPRIVILEGED, `/usr/bin/unshare ${core.NAMESPACE_FLAGS} -- /bin/bash -c '${core.NAMESPACE_SETUP}; ${core.DROP}' unprivileged`);
  assert.equal(SECCOMP_FILTER, core.SECCOMP_FILTER);
  assert.equal(SECCOMP_SHA256, core.SECCOMP_SHA256);
  // the full-capability commands the server runs, as the template build runs them
  assert.equal(INBOX_SEAL, core.INBOX_SEAL);
  assert.equal(SWEEP_COMMAND, core.SWEEP_COMMAND);
  assert.equal(USERNS_OFF, core.USERNS_OFF);
  assert.equal(CLOSE_FDS, core.CLOSE_FDS);
  for (const c of [SMOKE_COMMAND, SIGNAL_CHECK, "it's", "a'b'c", core.listingCommand('"$B"')]) assert.equal(unprivileged(c, SMOKE_SECONDS), core.unprivileged(c, SMOKE_SECONDS));
  // the last build step, after TeX: bytecode compiled in place, the inbox made, then the two homes root's with no group
  // or other write
  assert.deepEqual(LOCKDOWN_COMMANDS, [
    `${EXTRACT_HOME}/venv/bin/python -I -m compileall -q -j 4 ${EXTRACT_HOME}/venv/lib ${EXTRACT_HOME}/python >/dev/null`,
    `sudo install -d -o root -g root -m 0755 ${PDF_INBOX} && sudo chown -R root:root ${EXTRACT_HOME} "$HOME" && sudo chmod -R go-w ${EXTRACT_HOME} "$HOME" && sudo chmod 755 "$HOME"`,
    "sudo chmod o-w /var/lib/pebble/default",
  ]);
  const prepare = sandboxSrc.slice(sandboxSrc.indexOf("export async function prepareTemplate("), sandboxSrc.indexOf("const DAY_MS"));
  const at = (s: string) => prepare.indexOf(s);
  assert.ok(at("for (const command of TEX_INSTALL_COMMANDS)") < at("for (const command of LOCKDOWN_COMMANDS)"));
  assert.ok(at("for (const command of LOCKDOWN_COMMANDS)") < at('setNetworkPolicy("deny-all")'));
  // every smoke command goes through the wrapper, and none runs before the lock-down
  assert.equal(prepare.split("must(sandbox, unprivileged(").length - 1, 3);
  assert.doesNotMatch(prepare, /must\(sandbox, (SMOKE_COMMAND|TEX_SMOKE_COMMAND)/);
  // the signal check is sent through the wrapper too, under its own short limit
  assert.ok(prepare.includes("await sandbox.run({ command: unprivileged(SIGNAL_CHECK, SIGNAL_CHECK_SECONDS) })"));
  // the smoke run checks it on the image: a program the harness starts holds no capability and can gain none, and
  // nothing outside the working folders is writable to it or its own
  const child = SMOKE_COMMAND.split("\n").find((l) => l.startsWith("r = safe_exec.run(")) ?? "";
  assert.ok(child.endsWith('"import sys; print(open(sys.argv[1]).read())", "/proc/self/status"], capture_output=True, text=True)'), child);
  assert.ok(SMOKE_COMMAND.includes('want = dict.fromkeys(("CapInh", "CapPrm", "CapEff", "CapBnd", "CapAmb"), "0000000000000000") | {"NoNewPrivs": "1"}'));
  assert.ok(
    SMOKE_COMMAND.includes(
      `W=$(find / -path /proc -prune -o \\( \\( ! -type l -writable \\) -o -user "$(id -u)" \\) -print 2>/dev/null | grep -v -E '^/(workspace|tmp|var/tmp|dev/shm)(/|$)|^/dev/(null|zero|full|random|urandom)$' | head -n 5 || true); if test -n "$W"`,
    ),
  );
  // core dumps go to no program, the command holds no descriptor but 0, 1 and 2, and it can make no user namespace
  assert.ok(SMOKE_COMMAND.includes('case "$(cat /proc/sys/kernel/core_pattern)" in "|"*) echo "core dumps go to a program"; exit 1;; esac'));
  assert.ok(SMOKE_COMMAND.includes('if [ "$n" -gt 2 ] && readlink "$f" >/dev/null 2>&1; then echo "file descriptor $n is open'));
  assert.ok(SMOKE_COMMAND.includes('test "$(cat /proc/sys/user/max_user_namespaces)" = 0 || { echo "user namespaces are on"; exit 1; }'));
  assert.ok(SMOKE_COMMAND.includes('if unshare -Ur true 2>/dev/null; then echo "a user namespace was made"; exit 1; fi'));
  // its /proc is its PID namespace's own and its process group and session lead inside that namespace; it reaches no
  // socket file and its network namespace is
  // its own; it has one proc mount, an empty read-only /run, nothing else that reaches under /run, nothing shared
  assert.ok(SMOKE_COMMAND.includes('read -r l < /proc/self/stat; test "${l%% *}" = "$$" || { echo "/proc belongs to another PID namespace"; exit 1; }; set -- ${l##*) }; test "$3" != 0 && test "$4" != 0 || {'));
  assert.ok(SMOKE_COMMAND.includes("-type s -print0 2>/dev/null || true; } | "));
  assert.ok(SMOKE_COMMAND.includes('sys.exit("a socket is reachable: " + repr(reached[:3]) if reached else 0)'));
  assert.ok(SMOKE_COMMAND.includes('for f in tcp tcp6 udp udp6; do test "$(tail -n +2 /proc/net/$f | wc -l)" = 0 ||'));
  assert.ok(SMOKE_COMMAND.includes(`test "$(awk 'NR > 1 && NF >= 8' /proc/net/unix | wc -l)" = 0 ||`));
  assert.ok(SMOKE_COMMAND.includes('test -z "$(ls -A /run)" || { echo "/run is not empty"; exit 1; }'));
  for (const line of ['if procs != ["/proc"]:', 'if not top or top[0]["fs"] != "tmpfs" or "ro" not in top[0]["opts"]:', 'if any(t.startswith("shared:") for r in rows for t in r["tags"]):', 'bad.append(r["at"] + " reaches " + h["at"])'])
    assert.ok(SMOKE_COMMAND.includes(line), line);
  assert.ok(SMOKE_COMMAND.indexOf("want = dict.fromkeys") < SMOKE_COMMAND.indexOf(`${PAPER_EXTRACT_BIN} run "$S/smoke.pdf"`));
  // last, a process one command leaves running in a session of its own is gone when the next starts; the check runs
  // outside any namespace, so it sees every process, and its own command line doesn't match its pattern
  assert.equal(LEFTOVER_START, "setsid /bin/bash -c 'exec -a paper-extract-leftover sleep 600' </dev/null >/dev/null 2>&1 &");
  assert.ok(
    LEFTOVER_CHECK.startsWith(
      "if /usr/bin/grep -lsa 'paper-extract-lefto[v]er' /proc/[0-9]*/cmdline; then echo 'a process outlived its command'; exit 1; fi; if /usr/bin/grep -ls '^State:[[:space:]]*[Tt]' /proc/[0-9]*/status; then echo 'a process is stopped'; exit 1; fi; /opt/paper-extract/venv/bin/python -I -c '",
    ),
  );
  // and any process of the sandbox user but the check itself and its parents
  for (const line of ["chain, p = set(), os.getpid()", 'left = [d for d in os.listdir("/proc") if d.isdigit() and int(d) not in chain and field(d, "Uid") == uid]'])
    assert.ok(LEFTOVER_CHECK.includes(line), line);
  // before that, a command that stops every process it may signal, then its own group, still ends at its 3 s limit
  // (137); it checks first that its group and session lead inside its namespace, so a wrapper without setsid fails fast
  assert.equal(
    SIGNAL_CHECK,
    "read -r l < /proc/self/stat; set -- ${l##*) }; test \"$3\" != 0 && test \"$4\" != 0 || exit 9; setsid /bin/bash -c 'exec -a paper-extract-leftover sleep 600' </dev/null >/dev/null 2>&1 & sleep 0.2; kill -STOP -1; kill -STOP 0; sleep 600",
  );
  assert.equal(SIGNAL_CHECK_SECONDS, 3);
  assert.ok(at("must(sandbox, unprivileged(TEX_SMOKE_COMMAND, SMOKE_SECONDS))") < at("unprivileged(SIGNAL_CHECK, SIGNAL_CHECK_SECONDS)"));
  assert.ok(at("unprivileged(SIGNAL_CHECK, SIGNAL_CHECK_SECONDS)") < at("must(sandbox, unprivileged(LEFTOVER_START, SMOKE_SECONDS))"));
  assert.ok(at("must(sandbox, unprivileged(LEFTOVER_START, SMOKE_SECONDS))") < at("must(sandbox, LEFTOVER_CHECK)"));
  assert.ok(!/paper-extract-leftover/.test(LEFTOVER_CHECK));
});

/**
 * prepare itself against a stand-in that records what it is sent: every command exits 0, and the read check's files
 * are made and read back as the sandbox would. `lose` cuts each read's stdout, as a transport that dropped bytes would.
 */
async function recordPrepare(lose = 0, signalExit = 137, failText?: string, signalMs = 0, openProbeExit = 3): Promise<string[]> {
  const sent: string[] = [];
  let denyAll = false;
  let clock = Date.now();
  const now = mock.method(Date, "now", () => clock);
  const content = (name: string) => Buffer.alloc(READ_CHECK_BATCHES.flat().find((f) => f.name === name)!.bytes, name);
  const box = {
    run: async ({ command }: { command: string }) => {
      sent.push(command);
      const text = core.unprivilegedText(command);
      if (failText !== undefined && (text === failText || command === failText)) return { exitCode: 4, stdout: "", stderr: "" };
      // the probe reaches the network until deny-all
      if (command === NETWORK_PROBE) return { exitCode: denyAll ? 0 : openProbeExit, stdout: "", stderr: "" };
      if (text === SIGNAL_CHECK) {
        clock += signalMs;
        return { exitCode: signalExit, stdout: "", stderr: "" };
      }
      // the namespaces a wrapped command sees, and the sandbox's own
      if (text === NAMESPACE_LIST) return { exitCode: 0, stdout: "ipc:[11]\nmnt:[12]\nnet:[13]\npid:[14]\n", stderr: "" };
      if (command === NAMESPACE_LIST) return { exitCode: 0, stdout: "ipc:[1]\nmnt:[2]\nnet:[3]\npid:[4]\n", stderr: "" };
      if (text === READ_CHECK_SETUP) {
        const sums = READ_CHECK_BATCHES.flat().map((f) => `${createHash("sha256").update(content(f.name)).digest("hex")}  ${f.name}`);
        return { exitCode: 0, stdout: `${sums.join("\n")}\n`, stderr: "" };
      }
      const reads = [...(text ?? "").matchAll(/head -c \d+ -- '[^']*\/([^/']+)' \| base64/g)].map((m) => m[1]!);
      if (reads.length > 0) {
        const out = reads.map((n) => `b ${content(n).toString("base64")}\n`).join("");
        return { exitCode: 0, stdout: out.slice(0, out.length - lose), stderr: "" };
      }
      return { exitCode: 0, stdout: "ok\n", stderr: "" };
    },
    setNetworkPolicy: async (policy: string) => {
      sent.push(`<network ${policy}>`);
      denyAll = policy === "deny-all";
    },
    writeFiles: async ({ files }: { files: { path: string }[] }) => {
      sent.push(`<write ${files.map((f) => f.path).join(" ")}>`);
    },
  };
  const log = console.log;
  console.log = () => {};
  try {
    await prepareTemplate(box as never);
  } finally {
    console.log = log;
    now.mock.restore();
  }
  return sent;
}

test("after the lock-down, prepare sends every command through unprivileged() but the network probe and the leftover check", async () => {
  const sent = await recordPrepare();
  const lockdown = sent.indexOf(LOCKDOWN_COMMANDS.at(-1)!);
  assert.ok(lockdown > 0 && sent.slice(lockdown - LOCKDOWN_COMMANDS.length + 1, lockdown + 1).join("\n") === LOCKDOWN_COMMANDS.join("\n"));
  const after = sent.slice(lockdown + 1);
  // the network probe, as the server sends it (no capabilities, the sandbox's own network namespace): once with the
  // network open, then after deny-all; the inbox check's write goes through eve's writeFiles and the seal, as the
  // server's does; the filter's control, the namespace list and the sweep's case run outside the wrapper on purpose
  assert.deepEqual(after.filter((c) => core.unprivilegedParts(c) === null), [
    NETWORK_PROBE,
    "<network deny-all>",
    NETWORK_PROBE,
    FILTER_CONTROL,
    `<write ${PDF_INBOX}/paper.pdf>`,
    INBOX_SEAL,
    NAMESPACE_LIST,
    SWEEP_PLANT,
    SWEEP_PLANTED,
    SWEEP_COMMAND,
    SWEEP_GONE,
    LEFTOVER_CHECK,
  ]);
  const reads = READ_CHECK_BATCHES.map((b) => readCheckCommand(b.map((f) => ({ path: `${READ_CHECK_DIR}/${f.name}`, max: f.bytes }))));
  assert.deepEqual(
    after.map((c) => core.unprivilegedParts(c)).filter(Boolean),
    [
      ...[INBOX_CHECK_STAGE, "rm -rf extract", NAMESPACE_LIST, SMOKE_COMMAND, TEX_SMOKE_COMMAND, READ_CHECK_SETUP, ...reads, `rm -rf ${READ_CHECK_DIR}`].map((text) => ({ text, seconds: SMOKE_SECONDS })),
      { text: SIGNAL_CHECK, seconds: SIGNAL_CHECK_SECONDS },
      { text: LEFTOVER_START, seconds: SMOKE_SECONDS },
    ],
  );
  assert.equal(after.at(-1), LEFTOVER_CHECK);
  // a signal check that the limit did not end (any exit but 137, such as 9 for a shared process group) fails the build
  for (const code of [0, 9, 124]) await assert.rejects(recordPrepare(0, code), new RegExp(`the signal check ended with ${code} after`), String(code));
});

test("the template build writes to the inbox through eve's writeFiles and stages it with the server's own command", async () => {
  assert.equal(INBOX_CHECK_STAGE, core.stageCommand("inbox-check", createHash("sha256").update(INBOX_CHECK_BYTES).digest("hex")));
  assert.equal(`${PDF_INBOX}/paper.pdf`, core.INBOX_PDF);
  const sent = await recordPrepare();
  const at = sent.indexOf(`<write ${core.INBOX_PDF}>`);
  assert.ok(at > sent.indexOf(NETWORK_PROBE));
  // sealed right after the write, as the server does, then staged by a wrapped command and extract/ removed
  assert.equal(sent[at + 1], INBOX_SEAL);
  assert.deepEqual(sent.slice(at + 2, at + 4).map((c) => core.unprivilegedText(c)), [INBOX_CHECK_STAGE, "rm -rf extract"]);
  assert.ok(sent.indexOf(core.unprivileged(SMOKE_COMMAND, SMOKE_SECONDS)) > at + 3, "before the smoke run, whose scan then sees the sealed inbox");
  // a seal that fails fails the build
  await assert.rejects(recordPrepare(0, 137, INBOX_SEAL), (e: Error) => e.message.startsWith(`extract sandbox prepare failed: ${INBOX_SEAL.slice(0, 200)}\n`));
  // a stage that fails fails the build
  const stage = core.unprivileged(INBOX_CHECK_STAGE, SMOKE_SECONDS);
  await assert.rejects(recordPrepare(0, 137, INBOX_CHECK_STAGE), (e: Error) => e.message.startsWith(`extract sandbox prepare failed: ${stage.slice(0, 200)}\n`));
});

test("the signal check must end within 30 s: one that ends later fails the build, one that ends sooner passes", async () => {
  assert.equal(SIGNAL_CHECK_MAX_MS, 30_000);
  await assert.rejects(recordPrepare(0, 137, undefined, SIGNAL_CHECK_MAX_MS + 1), new RegExp(`the signal check ended with 137 after ${SIGNAL_CHECK_MAX_MS + 1} ms`));
  const sent = await recordPrepare(0, 137, undefined, SIGNAL_CHECK_MAX_MS - 1000);
  assert.equal(sent.at(-1), LEFTOVER_CHECK);
  // it stops every process it may signal before its own group, since stopping its own group stops it
  assert.ok(SIGNAL_CHECK.endsWith("kill -STOP -1; kill -STOP 0; sleep 600"));
});

test("the template pins util-linux and mount, writes the seccomp filter from source with its SHA-256 checked, and the smoke run checks both", () => {
  assert.match(UTIL_LINUX_VERSION, /^2\.41\.3-/);
  assert.ok(INSTALL_COMMANDS.includes(`sudo DEBIAN_FRONTEND=noninteractive apt-get install -y -qq --no-install-recommends util-linux=${UTIL_LINUX_VERSION} mount=${UTIL_LINUX_VERSION}`));
  const write = INSTALL_COMMANDS.find((c) => c.includes("seccomp_filter.py"));
  assert.equal(
    write,
    `sudo install -d -o root -g root -m 0755 ${EXTRACT_HOME}/seccomp && ${EXTRACT_HOME}/venv/bin/python -I /workspace/seccomp_filter.py x86_64 > /tmp/filter.bpf` +
      ` && echo "${SECCOMP_SHA256}  /tmp/filter.bpf" | sha256sum -c --quiet - && sudo install -o root -g root -m 0644 /tmp/filter.bpf ${SECCOMP_FILTER} && rm /tmp/filter.bpf`,
  );
  assert.ok(existsSync(join(ROOT, WORKSPACE, "seccomp_filter.py")));
  assert.ok(SMOKE_COMMAND.includes(`test "$(setpriv --version)" = "setpriv from util-linux 2.41.3"`));
  assert.ok(SMOKE_COMMAND.includes(`= "${UTIL_LINUX_VERSION}${UTIL_LINUX_VERSION}"`));
  for (const check of ['bad.append("%s Seccomp %s, filters %s" % (who, m, n))', "for fam in (socket.AF_VSOCK, socket.AF_NETLINK, socket.AF_PACKET):", "for nr in (425, 426, 427, 438):", "if x32.returncode != -31:"])
    assert.ok(SMOKE_COMMAND.includes(check), check);
  assert.ok(FILTER_CONTROL.includes("for fam, kind in ((socket.AF_VSOCK, socket.SOCK_STREAM), (socket.AF_NETLINK, socket.SOCK_DGRAM)):"));
});

test("the smoke run checks pid 1, descriptors 0 to 2, /dev and /sys, PATH, the login files, BASH_ENV and ENV", () => {
  const checks: [string, string[]][] = [
    [
      "pid 1 can't be read or traced",
      [
        'test "$$" != 1 || { echo "the command is its namespace first process"; exit 1; }; read -r l < /proc/1/stat; set -- ${l##*) }; s1=$4; read -r l < /proc/self/stat; set -- ${l##*) }; test "$s1" != "$4" || { echo "the namespace first process shares the command session"; exit 1; }; grep -q "^CapPrm:[[:space:]]*0*[1-9a-f]" /proc/1/status || { echo "the namespace first process holds no capability"; exit 1; }; if cat /proc/1/environ >/dev/null 2>&1; then echo "the namespace first process is readable"; exit 1; fi; cat /proc/self/environ >/dev/null',
        'if libc.ptrace(16, 1, None, None) != -1:\n    sys.exit("the command can trace its namespace first process")',
        'try:\n    os.close(os.open("/proc/1/mem", os.O_RDONLY))\n    sys.exit("the command can open its namespace first process memory")\nexcept PermissionError:\n    pass',
      ],
    ],
    ["descriptors 0 to 2 are not sockets", ['for f in 0 1 2; do case "$(readlink /proc/$$/fd/$f)" in socket:*) echo "descriptor $f is a socket"; exit 1 ;; esac; done']],
    [
      "/dev and /sys",
      [
        'devices = {"null": (1, 3), "zero": (1, 5), "full": (1, 7), "random": (1, 8), "urandom": (1, 9)}',
        'links = {"fd": "/proc/self/fd", "stdin": "/proc/self/fd/0", "stdout": "/proc/self/fd/1", "stderr": "/proc/self/fd/2"}',
        'if names != sorted([*devices, *links, "shm"]):',
        "    if not stat.S_ISCHR(st.st_mode) or (os.major(st.st_rdev), os.minor(st.st_rdev)) != (major, minor) or stat.S_IMODE(st.st_mode) != 0o666 or st.st_uid != 0:",
        '    if not os.path.islink("/dev/" + n) or os.readlink("/dev/" + n) != target:',
        'if not stat.S_ISDIR(st.st_mode) or stat.S_IMODE(st.st_mode) != 0o1777 or os.listdir("/dev/shm"):',
        'for at, fs, ro in (("/dev", "tmpfs", True), ("/dev/shm", "tmpfs", False), ("/sys", "sysfs", True)):\n    r = top(at)\n    if r is None or r[1] != fs or ("ro" in r[2]) != ro:',
        'under = [r[0] for r in mounts if r[0].startswith(("/sys/", "/dev/")) and r[0] != "/dev/shm"]\nif under:',
        'sys.exit("dev and sys: " + "; ".join(bad) if bad else 0)',
      ],
    ],
    [
      "PATH",
      [
        'below() { case $1 in /*) ;; *) echo "$2 $1 is not an absolute path"; exit 1 ;; esac; local p=$1; while [ ! -e "$p" ]; do p=${p%/*}; p=${p:-/}; done; while :; do if [ -w "$p" ] || [ "$(stat -L -c %u "$p")" != 0 ]; then echo "$2 $1: $p is writable or not root"; exit 1; fi; [ "$p" = / ] && break; p=${p%/*}; p=${p:-/}; done; }',
        'case ":$PATH:" in *::*) echo "PATH has an empty entry"; exit 1 ;; esac',
        'for d in ${PATH//:/ }; do below "$d" "PATH folder"; done',
      ],
    ],
    [
      "the login files",
      [
        `T=$(PS4='+ \${BASH_SOURCE[0]:-?} ' bash -lxc true 2>&1 || true); F=$(printf '%s\\n' "$T" | grep -o -E '^\\++ /[^ ]+' | awk '{print $2}' | sort -u || true); printf '%s\\n' "$F" | grep -qx /etc/profile || { echo "the login trace names no file"; exit 1; }`,
        'for f in $F "$HOME"/.bash_profile "$HOME"/.bash_login "$HOME"/.profile "$HOME"/.bashrc /etc/profile /etc/bash.bashrc /etc/profile.d /etc/profile.d/* "$HOME"/.bash_logout /etc/bash.bash_logout; do below "$f" "login file"; done',
      ],
    ],
    ["BASH_ENV and ENV", ['test -z "${BASH_ENV-}" && test -z "${ENV-}" || { echo "BASH_ENV or ENV is set"; exit 1; }']],
  ];
  for (const [check, parts] of checks) for (const part of parts) assert.equal(SMOKE_COMMAND.split(part).length, 2, `${check}: ${part}`);
});

test("the template build reads a 5 MiB file and a full batch back with the server's read command, and fails if a byte is lost", async () => {
  // the same command the server sends (extract-core.ts), for the files the check reads
  for (const b of READ_CHECK_BATCHES) {
    const files = b.map((f) => ({ path: `${READ_CHECK_DIR}/${f.name}`, max: f.bytes }));
    assert.equal(readCheckCommand(files), core.readCommand(files));
  }
  assert.deepEqual(READ_CHECK_BATCHES.map((b) => b.reduce((n, f) => n + f.bytes, 0)), [core.MAX_FILE_BYTES, core.READ_BATCH_BYTES]);
  assert.deepEqual(READ_CHECK_BATCHES.map((b) => b.length), [1, core.READ_BATCH_FILES]);
  assert.deepEqual(core.readBatches(READ_CHECK_BATCHES[1]!.map((f) => ({ size: f.bytes }))).map((b) => b.length), [64]);
  // a transport that drops the last bytes of a read fails the build
  await assert.rejects(recordPrepare(5), /the read check got/);
});

test("the smoke run reruns the paper with a sentinel in the unpublished agent files and fails on any trace of it", () => {
  const lines = SMOKE_COMMAND.split("\n");
  const at = (needle: string) => lines.findIndex((l) => l.includes(needle));
  // the sentinel files go into the run's own scratch paper folder, under $S
  assert.ok(lines.includes('M=$(mktemp) && L=$(mktemp) && W="$S/out/smoke" && mkdir -p "$W/agent"'));
  for (const name of ["claims.json", "measure_disputes.json", "ocr_misreads.json"])
    assert.ok(lines.some((l) => l.startsWith("printf ") && l.includes(SMOKE_SENTINEL) && l.endsWith(`>"$W/agent/${name}"`)), name);
  // the rerun must pass, and out/ must hold the sentinel nowhere; the failure names files, never a line
  assert.ok(at(`${PAPER_EXTRACT_BIN} run "$W" --route pdf --out "$S/out"`) > at("printf "));
  assert.ok(at("sentinel run: the report is not PASS") > at(`${PAPER_EXTRACT_BIN} run "$W"`));
  // the report shows each sentinel file was read: the claim checked, each excuse file's entry counted under the
  // synthetic paper's one figure, unnumbered1 (an id it lacks would be read by no check)
  assert.ok(at("section 4 did not check the claim") > at("sentinel run: the report is not PASS"));
  for (const name of ["measure_disputes.json", "ocr_misreads.json"]) {
    assert.ok(at(`section 5 did not count agent/${name}`) > at("sentinel run: the report is not PASS"), name);
    assert.ok(lines.some((l) => l.startsWith("printf ") && l.includes('{"unnumbered1":[') && l.endsWith(`>"$W/agent/${name}"`)), name);
  }
  assert.ok(lines.includes(`H=$(cd "$B" && grep -rlF -e ${SMOKE_SENTINEL} -e 7.31337 .) || test $? = 1`));
  // after the scratch folder is gone, no file written since the rerun began holds it either
  assert.ok(at('rm -rf "$S"') < at('-newer "$M"'));
  assert.ok(at('-newer "$M"') < at("sentinel left after the smoke run in:"));
  assert.ok(lines.at(-1)!.startsWith('if test -n "$H"; then echo "sentinel left after the smoke run in:"'));
  // nothing the template ships holds the sentinel, so only a run could leave one
  const shipped = (dir: string): string[] =>
    readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? (e.name === "__pycache__" ? [] : shipped(join(dir, e.name))) : [join(dir, e.name)]));
  assert.deepEqual(shipped(join(ROOT, WORKSPACE)).filter((f) => readFileSync(f).includes(SMOKE_SENTINEL)), []);
});

test("the smoke run sends the extractor code's own commands, so the template build proves them on the image's tools", () => {
  // The literals in sandbox.ts equal extract-core.ts's commands; a change to either must change both, which rebuilds
  // the template and reruns this smoke run.
  assert.ok(SMOKE_COMMAND.includes(`${core.HARNESS_TIME_LIMIT} ${PAPER_EXTRACT_BIN} run "$S/smoke.pdf" --route pdf --out "$S/out"`), "the harness under its time limit");
  // as runCommand sends it: with the PDF's SHA-256 in PAPER_PDF_SHA256, both times the harness runs; first, a run
  // without one must refuse to start and write nothing
  const smokeRun = `PAPER_PDF_SHA256="$H0" ${core.HARNESS_TIME_LIMIT} ${PAPER_EXTRACT_BIN} run "$S/smoke.pdf" --route pdf --out "$S/out" >`;
  const sentinelRun = `PAPER_PDF_SHA256="$H0" ${core.HARNESS_TIME_LIMIT} ${PAPER_EXTRACT_BIN} run "$W" --route pdf --out "$S/out" >`;
  const noHash = `if env -u PAPER_PDF_SHA256 ${core.HARNESS_TIME_LIMIT} ${PAPER_EXTRACT_BIN} run "$S/smoke.pdf" --route pdf --out "$S/nohash" >`;
  const hashed = 'H0=$(set -o pipefail; sha256sum < "$S/smoke.pdf" | cut -c1-64) && test "${#H0}" = 64 || ';
  for (const part of [smokeRun, sentinelRun, noHash, hashed, 'grep -q "no expected SHA-256 of the paper" "$S/log0"', 'if test -e "$S/nohash"; then']) {
    assert.equal(SMOKE_COMMAND.split(part).length - 1, 1, part);
  }
  assert.equal(SMOKE_COMMAND.split(`${PAPER_EXTRACT_BIN} run `).length - 1, 3, "no other harness run");
  const at = (part: string) => SMOKE_COMMAND.indexOf(part);
  assert.ok(at("cp /workspace/paper_extract/harness/tests/chart_panels/synth.pdf") < at(hashed) && at(hashed) < at(noHash));
  assert.ok(at(noHash) < at('grep -q "no expected SHA-256 of the paper"') && at('if test -e "$S/nohash"') < at(smokeRun) && at(smokeRun) < at(sentinelRun));
  assert.ok(SMOKE_COMMAND.includes(core.runCommand("smoke", "a".repeat(64)).slice(0, 17)), "the same variable runCommand sets");
  // Yama's ptrace setting goes to the build log beside the kernel checks
  assert.ok(SMOKE_COMMAND.includes('printf "yama ptrace_scope: %s\\n" "$(cat /proc/sys/kernel/yama/ptrace_scope 2>/dev/null || echo absent)"'));
  assert.ok(at("/proc/sys/kernel/core_pattern") < at("yama ptrace_scope") && at("yama ptrace_scope") < at(smokeRun));
  assert.ok(SMOKE_COMMAND.includes(`P=$(${core.pageCountCommand('"$S/smoke.pdf"')})`), "the page count");
  assert.ok(SMOKE_COMMAND.includes(`L=$(${core.listingCommand('"$B"')})`), "the bundle listing");
  // timeout's exit status when it stops a command is the one runExtraction reads as the time limit.
  assert.ok(core.TIMED_OUT_EXIT_CODES.includes(124));
  assert.ok(SMOKE_COMMAND.includes('rc=0; timeout -k 1 1 sleep 5 || rc=$?; test "$rc" = 124'));
  // The listing check needs the files uploadBundle requires, and sizes that match the files.
  assert.match(SMOKE_COMMAND, /\{"paper\.md", "index\.json", "validation_report\.md"\} <= names/);
  assert.match(SMOKE_COMMAND, /int\(r\[1\]\) != os\.path\.getsize/);
});

test("prepare stops when the network probe, sent as the server sends it, doesn't reach the network before deny-all", async () => {
  await assert.rejects(recordPrepare(0, 137, undefined, 0, 0), /the network probe did not reach the open network \(exit 0\)/);
  await assert.rejects(recordPrepare(0, 137, undefined, 0, 1), /the network probe did not reach the open network \(exit 1\)/);
  const sent = await recordPrepare();
  assert.equal(sent.filter((c) => c === NETWORK_PROBE).length, 2);
  assert.equal(sent.indexOf("<network deny-all>"), sent.indexOf(NETWORK_PROBE) + 1);
});

test("the smoke run checks the probe's node by its path: it and every folder above it root's, no symlink, writable by no one else", { skip: !hasPython && "no python3" }, () => {
  assert.equal(NODE, core.NODE);
  assert.ok(SMOKE_COMMAND.includes(`${EXTRACT_HOME}/venv/bin/python -I -c '${NODE_PATH_CHECK}' ${NODE}`));
  assert.ok(!NODE_PATH_CHECK.includes("'"), "the check sits inside one single-quoted word");
  const check = (path: string) => runPython(["-c", NODE_PATH_CHECK, path]);
  // a root-owned program in root-owned folders, on this machine as on the template
  const ok = check("/usr/bin/env");
  assert.equal(ok.status, 0, ok.stderr);
  assert.equal(ok.stdout.trim(), "node path ok: /usr/bin/env and every folder above it are owned by root, not symlinks, and writable by no other user");
  // a file this user owns, in a folder this user can write
  const dir = mkdtempSync(join(tmpdir(), "paper-desk-node-path-"));
  try {
    const mine = join(dir, "node");
    writeFileSync(mine, "#!/bin/sh\n", { mode: 0o755 });
    const own = check(mine);
    assert.equal(own.status, 1);
    assert.match(own.stderr, new RegExp(`${mine.replaceAll("/", "\\/")} is not owned by root`));
    assert.match(own.stderr, new RegExp(`${dir.replaceAll("/", "\\/")} is writable by another user`));
    // a root-owned symlink along the path: /etc on macOS, /bin on a merged-/usr Linux
    const linked = process.platform === "darwin" ? "/etc/hosts" : "/bin/sh";
    if (lstatSync(linked.split("/").slice(0, 2).join("/")).isSymbolicLink()) assert.match(check(linked).stderr, / is a symlink/);
    // a folder, not a program
    assert.match(check("/usr/bin").stderr, /\/usr\/bin is not an executable file/);
    // folders this user can't write but its group or every other user can: only the mode's write bits show it
    if (process.getuid?.() !== 0) {
      for (const [name, mode] of [["group", 0o575], ["other", 0o557]] as const) {
        const shared = join(dir, name);
        mkdirSync(shared);
        writeFileSync(join(shared, "node"), "#!/bin/sh\n", { mode: 0o755 });
        chmodSync(shared, mode);
        try {
          const r = check(join(shared, "node"));
          assert.equal(r.status, 1);
          assert.match(r.stderr, new RegExp(`${shared.replaceAll("/", "\\/")} is writable by another user`), `${name}: ${r.stderr}`);
        } finally {
          chmodSync(shared, 0o700);
        }
      }
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
