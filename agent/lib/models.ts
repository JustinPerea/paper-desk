import { createOpenRouter } from "@openrouter/ai-sdk-provider";
import { anthropic } from "eve/models/anthropic";

/**
 * Where every model turn goes: the root, picker, reader, critic, scriptwriter and renderer all take their model from
 * here. "openrouter" calls OpenRouter with OPENROUTER_API_KEY; "anthropic" calls Anthropic directly with
 * ANTHROPIC_API_KEY. Both are AI SDK model instances, which eve takes as they are, and neither is a Gateway string:
 * a model string would route through AI Gateway (eve 1.5.0 changelog).
 */
export const PROVIDER: "anthropic" | "openrouter" = "openrouter";

/** The same Claude models under each provider's id. */
export const MODEL_IDS = {
  opus: { anthropic: "claude-opus-5-5", openrouter: "anthropic/claude-opus-5.5" },
  sonnet: { anthropic: "claude-sonnet-5-5", openrouter: "anthropic/claude-sonnet-5.5" },
  haiku: { anthropic: "claude-haiku-5-5", openrouter: "anthropic/claude-haiku-5.5" },
} as const;
export type ModelName = keyof typeof MODEL_IDS;

/**
 * List prices in dollars per million tokens: Anthropic's, and OpenRouter's for the same ids (read from
 * openrouter.ai/api/v1/models on 2026-12-04, equal to Anthropic's). test/wiring.test.ts holds the night's token
 * caps to the $8 limit under the dearer of the two.
 */
export const PRICES: Record<"anthropic" | "openrouter", Record<ModelName, { input: number; cacheWrite: number; cacheRead: number; output: number }>> = {
  anthropic: {
    opus: { input: 4, cacheWrite: 5, cacheRead: 0.2, output: 20 },
    sonnet: { input: 2, cacheWrite: 2.5, cacheRead: 0.1, output: 10 },
    haiku: { input: 0.1, cacheWrite: 0.125, cacheRead: 0.01, output: 0.5 },
  },
  openrouter: {
    opus: { input: 4, cacheWrite: 5, cacheRead: 0.2, output: 20 },
    sonnet: { input: 2, cacheWrite: 2.5, cacheRead: 0.1, output: 10 },
    haiku: { input: 0.1, cacheWrite: 0.125, cacheRead: 0.01, output: 0.5 },
  },
};

/**
 * OpenRouter sends these models to Anthropic itself, with no fallback to another host, so requests go where they
 * went with the direct key, at Anthropic's prices. `usage.include` asks OpenRouter for its own cost of each call;
 * eve doesn't read it (its cost figure comes only from AI Gateway), so the caps count tokens.
 */
const openrouter = createOpenRouter({ appName: "paper-desk" });

export function model(name: ModelName, provider: typeof PROVIDER = PROVIDER) {
  if (provider === "anthropic") return anthropic(MODEL_IDS[name].anthropic);
  return openrouter.chat(MODEL_IDS[name].openrouter, { usage: { include: true }, provider: { order: ["anthropic"], allow_fallbacks: false } });
}

/**
 * Spread into every agent beside `model`. eve places Anthropic cache breakpoints on its own only for models it
 * recognizes as Anthropic's, so each agent asks for them (5-minute, eve's default); OpenRouter passes them on, so
 * cache reads stay cheap and out of the caps' new-input count. The context window is given because eve can't look
 * up an OpenRouter model's; all three models have 1M tokens under either provider.
 */
export const modelSettings = {
  modelContextWindowTokens: 1_000_000,
  modelOptions: { promptCache: { anthropic: {} } },
};
