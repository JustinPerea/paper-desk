import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { fetchBoundedText } from "../agent/lib/fetch";
import { credentials, gh } from "../agent/lib/github";
import { alreadyRead, fetchText, loadPaper } from "../agent/lib/night-io";
import { fetchCandidates } from "../agent/lib/night-steps";
import { checkNight } from "../agent/lib/publish-check";
import { blobBytes } from "../agent/lib/video-io";
import getNight from "../agent/tools/get_night";

function streamOf(chunkByteLength: number, count: number): ReadableStream<Uint8Array> {
  let sent = 0;
  return new ReadableStream({
    pull(controller) {
      if (sent >= count) {
        controller.close();
        return;
      }
      sent++;
      controller.enqueue(new Uint8Array(chunkByteLength).fill(0x61));
    },
  });
}

async function withMockFetch<T>(
  handler: (url: string, init?: RequestInit) => Response | Promise<Response>,
  fn: () => Promise<T>,
): Promise<T> {
  const origFetch = globalThis.fetch;
  const origToken = credentials.installationToken;
  (credentials as { installationToken?: unknown }).installationToken = "test-token";
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    return handler(url, init);
  }) as typeof fetch;
  try {
    return await fn();
  } finally {
    globalThis.fetch = origFetch;
    (credentials as { installationToken?: unknown }).installationToken = origToken;
  }
}

test('F11: gh passes AbortSignal timeout, redirect: "error", and rejects bodies over 2 MB', async () => {
  let seenInit: RequestInit | undefined;
  await withMockFetch(
    (_url, init) => {
      seenInit = init;
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    },
    async () => {
      const out = await gh<{ ok: boolean }>("GET", "/repos/JustinPerea/paper-desk/pulls/1");
      assert.equal(out.ok, true);
    },
  );
  assert.equal(seenInit?.redirect, "error");
  assert.ok(seenInit?.signal instanceof AbortSignal, "expected an AbortSignal timeout on gh()");

  await withMockFetch(
    () => new Response(streamOf(512 * 1024, 5), { status: 200 }), // 2.5 MB > 2 MB cap
    async () => {
      await assert.rejects(() => gh("GET", "/repos/JustinPerea/paper-desk/pulls/1"), /size|large|cap|limit|bytes/i);
    },
  );
});

test("F11: gh allows >2 MB base64 video git blobs for piece 7 while still capping oversized blobs", async () => {
  const videoBytes = new Uint8Array(2_400_000).fill(0x42); // ~3.2 MB base64 JSON > 2 MB default cap
  const sha = "a".repeat(40);
  let seenInit: RequestInit | undefined;
  await withMockFetch(
    (_url, init) => {
      seenInit = init;
      return new Response(JSON.stringify({ encoding: "base64", content: Buffer.from(videoBytes).toString("base64") }), { status: 200 });
    },
    async () => {
      const got = await blobBytes(sha);
      assert.equal(got.byteLength, videoBytes.byteLength);
    },
  );
  assert.equal(seenInit?.redirect, "error");
  assert.ok(seenInit?.signal instanceof AbortSignal, "expected AbortSignal on git blob fetch");

  await withMockFetch(
    () => new Response(streamOf(1024 * 1024, 37), { status: 200 }), // 37 MB > 36 MB blob cap
    async () => {
      await assert.rejects(() => blobBytes(sha), /size|large|cap|limit|bytes/i);
    },
  );
});

test("F11: get_night passes AbortSignal timeout and rejects bodies over 2 MB", async () => {
  const signals: (AbortSignal | null | undefined)[] = [];
  await withMockFetch(
    (_url, init) => {
      signals.push(init?.signal);
      return new Response(null, { status: 404 });
    },
    async () => {
      const out = (await getNight.execute({ date: "2026-11-26" }, {} as never)) as { found: boolean };
      assert.equal(out.found, false);
    },
  );
  assert.equal(signals.length, 2);
  for (const s of signals) assert.ok(s instanceof AbortSignal, "expected AbortSignal on get_night fetch");

  await withMockFetch(
    () => new Response(streamOf(512 * 1024, 5), { status: 200 }), // 2.5 MB > 2 MB cap
    async () => {
      await assert.rejects(async () => {
        await getNight.execute({ date: "2026-11-26" }, {} as never);
      }, /size|large|cap|limit|bytes/i);
    },
  );
});

