import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { APP_LOGIN, credentials } from "../agent/lib/github";
import publishNight from "../agent/tools/publish_night";
import { syntheticMp4 } from "./support/local-sandbox";

const DATE = "2026-11-26";
const PR = 77;
const BASE_SHA = "1".repeat(40);
const HEAD_SHA = "2".repeat(40);
const MERGE_SHA = "3".repeat(40);

const html27106 = readFileSync(new URL("./fixtures/2611.27106v1.html", import.meta.url), "utf8");
const abs27106 = readFileSync(new URL("./fixtures/abs-2611.27106.html", import.meta.url), "utf8");
const goldRecordStr = readFileSync(new URL("./fixtures/gold/2611.27106.record.json", import.meta.url), "utf8");
const goldScriptStr = readFileSync(new URL("./fixtures/gold/2611.27106.script.json", import.meta.url), "utf8");
const validVerificationStr = JSON.stringify({
  ...JSON.parse(readFileSync(new URL("../nights/2026-11-26/verification.json", import.meta.url), "utf8")),
  arxiv_id: "2611.27106",
  version: "v1",
});
const scriptSha256 = createHash("sha256").update(goldScriptStr).digest("hex");
const validVideoBytes = syntheticMp4(95, `paper-desk night ${DATE} script-sha256 ${scriptSha256}`);

const scheduleCtx = {
  session: {
    auth: {
      current: { authenticator: "app", principalId: "eve:app", principalType: "runtime" },
    },
  },
};

function ghFile(content: string | Uint8Array) {
  return new Response(JSON.stringify({ type: "file", encoding: "base64", content: Buffer.from(content).toString("base64") }), { status: 200 });
}

interface MockGitHubOpts {
  prOverrides?: Record<string, unknown>;
  compare?: Record<string, unknown>;
  mainRecordStatus?: number;
  verificationContent?: string;
  includeVideo?: boolean;
}

async function runPublish(opts: MockGitHubOpts = {}) {
  const requests: { method: string; url: string; body?: unknown }[] = [];
  const origFetch = globalThis.fetch;
  const origToken = credentials.installationToken;
  (credentials as { installationToken?: unknown }).installationToken = "test-token";

  const defaultFiles = [
    { filename: `nights/${DATE}/record.json`, status: "added" },
    { filename: `nights/${DATE}/script.json`, status: "added" },
    { filename: `nights/${DATE}/verification.json`, status: "added" },
    ...(opts.includeVideo ? [{ filename: `nights/${DATE}/video.mp4`, status: "added" }] : []),
  ];
  const prData = {
    state: "open",
    changed_files: defaultFiles.length,
    head: { ref: `night/${DATE}`, sha: HEAD_SHA, repo: { full_name: "JustinPerea/paper-desk" } },
    base: { ref: "main", sha: BASE_SHA, repo: { full_name: "JustinPerea/paper-desk" } },
    user: { login: APP_LOGIN },
    ...opts.prOverrides,
  };
  const compareData = opts.compare ?? {
    status: "ahead",
    total_commits: 3,
    commits: [{}, {}, {}],
    files: defaultFiles,
  };
  const mainRecordStatus = opts.mainRecordStatus ?? 404;

  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    const method = init?.method ?? "GET";
    const body = typeof init?.body === "string" ? JSON.parse(init.body) : undefined;
    requests.push({ method, url, body });

    if (url.endsWith(`/pulls/${PR}`)) return new Response(JSON.stringify(prData), { status: 200 });
    if (url.includes(`/pulls/${PR}/files`)) return new Response(JSON.stringify(defaultFiles), { status: 200 });
    if (url.endsWith(`/compare/${BASE_SHA}...${HEAD_SHA}`)) return new Response(JSON.stringify(compareData), { status: 200 });
    if (url.endsWith(`/contents/nights/${DATE}/record.json?ref=main`)) {
      return mainRecordStatus === 200
        ? ghFile(goldRecordStr)
        : new Response(JSON.stringify({ message: "error" }), { status: mainRecordStatus });
    }
    if (url.endsWith(`/contents/nights/${DATE}/record.json?ref=${HEAD_SHA}`)) return ghFile(goldRecordStr);
    if (url.endsWith(`/contents/nights/${DATE}/script.json?ref=${HEAD_SHA}`)) return ghFile(goldScriptStr);
    if (url.endsWith(`/contents/nights/${DATE}/verification.json?ref=${HEAD_SHA}`)) {
      return ghFile(opts.verificationContent ?? validVerificationStr);
    }
    if (url.endsWith(`/contents/nights/${DATE}/video.mp4?ref=${HEAD_SHA}`)) return ghFile(validVideoBytes);
    if (url.endsWith(`/pulls/${PR}/merge`) && method === "PUT") {
      return new Response(JSON.stringify({ merged: true, sha: MERGE_SHA }), { status: 200 });
    }
    if (url === "https://arxiv.org/html/2611.27106v1") return new Response(html27106, { status: 200 });
    if (url === "https://arxiv.org/abs/2611.27106v1") return new Response(abs27106, { status: 200 });
    return new Response("not found", { status: 404 });
  }) as typeof fetch;

  try {
    const result = await publishNight.execute({ pr: PR, head_sha: HEAD_SHA }, scheduleCtx as never);
    return { result, requests };
  } finally {
    globalThis.fetch = origFetch;
    (credentials as { installationToken?: unknown }).installationToken = origToken;
  }
}

