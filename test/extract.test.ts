import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import * as core from "../agent/lib/extract-core";
import { ARXIV_VERSIONED_ID } from "../agent/lib/extract-flow";
import { isPdfRedirect } from "../agent/lib/extract-io";
import { EXTRACT_ENV, LOCKDOWN_COMMANDS, NETWORK_PROBE, NETWORK_PROBE_TEXT, NODE, PAPER_EXTRACT_BIN, PDF_INBOX } from "../agent/subagents/extractor/sandbox/sandbox";
import { barePrograms } from "./support/extract-sim";
import { licenseFromAbsHtml } from "../lib/reader";

/** The rules of a paper extraction (agent/lib/extract-core.ts): licence gate, command, bundle paths, report, tree check, attribution. */

const fixture = (name: string) => readFileSync(new URL(`./fixtures/${name}`, import.meta.url), "utf8");

test("the licence gate allows CC BY 4.0 and CC0 1.0, in http or https, and nothing else", () => {
  const ok = (url: string, name: string) => assert.deepEqual(core.gateLicense(url), { ok: true, url: core.normalizeLicenseUrl(url), name }, url);
  ok("http://creativecommons.org/licenses/by/4.0/", "CC BY 4.0");
  ok("https://creativecommons.org/licenses/by/4.0/", "CC BY 4.0");
  ok("https://creativecommons.org/licenses/by/4.0", "CC BY 4.0");
  ok("https://www.creativecommons.org/licenses/by/4.0/", "CC BY 4.0");
  ok("http://creativecommons.org/publicdomain/zero/1.0/", "CC0 1.0");
  ok("https://creativecommons.org/publicdomain/zero/1.0/", "CC0 1.0");
  assert.equal(core.normalizeLicenseUrl("http://creativecommons.org/licenses/by/4.0/"), "https://creativecommons.org/licenses/by/4.0/");

  const refused = (url: string | null, code: string) => assert.deepEqual(core.gateLicense(url), { ok: false, code }, String(url));
  refused("http://creativecommons.org/licenses/by-sa/4.0/", "license_not_allowed");
  refused("http://creativecommons.org/licenses/by-nc/4.0/", "license_not_allowed");
  refused("http://creativecommons.org/licenses/by-nc-nd/4.0/", "license_not_allowed");
  refused("http://creativecommons.org/licenses/by-nc-sa/4.0/", "license_not_allowed");
  refused("http://arxiv.org/licenses/nonexclusive-distrib/1.0/", "license_not_allowed");
  refused("http://creativecommons.org/licenses/by/3.0/", "license_not_allowed");
  refused("https://creativecommons.org/licenses/by/4.0/legalcode", "license_not_allowed");
  refused("https://creativecommons.org/licenses/by/4.0/?x=1", "license_not_allowed");
  refused("https://creativecommons.org:8443/licenses/by/4.0/", "license_not_allowed");
  refused("https://creativecommons.org.example.com/licenses/by/4.0/", "license_not_allowed");
  refused("ftp://creativecommons.org/licenses/by/4.0/", "license_not_allowed");
  refused("not a url", "license_not_allowed");
  refused(null, "license_missing");
  refused("", "license_missing");
});

test("the gate reads the licence the way arXiv's abs page links it", () => {
  const url = licenseFromAbsHtml(fixture("abs-2611.33791.html"));
  assert.equal(url, "https://creativecommons.org/licenses/by/4.0/");
  assert.equal(core.gateLicense(url).ok, true);
  const swapped = fixture("abs-2611.33791.html").replace("http://creativecommons.org/licenses/by/4.0/", "http://creativecommons.org/licenses/by-nc-nd/4.0/");
  assert.deepEqual(core.gateLicense(licenseFromAbsHtml(swapped)), { ok: false, code: "license_not_allowed" });
});