test("F11: fetchText passes AbortSignal timeout and rejects arXiv HTML bodies over 10 MB", async () => {
  let seenSignal: AbortSignal | null | undefined;
  await withMockFetch(
    (_url, init) => {
      seenSignal = init?.signal;
      return new Response("ok", { status: 200 });
    },
    async () => {
      const r = await fetchText("https://arxiv.org/html/2611.27106v1");
      assert.equal(r.status, 200);
      assert.equal(r.text, "ok");
    },
  );
  assert.ok(seenSignal instanceof AbortSignal, "expected AbortSignal on fetchText");

  await withMockFetch(
    () => new Response(streamOf(1024 * 1024, 11), { status: 200 }), // 11 MB > 10 MB cap
    async () => {
      await assert.rejects(() => fetchText("https://arxiv.org/html/2611.27106v1"), /size|large|cap|limit|bytes/i);
    },
  );
});

test("F11: fetchCandidates caps arXiv RSS responses at 5 MB", async () => {
  await withMockFetch(
    (url) => {
      if (url.startsWith("https://rss.arxiv.org/")) {
        return new Response(streamOf(1024 * 1024, 6), { status: 200 }); // 6 MB > 5 MB RSS cap
      }
      return new Response("[]", { status: 200 });
    },
    async () => {
      await assert.rejects(() => fetchCandidates(), /size|large|cap|limit|bytes/i);
    },
  );
});

test("F11: loadPaper ignores planted <id>v1 in title or abstract and reads version from structured download link or submission history", async () => {
  const sampleHtml = readFileSync(new URL("./fixtures/2611.27106v1.html", import.meta.url), "utf8");
  const absWithDownloadLink = `
    <html>
      <body>
        <h1 class="title">Supersedes 2611.27106v1 with a revised evaluation</h1>
        <blockquote class="abstract">Earlier draft 2611.27106v1 had a typo.</blockquote>
        <div class="full-text">
          <ul>
            <li><a href="/pdf/2611.27106" class="abs-button download-pdf">View PDF</a></li>
            <li><a href="https://arxiv.org/html/2611.27106v2" class="abs-button" id="latexml-download-link">HTML (experimental)</a></li>
          </ul>
          <div class="abs-license"><a href="http://creativecommons.org/licenses/by/4.0/" class="has_license">CC BY 4.0</a></div>
        </div>
      </body>
    </html>
  `;
  const requested: string[] = [];
  await withMockFetch(
    (url) => {
      requested.push(url);
      if (url === "https://arxiv.org/abs/2611.27106") return new Response(absWithDownloadLink, { status: 200 });
      if (url === "https://arxiv.org/abs/2611.27106v2") return new Response(absWithDownloadLink, { status: 200 });
      if (url === "https://arxiv.org/html/2611.27106v2") return new Response(sampleHtml, { status: 200 });
      return new Response("not found", { status: 404 });
    },
    async () => {
      const loaded = await loadPaper("2611.27106");
      assert.ok(loaded, "expected v2 paper to load");
      assert.equal(loaded.version, "v2");
      assert.ok(requested.includes("https://arxiv.org/html/2611.27106v2"));
      assert.ok(!requested.includes("https://arxiv.org/html/2611.27106v1"));
    },
  );

  const absWithHistory = `
    <html>
      <body>
        <blockquote class="abstract">Compare with 2611.27106v1.</blockquote>
        <div class="submission-history">
          <h2>Submission history</h2>
          <strong><a href="/abs/2611.27106v1">[v1]</a></strong> Mon, 24 Nov 2026<br/>
          <strong>[v3]</strong> Wed, 26 Nov 2026<br/>
        </div>
      </body>
    </html>
  `;
  const requestedHistory: string[] = [];
  await withMockFetch(
    (url) => {
      requestedHistory.push(url);
      if (url === "https://arxiv.org/abs/2611.27106") return new Response(absWithHistory, { status: 200 });
      if (url === "https://arxiv.org/abs/2611.27106v3") return new Response(absWithHistory, { status: 200 });
      if (url === "https://arxiv.org/html/2611.27106v3") return new Response(sampleHtml, { status: 200 });
      return new Response("not found", { status: 404 });
    },
    async () => {
      const loaded = await loadPaper("2611.27106");
      assert.ok(loaded, "expected v3 paper to load from submission history");
      assert.equal(loaded.version, "v3");
      assert.ok(requestedHistory.includes("https://arxiv.org/html/2611.27106v3"));
    },
  );

  const absFixture = readFileSync(new URL("./fixtures/abs-2611.27106.html", import.meta.url), "utf8");
  await withMockFetch(
    (url) => {
      if (url.startsWith("https://arxiv.org/abs/2611.27106")) return new Response(absFixture, { status: 200 });
      if (url === "https://arxiv.org/html/2611.27106v1") return new Response(sampleHtml, { status: 200 });
      return new Response("not found", { status: 404 });
    },
    async () => {
      const loaded = await loadPaper("2611.27106");
      assert.equal(loaded?.version, "v1");
    },
  );
});

