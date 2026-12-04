import { strict as assert } from "node:assert";
import { test } from "node:test";
import { generateText } from "ai";
import { MODEL_IDS, model, PROVIDER } from "../agent/lib/models";
import { FakeOpenRouter } from "./support/fake-openrouter";

const AGENTS = {
  "agent/agent.ts": "sonnet",
  "agent/subagents/picker/agent.ts": "sonnet",
  "agent/subagents/reader/agent.ts": "opus",
  "agent/subagents/critic/agent.ts": "opus",
  "agent/subagents/scriptwriter/agent.ts": "sonnet",
  "agent/subagents/renderer/agent.ts": "haiku",
} as const;

type Loaded = { model: { provider: string; modelId: string }; modelOptions?: unknown; modelContextWindowTokens?: number };

async function withOpenRouter<T>(fake: FakeOpenRouter, fn: () => Promise<T>): Promise<T> {
  const realFetch = globalThis.fetch;
  const realKey = process.env.OPENROUTER_API_KEY;
  process.env.OPENROUTER_API_KEY = "sk-or-test";
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => fake.handle(String(input instanceof Request ? input.url : input), init)) as typeof fetch;
  try {
    return await fn();
  } finally {
    globalThis.fetch = realFetch;
    if (realKey === undefined) delete process.env.OPENROUTER_API_KEY;
    else process.env.OPENROUTER_API_KEY = realKey;
  }
}

test("OpenRouter is the default provider, and every agent's model goes through it with the same Claude model", async () => {
  assert.equal(PROVIDER, "openrouter");
  for (const [path, name] of Object.entries(AGENTS)) {
    const a = ((await import(`../${path}`)) as { default: Loaded }).default;
    assert.equal(a.model.provider, "openrouter", path);
    assert.equal(a.model.modelId, MODEL_IDS[name].openrouter, path);
    assert.deepEqual(a.modelOptions, { promptCache: { anthropic: {} } }, path);
    assert.equal(a.modelContextWindowTokens, 1_000_000, path);
  }
});

test("the Anthropic path still gives eve's direct Anthropic models", () => {
  for (const name of ["opus", "sonnet", "haiku"] as const) {
    const m = model(name, "anthropic") as unknown as { provider: string; modelId: string };
    assert.match(m.provider, /^anthropic/);
    assert.equal(m.modelId, MODEL_IDS[name].anthropic);
  }
});

test("a call goes to OpenRouter with the key, pinned to Anthropic with no fallback, asking for its cost", async () => {
  const fake = new FakeOpenRouter();
  fake.answer("ok");
  await withOpenRouter(fake, () => generateText({ model: model("opus"), prompt: "hi" }));
  const [r] = fake.requests;
  assert.equal(r!.model, "anthropic/claude-opus-5.5");
  assert.equal(r!.authorization, "Bearer sk-or-test");
  assert.deepEqual(r!.body.provider, { order: ["anthropic"], allow_fallbacks: false });
  assert.deepEqual(r!.body.usage, { include: true });
});

test("eve's Anthropic cache breakpoints reach OpenRouter as cache_control", async () => {
  const fake = new FakeOpenRouter();
  fake.answer("ok");
  const mark = { anthropic: { cacheControl: { type: "ephemeral" } } };
  await withOpenRouter(fake, () =>
    generateText({
      model: model("sonnet"),
      // As eve's applyConversationCacheControl marks them: the last message and the last assistant message.
      messages: [
        { role: "user", content: "The paper." },
        { role: "assistant", content: "A draft.", providerOptions: mark },
        { role: "user", content: "Fix these problems.", providerOptions: mark },
      ],
    }),
  );
  const sent = JSON.stringify(fake.requests[0]!.body.messages);
  assert.equal((sent.match(/"cache_control":\{"type":"ephemeral"\}/g) ?? []).length, 2, sent);
});

test("OpenRouter's usage becomes the token counts the night cap reads, with cache reads split out", async () => {
  const fake = new FakeOpenRouter();
  // A reader turn: 120k prompt tokens of which 100k were cache reads and 15k cache writes, 4k out.
  fake.answer("ok", { prompt_tokens: 120_000, cached_tokens: 100_000, cache_write_tokens: 15_000, completion_tokens: 4_000, cost: 0.1705 });
  const out = await withOpenRouter(fake, () => generateText({ model: model("opus"), prompt: "x" }));
  assert.equal(out.usage.inputTokens, 120_000);
  assert.equal(out.usage.inputTokenDetails.cacheReadTokens, 100_000);
  assert.equal(out.usage.inputTokenDetails.cacheWriteTokens, 15_000);
  assert.equal(out.usage.outputTokens, 4_000);
  // OpenRouter's own cost arrives in provider metadata; eve takes costUsd only from AI Gateway, so the cap counts tokens.
  assert.equal((out.providerMetadata?.openrouter as { usage?: { cost?: number } })?.usage?.cost, 0.1705);

  // eve's window for the root cap: inputTokens includes cache reads, which the cap subtracts.
  const root = ((await import("../agent/agent")) as unknown as { default: { limits: { sessionUsage: (u: unknown) => boolean } } }).default;
  const window = { inputTokens: out.usage.inputTokens!, cacheReadTokens: 100_000, cacheWriteTokens: 15_000, outputTokens: 4_000 };
  assert.equal(root.limits.sessionUsage({ window, total: window }), false);
  // Forty such turns cache-read 4M tokens and still count only 800k of new input; the 125k output cap trips first.
  const many = { inputTokens: 40 * 120_000, cacheReadTokens: 40 * 100_000, cacheWriteTokens: 40 * 15_000, outputTokens: 40 * 4_000 };
  assert.equal(root.limits.sessionUsage({ window: many, total: many }), true);
  assert.equal(root.limits.sessionUsage({ window: { ...many, outputTokens: 0 }, total: many }), false);
});

test("a missing OPENROUTER_API_KEY fails the call instead of falling back to another provider", async () => {
  const realKey = process.env.OPENROUTER_API_KEY;
  delete process.env.OPENROUTER_API_KEY;
  const realFetch = globalThis.fetch;
  let called = false;
  globalThis.fetch = (async () => ((called = true), new Response("{}"))) as typeof fetch;
  try {
    await assert.rejects(generateText({ model: model("haiku"), prompt: "x" }), /OPENROUTER_API_KEY|API key/i);
    assert.equal(called, false);
  } finally {
    globalThis.fetch = realFetch;
    if (realKey !== undefined) process.env.OPENROUTER_API_KEY = realKey;
  }
});