test("the extractor runs exactly one command, with the paths and environment its sandbox template installed", () => {
  assert.equal(
    core.extractCommand("2611.33791v1"),
    "/opt/paper-extract/venv/bin/paper-extract run extract/2611.33791v1.pdf --route pdf --out extract/out",
  );
  // the sandbox runs it under coreutils timeout (TERM at 600 s, KILL 30 s later), with its output sent to a log file,
  // so eve never holds the harness's output in memory, and with the server's SHA-256 of the PDF in PAPER_PDF_SHA256,
  // which the harness refuses to run without
  const sha = "0123456789abcdef".repeat(4);
  assert.equal(core.runCommand("2611.33791v1", sha), `PAPER_PDF_SHA256=${sha} timeout -k 30 600 ${core.extractCommand("2611.33791v1")} > extract/run.log 2>&1`);
  for (const bad of ["", sha.toUpperCase(), sha.slice(1), `${sha}0`, `${sha.slice(1)} `, `${sha.slice(2)}; `]) {
    assert.throws(() => core.runCommand("2611.33791v1", bad), /runCommand: not a SHA-256/, bad);
  }
  // the extraction record keeps the command without the hash, which it records beside the PDF's URL
  assert.ok(!core.extractCommand("2611.33791v1").includes("PAPER_PDF_SHA256"));
  assert.deepEqual(core.TIMED_OUT_EXIT_CODES, [124, 137]);
  assert.equal(core.bundleDir("2611.33791v1"), "extract/out/2611.33791v1/out");
  // extract-core.ts holds copies so the steps don't import sandbox.ts; these must match the template's.
  assert.equal(core.PAPER_EXTRACT_BIN, PAPER_EXTRACT_BIN);
  assert.deepEqual(core.EXTRACT_ENV, EXTRACT_ENV);
  assert.equal(String(core.ARXIV_VERSIONED_ID), String(ARXIV_VERSIONED_ID));
  for (const id of ["2611.33791v1", "2611.3379v12", "2611.33791v10"]) {
    assert.ok(ARXIV_VERSIONED_ID.test(id), id);
    assert.ok(core.ARXIV_VERSIONED_ID.test(id), id);
  }
  // One spelling per version: no v0 and no leading zeros, so one paper can't land twice under two folder names.
  for (const id of ["2611.33791", "2611.33791v", "2611.33791v0", "2611.33791v01", "2611.33791v0001", "2611.33791v1; rm -rf /", "../2611.33791v1", "2611.33791V1"]) {
    assert.ok(!ARXIV_VERSIONED_ID.test(id), id);
    assert.ok(!core.ARXIV_VERSIONED_ID.test(id), id);
  }
});

