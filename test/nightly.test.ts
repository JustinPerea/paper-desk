import { strict as assert } from "node:assert";
import { test } from "node:test";
import { NIGHTLY_RUNS, nightAllowed } from "../agent/lib/nightly";
import night from "../agent/schedules/night";

test("nightly runs are off until Justin turns them on", () => {
  assert.equal(NIGHTLY_RUNS, false);
  assert.equal(nightAllowed({}), false);
  assert.equal(nightAllowed({ VERCEL_ENV: "production" }), false);
  assert.equal(nightAllowed({}, true), true);
});

test("a hand-fired night runs outside production only", () => {
  assert.equal(nightAllowed({ PAPER_DESK_MANUAL_NIGHT: "1", VERCEL_ENV: "development" }), true);
  assert.equal(nightAllowed({ PAPER_DESK_MANUAL_NIGHT: "1" }), true);
  assert.equal(nightAllowed({ PAPER_DESK_MANUAL_NIGHT: "1", VERCEL_ENV: "production" }), false);
  assert.equal(nightAllowed({ PAPER_DESK_MANUAL_NIGHT: "true", VERCEL_ENV: "preview" }), false);
});

test("the cron firing in production opens no issue and starts no session", async () => {
  const realFetch = globalThis.fetch;
  const realEnv = { ...process.env };
  const calls: string[] = [];
  globalThis.fetch = (async (input: string | URL) => (calls.push(String(input)), new Response("{}", { status: 500 }))) as typeof fetch;
  process.env.VERCEL_ENV = "production";
  process.env.PAPER_DESK_MANUAL_NIGHT = "1";
  let sent = 0;
  try {
    const schedule = night as unknown as { cron: string; run: (args: unknown) => Promise<void> };
    assert.equal(schedule.cron, "30 7 * * *");
    await schedule.run({ to: () => ({ send: async () => void sent++ }), waitUntil: () => void sent++, appAuth: {} });
  } finally {
    globalThis.fetch = realFetch;
    process.env = realEnv;
  }
  assert.deepEqual(calls, []);
  assert.equal(sent, 0);
});
