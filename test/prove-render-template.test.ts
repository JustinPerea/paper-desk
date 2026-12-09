import { strict as assert } from "node:assert";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

/**
 * scripts/prove-render.sh decides whether the renderer's sandbox template exists from `vercel sandbox list`, not from
 * the build log (eve logs the "sandbox template" line only when it builds one). These tests run the sourced check
 * against a stub `vercel` that prints the CLI's table, so nothing touches Vercel.
 */
const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

const HEADER = "NAME  STATUS  CREATED  REGION  MEMORY  VCPUS  IMAGE/RUNTIME  TIMEOUT  SNAPSHOT  MOUNTS  TAGS  CPU  NETWORK (OUT/IN)";
const TEMPLATE = `eve-sbx-tpl-vercel-${"a1b2c3d4".repeat(4)}  stopped  3 days ago  iad1  4,096 MB  2  node24  -  snap_abc123  -  -  -  - / -`;

/** Runs renderer_template_present with a stub CLI that prints `stdout` and exits with `status`. */
function check(stdout: string, status = 0, log?: string): { code: number | null; out: string; err: string } {
  const dir = mkdtempSync(join(tmpdir(), "prove-render-test-"));
  try {
    const stub = join(dir, "vercel");
    writeFileSync(stub, `#!/usr/bin/env bash\ncat <<'EOF'\n${stdout}\nEOF\nexit ${status}\n`);
    chmodSync(stub, 0o755);
    const logFile = join(dir, "build.log");
    writeFileSync(logFile, log ?? "");
    const r = spawnSync("bash", ["-c", `. scripts/sandbox-template.sh; renderer_template_present "$1"`, "bash", logFile], {
      cwd: ROOT,
      env: { PATH: process.env.PATH ?? "", VERCEL_BIN: stub },
      encoding: "utf8",
    });
    return { code: r.status, out: r.stdout, err: r.stderr };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test("a template row in the list passes, with no line in the build log (the reused-template case)", () => {
  const r = check(`${HEADER}\n${TEMPLATE}`);
  assert.equal(r.code, 0);
  assert.match(r.out, /eve-sbx-tpl-vercel-a1b2c3d4/);
});

test("colour codes around the name do not hide the row", () => {
  const r = check(`${HEADER}\n\u001b[36meve-sbx-tpl-vercel-${"0f".repeat(16)}\u001b[39m  stopped  1 day ago`);
  assert.equal(r.code, 0);
});

test("only a session sandbox in the list fails and names what it looked for", () => {
  const r = check(`${HEADER}\neve-sbx-vercel-${"ab".repeat(16)}  running  1 minute ago  iad1`);
  assert.equal(r.code, 1);
  assert.match(r.err, /no renderer sandbox template found/);
  assert.match(r.err, /eve-sbx-tpl-vercel-\*/);
  assert.match(r.err, /sandbox template "subagents\/renderer"/);
});

test("an empty list fails", () => {
  assert.equal(check(HEADER).code, 1);
  assert.equal(check("").code, 1);
});

test("the build log line still counts when the list shows nothing", () => {
  const r = check(HEADER, 0, 'prepared sandbox template "subagents/renderer"\n');
  assert.equal(r.code, 0);
  assert.match(r.out, /build log/);
});

test("a failing CLI with no log line fails and reports the CLI's output", () => {
  const r = check("Error: not linked to a project", 1);
  assert.equal(r.code, 1);
  assert.match(r.err, /failed with status 1: Error: not linked/);
});

test("a failing CLI still passes on the log line", () => {
  assert.equal(check("Error: not linked", 1, 'sandbox template "subagents/renderer": built\n').code, 0);
});
