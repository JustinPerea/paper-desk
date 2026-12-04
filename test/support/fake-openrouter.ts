/**
 * OpenRouter's chat completions endpoint, faked: each call answers with the content queued for it and usage in
 * OpenRouter's shape (prompt_tokens counts cached tokens too; prompt_tokens_details splits out cache reads and
 * writes; cost is OpenRouter's own figure in dollars). Records every request so tests can check where it went.
 */
export const OPENROUTER_URL = "https://openrouter.ai/api/v1/chat/completions";

export interface OpenRouterUsage {
  prompt_tokens: number;
  completion_tokens: number;
  cached_tokens?: number;
  cache_write_tokens?: number;
  cost?: number;
}

export class FakeOpenRouter {
  requests: { model: string; authorization: string | null; body: any }[] = [];
  private queue: { content: string; usage?: OpenRouterUsage }[] = [];

  /** The next call's answer. Without usage, tokens are estimated at four characters each. */
  answer(content: string, usage?: OpenRouterUsage): void {
    this.queue.push({ content, usage });
  }

  handle(url: string, init?: RequestInit): Response {
    if (url !== OPENROUTER_URL) return new Response("", { status: 404 });
    const body = JSON.parse(String(init?.body));
    const headers = new Headers(init?.headers);
    this.requests.push({ model: body.model, authorization: headers.get("authorization"), body });
    const next = this.queue.shift();
    if (!next) return new Response(JSON.stringify({ error: { message: "no answer queued", code: 500 } }), { status: 500 });
    const prompt = JSON.stringify(body.messages).length;
    const u = next.usage ?? { prompt_tokens: Math.ceil(prompt / 4), completion_tokens: Math.ceil(next.content.length / 4) };
    return new Response(
      JSON.stringify({
        id: `gen-${this.requests.length}`,
        object: "chat.completion",
        created: 1764800000,
        model: body.model,
        provider: "Anthropic",
        choices: [{ index: 0, finish_reason: "stop", message: { role: "assistant", content: next.content } }],
        usage: {
          prompt_tokens: u.prompt_tokens,
          completion_tokens: u.completion_tokens,
          total_tokens: u.prompt_tokens + u.completion_tokens,
          prompt_tokens_details: { cached_tokens: u.cached_tokens ?? 0, cache_write_tokens: u.cache_write_tokens ?? 0 },
          ...(u.cost === undefined ? {} : { cost: u.cost }),
        },
      }),
      { status: 200, headers: { "content-type": "application/json" } },
    );
  }
}