test("F6: publish_night lists files via GET /compare/{base_sha}...{head_sha} and merges with sha: head_sha", async () => {
  const { result, requests } = await runPublish({ includeVideo: true });
  assert.deepEqual(result, { merged: true, sha: MERGE_SHA });
  assert.ok(
    requests.some((r) => r.method === "GET" && r.url.endsWith(`/compare/${BASE_SHA}...${HEAD_SHA}`)),
    "expected GET /compare/{base_sha}...{head_sha}",
  );
  assert.ok(
    !requests.some((r) => r.url.includes(`/pulls/${PR}/files`)),
    "must not call unpinned /pulls/{pr}/files",
  );
  const mergeReq = requests.find((r) => r.method === "PUT" && r.url.endsWith(`/pulls/${PR}/merge`));
  assert.deepEqual(mergeReq?.body, { merge_method: "squash", sha: HEAD_SHA });
});

test("F6: refuses renamed files, removed files, and any file with previous_filename", async () => {
  const renamed = [
    { filename: `nights/${DATE}/record.json`, status: "renamed", previous_filename: "agent/agent.ts" },
    { filename: `nights/${DATE}/script.json`, status: "added" },
  ];
  await assert.rejects(
    () => runPublish({ prOverrides: { changed_files: 2 }, compare: { status: "ahead", total_commits: 1, commits: [{}], files: renamed } }),
    /status|rename|previous_filename/i,
  );

  const modifiedWithPrev = [
    { filename: `nights/${DATE}/record.json`, status: "modified", previous_filename: "agent/agent.ts" },
    { filename: `nights/${DATE}/script.json`, status: "added" },
  ];
  await assert.rejects(
    () => runPublish({ prOverrides: { changed_files: 2 }, compare: { status: "ahead", total_commits: 1, commits: [{}], files: modifiedWithPrev } }),
    /previous_filename|rename|status/i,
  );

  const removed = [
    { filename: `nights/${DATE}/record.json`, status: "added" },
    { filename: `nights/${DATE}/script.json`, status: "added" },
    { filename: `nights/${DATE}/verification.json`, status: "removed" },
  ];
  await assert.rejects(
    () => runPublish({ prOverrides: { changed_files: 3 }, compare: { status: "ahead", total_commits: 1, commits: [{}], files: removed } }),
    /status|removed/i,
  );
});

test("F6: refuses when compare file list may be truncated", async () => {
  const manyFiles = Array.from({ length: 300 }, () => ({ filename: `nights/${DATE}/record.json`, status: "added" }));
  await assert.rejects(
    () => runPublish({ prOverrides: { changed_files: 300 }, compare: { status: "ahead", total_commits: 1, commits: [{}], files: manyFiles } }),
    /truncat|300/i,
  );

  await assert.rejects(
    () => runPublish({ compare: { status: "ahead", total_commits: 1, commits: [{}] } }),
    /truncat|missing|files/i,
  );

  await assert.rejects(
    () =>
      runPublish({
        compare: {
          status: "ahead",
          total_commits: 251,
          commits: Array.from({ length: 250 }, () => ({})),
          files: [
            { filename: `nights/${DATE}/record.json`, status: "added" },
            { filename: `nights/${DATE}/script.json`, status: "added" },
          ],
        },
        prOverrides: { changed_files: 2 },
      }),
    /truncat|commit/i,
  );

  await assert.rejects(
    () =>
      runPublish({
        prOverrides: { changed_files: 4 },
        compare: {
          status: "ahead",
          total_commits: 1,
          commits: [{}],
          files: [
            { filename: `nights/${DATE}/record.json`, status: "added" },
            { filename: `nights/${DATE}/script.json`, status: "added" },
            { filename: `nights/${DATE}/verification.json`, status: "added" },
          ],
        },
      }),
    /truncat|changed_files|match/i,
  );
});

test("F6: refuses when nights/<date>/record.json already exists on main or when the main check fails", async () => {
  await assert.rejects(() => runPublish({ mainRecordStatus: 200 }), /already published|already exists/i);
  await assert.rejects(() => runPublish({ mainRecordStatus: 500 }), /500/);
});

test("F6: refuses when verification.json in the PR is malformed", async () => {
  await assert.rejects(() => runPublish({ verificationContent: "{invalid json" }), /failed the final check/i);
});