test("F11: alreadyRead skips a malformed record.json instead of throwing", async () => {
  await withMockFetch(
    (url) => {
      if (url.endsWith("/contents/nights")) {
        return new Response(
          JSON.stringify([
            { name: "2026-11-25", type: "dir" },
            { name: "2026-11-26", type: "dir" },
          ]),
          { status: 200 },
        );
      }
      if (url.endsWith("/nights/2026-11-25/record.json")) {
        return new Response("{broken json", { status: 200 });
      }
      if (url.endsWith("/nights/2026-11-26/record.json")) {
        return new Response(JSON.stringify({ paper: { arxiv_id: "2611.33402" } }), { status: 200 });
      }
      return new Response("not found", { status: 404 });
    },
    async () => {
      const ids = await alreadyRead();
      assert.deepEqual([...ids], ["2611.33402"]);
    },
  );
});

test("F11: publish-check passes AbortSignal timeout and enforces 10 MB cap on arXiv pages", async () => {
  const goldRecord = readFileSync(new URL("./fixtures/gold/2611.27106.record.json", import.meta.url), "utf8");
  const signals: (AbortSignal | null | undefined)[] = [];
  await withMockFetch(
    (url, init) => {
      if (url.includes("/contents/nights/2026-11-26/record.json")) {
        return new Response(JSON.stringify({ encoding: "base64", content: Buffer.from(goldRecord).toString("base64") }), { status: 200 });
      }
      if (url.startsWith("https://arxiv.org/")) {
        signals.push(init?.signal);
        return new Response(streamOf(1024 * 1024, 11), { status: 200 }); // 11 MB > 10 MB cap
      }
      return new Response("not found", { status: 404 });
    },
    async () => {
      await assert.rejects(() => checkNight("2026-11-26", "a".repeat(40)), /size|large|cap|limit|bytes/i);
    },
  );
  assert.ok(signals.length >= 1 && signals[0] instanceof AbortSignal, "expected AbortSignal on publish-check arXiv fetch");
});

test("F11: fetchBoundedText aborts on timeout and rejects oversized Content-Length before reading body", async () => {
  await withMockFetch(
    (_url, init) =>
      new Promise((_resolve, reject) => {
        if (init?.signal?.aborted) {
          reject(init.signal.reason ?? new Error("aborted"));
          return;
        }
        // AbortSignal.timeout uses an unref'd timer in Node, so keep the event loop alive like a real socket would.
        const guard = setTimeout(() => reject(new Error("did not abort")), 5_000);
        init?.signal?.addEventListener(
          "abort",
          () => {
            clearTimeout(guard);
            reject(init.signal?.reason ?? new Error("aborted"));
          },
          { once: true },
        );
      }),
    async () => {
      await assert.rejects(
        () => fetchBoundedText("https://example.invalid/slow", { maxBytes: 1024, timeoutMs: 25 }),
        /timeout|abort/i,
      );
    },
  );

  let readCalled = false;
  let cancelled = false;
  await withMockFetch(
    () =>
      new Response(
        new ReadableStream(
          {
            pull() {
              readCalled = true;
            },
            cancel() {
              cancelled = true;
            },
          },
          { highWaterMark: 0 },
        ),
        { status: 200, headers: { "content-length": "999999" } },
      ),
    async () => {
      await assert.rejects(
        () => fetchBoundedText("https://example.invalid/huge", { maxBytes: 1024 }),
        /1024 byte limit/,
      );
    },
  );
  assert.equal(readCalled, false);
  assert.equal(cancelled, true);
});