test("every command the extractor's server sends turns user namespaces off, closes other descriptors, and runs under a time limit in its own PID, mount, network and IPC namespaces, with a fresh /proc, an empty /run, a read-only /sys and a minimal /dev, as the child of a first process that checks the seccomp filter, in a bash with no capabilities, no_new_privs and the filter, in a session of its own", () => {
  const flags = "--no-new-privs --inh-caps=-all --ambient-caps=-all --bounding-set=-all";
  assert.equal(core.UNPRIVILEGED_FLAGS, flags);
  assert.equal(core.NAMESPACE_FLAGS, "--pid --fork --mount --kill-child --net --ipc");
  assert.equal(core.USERNS_OFF, "printf 0 > /proc/sys/user/max_user_namespaces || exit 120");
  const filter = "/opt/paper-extract/seccomp/filter.bpf";
  assert.equal(core.SECCOMP_FILTER, filter);
  assert.match(core.SECCOMP_SHA256, /^[0-9a-f]{64}$/);
  const setup =
    'R="/usr/bin/setpriv --reuid=0 --regid=0 --clear-groups -- /usr/bin/env -i"; ' +
    "$R /usr/bin/umount -n -l /proc && $R /usr/bin/mount -n -t proc -o nosuid,nodev,noexec proc /proc" +
    " && $R /usr/bin/mount -n -t tmpfs -o ro,nosuid,nodev,noexec,mode=0755,size=4k paper-extract-run /run" +
    " && $R /usr/bin/umount -n -l /sys && $R /usr/bin/mount -n -t sysfs -o ro,nosuid,nodev,noexec sysfs /sys" +
    " && $R /usr/bin/umount -n -l /dev && $R /usr/bin/mount -n -t tmpfs -o nosuid,noexec,mode=0755,size=4k paper-extract-dev /dev" +
    ' && $R /bin/sh -c "cd /dev && /usr/bin/mknod -m 666 null c 1 3 && /usr/bin/mknod -m 666 zero c 1 5 && /usr/bin/mknod -m 666 full c 1 7' +
    " && /usr/bin/mknod -m 666 random c 1 8 && /usr/bin/mknod -m 666 urandom c 1 9 && /usr/bin/ln -s /proc/self/fd fd" +
    " && /usr/bin/ln -s /proc/self/fd/0 stdin && /usr/bin/ln -s /proc/self/fd/1 stdout && /usr/bin/ln -s /proc/self/fd/2 stderr" +
    ' && /usr/bin/mkdir -m 755 shm"' +
    " && $R /usr/bin/mount -n -t tmpfs -o nosuid,nodev,noexec,mode=1777 paper-extract-shm /dev/shm" +
    " && $R /usr/bin/mount -n -o remount,ro,bind /dev || exit 121; " +
    `test "$(/usr/bin/stat -c %u:%g:%a:%F -- ${filter})" = "0:0:644:regular file" && test "$(/usr/bin/sha256sum < ${filter})" = "${core.SECCOMP_SHA256}  -" || exit 122`;
  assert.equal(core.NAMESPACE_SETUP, setup);
  // the namespace's first process keeps its capabilities and runs the command as its child: no exec, and a trailing
  // exit so bash doesn't exec the last command of its -c text in its own place
  const drop = `/usr/bin/setpriv ${flags} --seccomp-filter ${filter} -- /usr/bin/setsid -w /bin/bash -c "$1"; exit`;
  assert.equal(core.DROP, drop);
  const head = `${core.USERNS_OFF}; ${core.CLOSE_FDS}; exec /usr/bin/timeout -k 5`;
  const inner = `/usr/bin/unshare --pid --fork --mount --kill-child --net --ipc -- /bin/bash -c '${setup}; ${drop}' unprivileged`;
  assert.equal(
    core.unprivileged(core.runCommand("2611.33791v1", "ab".repeat(32)), core.RUN_SECONDS),
    `${head} 660 ${inner} 'PAPER_PDF_SHA256=${"ab".repeat(32)} timeout -k 30 600 /opt/paper-extract/venv/bin/paper-extract run extract/2611.33791v1.pdf --route pdf --out extract/out > extract/run.log 2>&1'`,
  );
  assert.ok(core.unprivileged("true").startsWith(`${head} 120 /usr/bin/unshare `));
  // the network probe: node by its path, sent as every command is but without --net, so it is in the sandbox's own
  // network namespace; extract-core.ts holds the template's text
  const probeText = `/usr/local/bin/node -e 'fetch("https://api.github.com",{signal:AbortSignal.timeout(3000)}).then(()=>process.exit(3),()=>process.exit(0))' >/dev/null 2>&1`;
  assert.equal(core.NODE, "/usr/local/bin/node");
  assert.equal(core.NETWORK_PROBE_TEXT, probeText);
  assert.equal(core.NETWORK_PROBE_FLAGS, "--pid --fork --mount --kill-child --ipc");
  assert.equal(core.NETWORK_PROBE, `${head} 30 ${inner.replace(" --kill-child --net --ipc ", " --kill-child --ipc ")} ${core.shellWord(probeText)}`);
  assert.equal(core.NETWORK_PROBE, core.unprivileged(probeText, 30).replace(" --kill-child --net --ipc ", " --kill-child --ipc "));
  assert.deepEqual([core.NODE, core.NETWORK_PROBE_TEXT, core.NETWORK_PROBE], [NODE, NETWORK_PROBE_TEXT, NETWORK_PROBE]);
  // it is not a wrapped command, so nothing takes it for one
  assert.equal(core.unprivilegedParts(core.NETWORK_PROBE), null);
  // no command sent outside the wrapper names a program PATH would find; the probe with a bare node would
  for (const c of [core.NETWORK_PROBE, core.SWEEP_COMMAND, core.INBOX_SEAL]) assert.deepEqual(barePrograms(c), [], c.slice(0, 80));
  assert.deepEqual(barePrograms(core.NETWORK_PROBE.replace(core.NODE, "node")), ["node"]);
  assert.deepEqual(barePrograms(core.SWEEP_COMMAND.replace("/usr/bin/readlink", "readlink")), ["readlink"]);
  for (const bad of [0, -1, 1.5, 3601, Number.NaN]) assert.throws(() => core.unprivileged("true", bad), /bad time limit/, String(bad));
  // the whole shell text goes inside, pipes, quotes and redirections included, and comes back out unchanged
  const commands = [
    core.runCommand("2611.33791v1", "ab".repeat(32)),
    core.pageCountCommand("extract/2611.33791v1.pdf"),
    core.bundleListingCommand("extract/out/2611.33791v1/out"),
    core.clearReportCommand("2611.33791v1"),
    core.readCommand([{ path: core.reportPath("2611.33791v1"), max: core.MAX_REPORT_BYTES }]),
    core.tailCommand(),
  ];
  for (const c of commands) assert.equal(core.unprivilegedText(core.unprivileged(c)), c, c);
  for (const c of commands) assert.deepEqual(core.unprivilegedParts(core.unprivileged(c, 77)), { text: c, seconds: 77 }, c);
  // bash reads each word back as the exact text, whatever quotes, backslashes, dollars or newlines it holds
  for (const text of [...commands, "it's", "''", "'\\''", "a\\b $HOME `id` \"x\"", "line one\nline two", ""])
    assert.equal(execFileSync("bash", ["-c", `printf '%s' ${core.shellWord(text)}`], { encoding: "utf8" }), text, JSON.stringify(text));
  // anything else is not one: no wrapper, other flags, text after the word, an unescaped quote
  const wrapped = core.unprivileged("true");
  const others = [
    wrapped.replace("--bounding-set=-all ", ""),
    wrapped.replace("--kill-child ", ""),
    wrapped.replace(" --net", ""),
    wrapped.replace("--mount ", "--mount-proc "),
    wrapped.replace("/usr/bin/setsid -w ", ""),
    wrapped.replace(" || exit 121", ""),
    wrapped.replace("$R /usr/bin/umount -n -l /proc && $R /usr/bin/mount -n -t proc -o nosuid,nodev,noexec proc /proc && ", ""),
    wrapped.replace(" && $R /usr/bin/mount -n -t tmpfs -o ro,nosuid,nodev,noexec,mode=0755,size=4k paper-extract-run /run", ""),
    wrapped.replace('/bin/bash -c "$1"; exit\' unprivileged', "/bin/bash -c; exit' unprivileged"),
    wrapped.replace(" --ipc", ""),
    wrapped.replace(`--seccomp-filter ${filter} `, ""),
    wrapped.replace('"$1"; exit\'', '"$1"\''),
    wrapped.replace("; /usr/bin/setpriv --no-new-privs", "; exec /usr/bin/setpriv --no-new-privs"),
    wrapped.replace(" && $R /usr/bin/umount -n -l /sys && $R /usr/bin/mount -n -t sysfs -o ro,nosuid,nodev,noexec sysfs /sys", ""),
    wrapped.replace(" && $R /usr/bin/mount -n -o remount,ro,bind /dev", ""),
    wrapped.replace(" || exit 122", ""),
    wrapped.replace(core.SECCOMP_SHA256, "0".repeat(64)),
    wrapped.replace(`${core.USERNS_OFF}; `, ""),
    wrapped.replace(" || exit 120", ""),
    wrapped.replace(`${core.CLOSE_FDS}; `, ""),
    wrapped.replace("/usr/bin/timeout -k 5 120 ", ""),
    wrapped.replace("-k 5 120", "-k 5 0"),
    wrapped.replace("-k 5 120", "-k 5 99999"),
  ];
  for (const c of others) assert.notEqual(c, wrapped, "each variant changes the command");
  for (const c of ["true", ...others, `${wrapped}; id`, `${wrapped.slice(0, -1)}'x'`, wrapped.replace("exec ", "")])
    assert.equal(core.unprivilegedText(c), null, c);
});

test("the wrapper's descriptor loop closes every descriptor above 2 and leaves 0, 1 and 2", (t) => {
  // it needs bash 4.1 or later ({fd}>&-), as the sandbox has; macOS ships 3.2
  const bash = ["/bin/bash", "/usr/bin/bash", "/usr/local/bin/bash", "/opt/homebrew/bin/bash"].find((b) => {
    try {
      return /^[5-9]/.test(execFileSync(b, ["-c", "echo $BASH_VERSION"], { encoding: "utf8" }));
    } catch {
      return false;
    }
  });
  if (!bash && process.platform !== "linux") return t.skip("no bash 5 on this machine");
  assert.ok(bash, "bash 5 on Linux");
  // the probe for a closed descriptor fails, so the loop's status is not 0; only the printed list is checked
  const out = execFileSync(bash, ["-c", `exec 7</dev/null 9>/dev/null 300>/dev/null; ${core.CLOSE_FDS}; for f in 0 1 2 7 9 300; do { true >&$f; } 2>/dev/null && printf '%s ' $f; done; exit 0`], { encoding: "utf8" });
  assert.equal(out, "0 1 2 ");
});

test("extract-steps.ts sends every sandbox command through one function, which wraps it in unprivileged()", () => {
  const src = readFileSync(new URL("../agent/lib/extract-steps.ts", import.meta.url), "utf8");
  // the calls that run a command: one inside runUnprivileged, and one inside runFull, which runs only the network probe,
  // the sweep and the inbox seal, fixed text with no input, from /; no other way into the sandbox's shell
  assert.equal(src.split("sandbox.run(").length - 1, 2);
  const fn = src.slice(src.indexOf("function runUnprivileged("), src.indexOf("\n}\n", src.indexOf("function runUnprivileged(")));
  assert.ok(fn.includes("const wrapped = core.unprivileged(command, opts.seconds);") && fn.includes("sandbox.run(opts.env ? { command: wrapped, env: opts.env } : { command: wrapped })"));
  assert.ok(src.includes("\nconst FULL_COMMANDS: readonly string[] = [core.NETWORK_PROBE, core.SWEEP_COMMAND, core.INBOX_SEAL];\n"));
  assert.equal(src.split("FULL_COMMANDS").length - 1, 2);
  const full = src.slice(src.indexOf("function runFull("), src.indexOf("\n}\n", src.indexOf("function runFull(")));
  assert.ok(full.includes("if (!FULL_COMMANDS.includes(command)) throw new Error(") && full.includes('return sandbox.run({ command, workingDirectory: "/" });'));
  assert.ok(full.indexOf("throw new Error(") < full.indexOf("sandbox.run("), "the check comes before the command runs");
  // the probe in the sandbox's own network namespace (a wrapped command has one of its own), before anything else
  assert.deepEqual(src.match(/(?:runFull|mustFull)\(sandbox, [^)]*\)/g), [
    "runFull(sandbox, command)", "runFull(sandbox, core.NETWORK_PROBE)", "mustFull(sandbox, core.SWEEP_COMMAND)", "mustFull(sandbox, core.INBOX_SEAL)", "mustFull(sandbox, core.SWEEP_COMMAND)",
  ]);
  assert.doesNotMatch(src, /runUnprivileged\(sandbox, (core\.)?NETWORK_PROBE/);
  assert.doesNotMatch(src, /video-config/);
  const stage = src.slice(src.indexOf("export async function stagePaper("), src.indexOf("\n}\n", src.indexOf("export async function stagePaper(")));
  assert.ok(stage.indexOf("runFull(sandbox, core.NETWORK_PROBE)") > 0 && stage.indexOf("runFull(sandbox, core.NETWORK_PROBE)") < stage.search(/runUnprivileged|mustFull|readAbs|writeFiles/));
  // sandbox.run is named only there, so no .call, .apply or bind sends a command past them
  assert.equal(src.split("sandbox.run").length - 1, 2);
  assert.doesNotMatch(src, /sandbox\??\.(exec|spawn|runCommand)\(/);
  // files come back only through a wrapped command, never the sandbox's file API
  assert.doesNotMatch(src, /\.read(Binary)?File\b/);
  assert.equal(src.split("runUnprivileged(sandbox, ").length - 1, 8);
  // the server writes one file, and only to the inbox, which no command can write
  assert.equal(src.split("writeFiles(").length - 1, 1);
  assert.ok(src.includes("sandbox.writeFiles({ files: [{ path: core.INBOX_PDF, content: pdf.bytes }] });"));
});

test("the PDF goes in through a root-owned inbox, and a wrapped command copies it to extract/ and checks its SHA-256", () => {
  const id = "2611.33791v1";
  const sum = "ab".repeat(32);
  assert.equal(core.PDF_INBOX, "/opt/paper-extract/inbox");
  assert.equal(core.INBOX_PDF, `${core.PDF_INBOX}/paper.pdf`);
  // the template makes it, root's, 755, before the lock-down's chown and chmod (sandbox.ts holds the same path)
  assert.equal(PDF_INBOX, core.PDF_INBOX);
  assert.ok(LOCKDOWN_COMMANDS.some((c) => c.startsWith(`sudo install -d -o root -g root -m 0755 ${PDF_INBOX} && sudo chown -R root:root `)));
  assert.equal(
    core.stageCommand(id, sum),
    `rm -rf extract && mkdir -p extract && cp -- /opt/paper-extract/inbox/paper.pdf extract/${id}.pdf && h=$(sha256sum < extract/${id}.pdf) && test "$h" = "${sum}  -" || exit 4`,
  );
  for (const bad of ["AB".repeat(32), "ab".repeat(31), `${sum}; true`, ""]) assert.throws(() => core.stageCommand(id, bad), /not a SHA-256/, bad);
  // run in bash, with the inbox moved to a temporary folder: a fresh extract/, the copy, and exit 4 on another hash
  const dir = mkdtempSync(join(tmpdir(), "paper-desk-stage-"));
  try {
    const inbox = join(dir, "inbox.pdf");
    writeFileSync(inbox, "%PDF-1.4 staged\n");
    const right = execFileSync("sha256sum", [inbox], { encoding: "utf8" }).slice(0, 64);
    mkdirSync(join(dir, "w/extract"), { recursive: true });
    symlinkSync(join(dir, "elsewhere"), join(dir, `w/extract/${id}.pdf`));
    const stage = (h: string) => {
      try {
        execFileSync("bash", ["-c", core.stageCommand(id, h).replace(core.INBOX_PDF, inbox)], { cwd: join(dir, "w") });
        return 0;
      } catch (e) {
        return (e as { status: number }).status;
      }
    };
    assert.equal(stage(right), 0);
    assert.equal(readFileSync(join(dir, `w/extract/${id}.pdf`), "utf8"), "%PDF-1.4 staged\n");
    assert.throws(() => readFileSync(join(dir, "elsewhere")), /ENOENT/, "the symlink was removed with extract/, not followed");
    assert.equal(stage(sum), 4);
    rmSync(inbox);
    assert.equal(stage(right), 4);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("the bundle listing is cut one byte past its cap, and the page count keeps only pdfinfo's Pages line", () => {
  assert.equal(
    core.listingCommand("extract/out/2611.33791v1/out"),
    "set -o pipefail; find extract/out/2611.33791v1/out -mindepth 1 \\( -type d -uid \"$(id -u)\" -printf 'd\\t0\\t%P\\n' \\) -o \\( -type f -links 1 -uid \"$(id -u)\" -printf 'f\\t%s\\t%P\\n' \\) -o -printf 'x\\t0\\t%P\\n' | head -c 262145",
  );
  // the server's listing first checks that the bundle folder resolves to itself
  assert.equal(
    core.bundleListingCommand("extract/out/2611.33791v1/out"),
    `test "$(realpath -e -- 'extract/out/2611.33791v1/out')" = "$(pwd -P)/"'extract/out/2611.33791v1/out' || exit 3; ${core.listingCommand("extract/out/2611.33791v1/out")}`,
  );
  // a file is read only when it passes the same rule as a bundle file, in the command that reads it, at most max + 1 bytes
  assert.equal(
    core.readCommand([{ path: "extract/out/2611.33791v1/out/validation_report.md", max: 10 }]),
    `set -o pipefail; test "$(realpath -e -- 'extract/out/2611.33791v1/out/validation_report.md')" = "$(pwd -P)/"'extract/out/2611.33791v1/out/validation_report.md' && test "$(find 'extract/out/2611.33791v1/out/validation_report.md' -maxdepth 0 -type f -links 1 -uid "$(id -u)")" = 'extract/out/2611.33791v1/out/validation_report.md' || exit 3; printf 'b '; head -c 11 -- 'extract/out/2611.33791v1/out/validation_report.md' | base64 -w0 || exit 4; echo`,
  );
  assert.equal(core.tailCommand(), 'test "$(find extract/run.log -maxdepth 0 -type f -links 1 -uid "$(id -u)")" = extract/run.log && tail -c 1000 extract/run.log');
  // what a read printed: exactly one line of "b " and canonical base64 per file, the final newline optional
  const enc = (t: string) => `b ${Buffer.from(t).toString("base64")}`;
  assert.deepEqual(core.parseReads(`${enc("ab")}\n${enc("")}\n`, 2)?.map((b) => Buffer.from(b).toString()), ["ab", ""]);
  assert.deepEqual(core.parseReads(enc("xyz"), 1)?.map((b) => Buffer.from(b).toString()), ["xyz"]);
  for (const [out, n] of [[`${enc("ab")}\n`, 2], [`${enc("ab")}\n${enc("c")}\n`, 1], ["YWI=\n", 1], ["b YW\n", 1], ["b YWJ=\n", 1], ["b YW I=\n", 1], [`${enc("ab")}\n\n`, 1], ["", 1]] as const)
    assert.equal(core.parseReads(out, n), null, JSON.stringify(out));
  // reads are grouped up to 4 MiB and 64 files; a larger file goes alone
  const MiB = 1024 * 1024;
  assert.deepEqual(core.readBatches([1, 2, 3].map((size) => ({ size: size * MiB }))).map((b) => b.map((f) => f.size / MiB)), [[1, 2], [3]]);
  assert.deepEqual(core.readBatches([{ size: 5 * MiB }, { size: 1 }]).map((b) => b.length), [1, 1]);
  assert.deepEqual(core.readBatches(Array.from({ length: 130 }, () => ({ size: 1 }))).map((b) => b.length), [64, 64, 2]);
  assert.equal(core.pageCountCommand("extract/2611.33791v1.pdf"), "set -o pipefail; timeout -k 5 60 pdfinfo extract/2611.33791v1.pdf 2>/dev/null | grep '^Pages:' | head -c 256");
  assert.equal(core.parsePageCount("Pages:          28\n"), 28);
  assert.equal(core.parsePageCount("Pages: 150"), 150);
  // Anything but one Pages line with a positive count is unreadable: two lines (a title can't add one), none, zero.
  for (const out of ["", "Pages: 0\n", "Pages: 12\nPages: 1\n", "Pages: -3\n", "Pages: 3 x\n", "Title: Pages: 4\n"]) assert.equal(core.parsePageCount(out), null, JSON.stringify(out));
  assert.equal(core.MAX_PAGES, 150);
});

test("a PDF redirect may only go to this paper's own /pdf/ path on arxiv.org", () => {
  const ok = (u: string) => isPdfRedirect(new URL(u), "2611.33791v1");
  assert.ok(ok("https://arxiv.org/pdf/2611.33791v1"));
  assert.ok(ok("https://arxiv.org/pdf/2611.33791v1.pdf"));
  for (const u of [
    "https://arxiv.org/pdf/2611.33791v2",
    "https://arxiv.org/pdf/2611.00001v1",
    "https://arxiv.org/pdf/2611.33791v1/",
    "https://arxiv.org/abs/2611.33791v1",
    "https://arxiv.org/pdf/2611.33791v1?x=1",
    "https://arxiv.org/pdf/2611.33791v1#p2",
    "http://arxiv.org/pdf/2611.33791v1",
    "https://export.arxiv.org/pdf/2611.33791v1",
    "https://user@arxiv.org/pdf/2611.33791v1",
  ])
    assert.ok(!ok(u), u);
});

test("a bundle's tag is named from the id and the PDF hash; cleanup lists one paper's tags or every paper's", () => {
  const sha = "a".repeat(64);
  assert.equal(core.bundleTag("2611.33791v1", sha), `extract-bundle/2611.33791v1/${sha}`);
  assert.throws(() => core.bundleTag("2611.33791v01", sha));
  assert.throws(() => core.bundleTag("2611.33791v1", "abc"));
  assert.ok(core.isBundleTagFor(`refs/tags/extract-bundle/2611.33791v1/${sha}`, "2611.33791v1"));
  // matching-refs is a string prefix match: v1's prefix also finds v10's tags, which cleanup must leave alone.
  assert.ok(!core.isBundleTagFor(`refs/tags/extract-bundle/2611.33791v10/${sha}`, "2611.33791v1"));
  assert.ok(!core.isBundleTagFor(`refs/tags/extract-bundle/2611.33791v1/${sha}/x`, "2611.33791v1"));
  assert.ok(!core.isBundleTagFor(`refs/heads/extract-bundle/2611.33791v1/${sha}`, "2611.33791v1"));
  // The listing prefix ends in a slash, so GitHub doesn't list v10's tags under v1 in the first place.
  assert.equal(core.bundleTagListPrefix("2611.33791v1"), "tags/extract-bundle/2611.33791v1/");
  assert.equal(core.bundleTagListPrefix(), "tags/extract-bundle/");
  assert.throws(() => core.bundleTagListPrefix("2611.33791"));
  // The end-of-run sweep takes a bundle tag of any paper, and only one of the shape uploadBundle writes.
  for (const id of ["2611.33791v1", "2611.33791v10", "2611.27106v2"]) assert.ok(core.isBundleTag(`refs/tags/extract-bundle/${id}/${sha}`), id);
  for (const ref of [
    `refs/tags/extract-bundle/2611.33791/${sha}`,
    `refs/tags/extract-bundle/2611.33791v01/${sha}`,
    `refs/tags/extract-bundle/2611.33791v1/${"A".repeat(64)}`,
    `refs/tags/extract-bundle/2611.33791v1/${sha}/x`,
    `refs/tags/extract-bundle/${sha}`,
    `refs/tags/v1.0`,
    `refs/heads/extract-bundle/2611.33791v1/${sha}`,
  ])
    assert.ok(!core.isBundleTag(ref), ref);
});

test("hidden text is counted per file: control characters but tab, newline and CRLF; format characters; HTML comments", () => {
  assert.deepEqual(core.hiddenTextCounts("plain text\twith a tab\n"), { control: 0, format: 0, html_comments: 0 });
  // The harness writes its CSVs with CRLF line endings; those are newlines, not control characters.
  assert.deepEqual(core.hiddenTextCounts("a,b\r\n1,2\r\n"), { control: 0, format: 0, html_comments: 0 });
  assert.deepEqual(core.hiddenTextCounts("bell\u0007 lone\r null\u0000 del\u007f"), { control: 4, format: 0, html_comments: 0 });
  assert.deepEqual(core.hiddenTextCounts("zero\u200bwidth \u202eevil\u202c soft\u00adhyphen \ufeff"), { control: 0, format: 5, html_comments: 0 });
  assert.deepEqual(core.hiddenTextCounts("a <!-- hidden --> b <!--x-->"), { control: 0, format: 0, html_comments: 2 });
  // A byte-order mark at the start of a file is a format character too, when the decoder keeps it.
  const bom = new Uint8Array([0xef, 0xbb, 0xbf, ...new TextEncoder().encode("text\n")]);
  assert.deepEqual(core.hiddenTextCounts(new TextDecoder("utf-8", { ignoreBOM: true }).decode(bom)), { control: 0, format: 1, html_comments: 0 });
  assert.deepEqual(core.hiddenTextCounts(new TextDecoder().decode(bom)), { control: 0, format: 0, html_comments: 0 }, "the default decoder drops it");
});

test("a bundle keeps the harness's text and data files, leaves out the PNG crops and refuses anything else", () => {
  for (const p of ["paper.md", "paper.slim.md", "index.json", "equations.json", "references.json", "validation_report.md", "parts/table04.md", "parts/references.md", "tables/table01.csv", "tables/table01.json", "figures/figure2.json"])
    assert.equal(core.classifyBundlePath(p), "keep", p);
  for (const p of ["figures/figure1.png", "equations/eq3.png"]) assert.equal(core.classifyBundlePath(p), "crop", p);
  for (const p of ["extraction.json", "code/run.py", "figures/figure1.svg", "parts/a/b.md", "parts/../x.md", "../paper.md", "/paper.md", "parts/.hidden.md", "tables/t.csv\nx", "README.md", "parts/x.md.sh"])
    assert.equal(core.classifyBundlePath(p), "reject", JSON.stringify(p));
});

test("an empty table part is only fences and whitespace", () => {
  assert.equal(core.isEmptyPart("```text\n\n```\n"), true);
  assert.equal(core.isEmptyPart("\n"), true);
  assert.equal(core.isEmptyPart("```text\na | b\n```\n"), false);
  assert.equal(core.isEmptyPart("**Table 1.** Results\n"), false);
});

test("the report parser reads the verdict and the two shares", () => {
  const report = "# Validation\n\n**Verdict: PASS**\n\n- Exact 8-gram coverage (strictest view): **99.75%**\n- Accounted for: **100.00%**\n";
  assert.deepEqual(core.parseReport(report), { verdict: "PASS", accounted: 100, exact: 99.75 });
  assert.deepEqual(core.parseReport("**Verdict: FAIL** (failures: unaccounted text)"), { verdict: "FAIL", accounted: null, exact: null });
  assert.deepEqual(core.parseReport("no verdict here"), { verdict: null, accounted: null, exact: null });
});

test("the root's tree check takes only allowed plain files within the caps, with every required file", () => {
  const sha = "a".repeat(40);
  const blob = (path: string, size = 10) => ({ path, type: "blob", mode: "100644", sha, size });
  const good = [
    ...["paper.md", "paper.slim.md", "index.json", "validation_report.md", "extraction.json", "parts/table04.md"].map((p) => blob(p)),
    { path: "parts", type: "tree", mode: "040000", sha },
  ];
  assert.deepEqual(core.checkBundleTree(good, false).problems, []);
  assert.equal(core.checkBundleTree(good, false).blobs.length, 6);
  const problems = (entries: core.TreeEntry[], truncated = false) => core.checkBundleTree(entries, truncated).problems;
  assert.deepEqual(problems(good, true), ["tree_truncated"]);
  assert.deepEqual(problems([...good, blob("evil.sh")]), ["path_not_allowed"]);
  assert.deepEqual(problems([...good, blob("figures/figure1.png")]), ["path_not_allowed"]);
  assert.deepEqual(problems([...good, { ...blob("parts/x.md"), mode: "100755" }]), ["entry_not_a_file"]);
  assert.deepEqual(problems([...good, { ...blob("parts/x.md"), mode: "120000" }]), ["entry_not_a_file"]);
  assert.deepEqual(problems([...good, { path: "code", type: "tree", mode: "040000", sha }]), ["dir_not_allowed"]);
  assert.deepEqual(problems([...good, blob("parts/big.md", core.MAX_FILE_BYTES + 1)]), ["file_too_large"]);
  assert.deepEqual(problems(good.filter((e) => e.path !== "extraction.json")), ["required_file_missing"]);
  const many = Array.from({ length: core.MAX_FILES }, (_, i) => blob(`parts/p${i}.md`));
  assert.deepEqual(problems([...good, ...many]), ["too_many_files"]);
  const heavy = Array.from({ length: 6 }, (_, i) => blob(`parts/h${i}.md`, core.MAX_FILE_BYTES));
  assert.deepEqual(problems([...good, ...heavy]), ["bundle_too_large"]);
});

test("the attribution names the source, licence and PDF hash, and carries the abs page's names only as plain text", () => {
  const md = core.attributionMarkdown({
    arxivId: "2611.33791v1",
    title: "A <b>title</b> with [a link](https://evil.example) and `code`",
    authors: ["Ada Lovelace", "Alan *Turing*", "\u202eevil\u202c Name"],
    license: { url: "https://creativecommons.org/licenses/by/4.0/", name: "CC BY 4.0" },
    pdfSha256: "f".repeat(64),
    pdfBytes: 1234,
    paperDeskCommit: "c".repeat(40),
    verdict: "PASS",
    accounted: 100,
    exact: 99.75,
    emptyParts: ["parts/table04.md"],
    omittedCrops: 7,
    hiddenText: [
      { path: "paper.md", control: 0, format: 2, html_comments: 1 },
      { path: "tables/table01.csv", control: 1, format: 0, html_comments: 0 },
    ],
  });
  assert.match(md, /^# 2611\.33791v1: attribution$/m);
  assert.match(md, /^- arXiv: https:\/\/arxiv\.org\/abs\/2611\.33791v1$/m);
  assert.match(md, /^- Licence: CC BY 4\.0, https:\/\/creativecommons\.org\/licenses\/by\/4\.0\/$/m);
  assert.match(md, new RegExp(`SHA-256 \`${"f".repeat(64)}\``));
  assert.match(md, /paper-extract \(commit 2428939/);
  assert.match(md, /converted from its PDF and annotated/);
  assert.match(md, /`parts\/table04\.md`/);
  assert.match(md, /7 left out/);
  // The abs page's text arrives without markup, links, code spans or bidi controls.
  assert.doesNotMatch(md, /<b>|evil\.example|\u202e|\u202c/);
  assert.match(md, /- Title: A title with a link and \\`code\\`/);
  // Markdown characters are escaped, so they show as typed instead of formatting.
  assert.match(md, /Alan \\\*Turing\\\*/);
  // Text a rendered view doesn't show is listed per file, with only the non-zero counts.
  assert.match(md, /^## Text a rendered view doesn't show$/m);
  assert.match(md, /^- `paper\.md`: 2 format characters, 1 HTML comment$/m);
  assert.match(md, /^- `tables\/table01\.csv`: 1 control character$/m);
  const clean = core.attributionMarkdown({
    arxivId: "2611.33791v1",
    title: "T",
    authors: [],
    license: { url: "https://creativecommons.org/licenses/by/4.0/", name: "CC BY 4.0" },
    pdfSha256: "f".repeat(64),
    pdfBytes: 1,
    paperDeskCommit: null,
    verdict: "PASS",
    accounted: 100,
    exact: 99,
    emptyParts: [],
    omittedCrops: 0,
    hiddenText: [],
  });
  assert.match(clean, /No file has control characters other than tab and newline/);
});
