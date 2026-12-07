import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { credentials } from "../../agent/lib/github";
import { setClock } from "../../agent/lib/night-io";
import { ReaderOutput } from "../../lib/reader-schema";
import publishNight from "../../agent/tools/publish_night";
import readNight from "../../agent/tools/read_night";
import renderVideo from "../../agent/subagents/renderer/tools/render_video";
import { generateText } from "ai";
import { FakeGitHub } from "./fake-github";
import { FakeOpenRouter, OPENROUTER_URL } from "./fake-openrouter";
import type { LocalSandbox } from "./local-sandbox";

/**
 * Runs the production night (read_night, then publish_night) on this machine with every outside call replaced:
 * arXiv serves the CC BY fixture 2611.27106, GitHub is FakeGitHub, and each model turn returns a fixture. The
 * renderer's turn calls the real render_video tool, as Haiku would, against the sandbox the caller passes: a
 * LocalSandbox runs the real renderer (Chrome, ffmpeg, Kokoro), a FakeRenderSandbox writes a synthetic MP4.
 * The workflow and step directives are plain strings outside eve, so the tool bodies run as ordinary functions.
 */
const FIXTURES = fileURLToPath(new URL("../fixtures/", import.meta.url));
const ID = "2611.27106";
const fixture = (name: string) => readFileSync(`${FIXTURES}${name}`, "utf8");
const gold = (name: string) => JSON.parse(fixture(`gold/${name}`));

/** The nightly schedule's identity, which the writing tools accept. */
export const APP_AUTH = { authenticator: "app", principalId: "eve:app", principalType: "runtime" };

type Turn = (message: string) => Promise<unknown>;

export interface NightSimOptions {
  date: string;
  /** Makes this a rerun Justin asked for: the night's date checks allow yesterday, and the picker is skipped. */
  arxiv_id?: string;
  /** The moment the date checks see. Defaults to noon UTC on `date`, so the run is for "today" whatever day the test runs. */
  now?: Date;
  sandbox: LocalSandbox;
  /** Starts from this repo instead of an empty one. */
  github?: FakeGitHub;
  /** Replaces the renderer turn's output, to test what read_night does with a bad answer. */
  renderer?: (real: Turn) => Turn;
  /** Replaces another agent's turn. */
  agents?: Partial<Record<"picker" | "reader" | "critic" | "scriptwriter", Turn>>;
  /** Run publish_night after read_night. Defaults to true. */
  publish?: boolean;
  /**
   * "fixtures" (the default) answers each turn directly. "openrouter" sends each turn through that agent's real model
   * instance (lib/models.ts) to a faked OpenRouter, which answers with the same fixture, and records the requests.
   */
  models?: "fixtures" | "openrouter";
}

const AGENT_FILES: Record<string, string> = {
  picker: "agent/subagents/picker/agent",
  reader: "agent/subagents/reader/agent",
  critic: "agent/subagents/critic/agent",
  scriptwriter: "agent/subagents/scriptwriter/agent",
  renderer: "agent/subagents/renderer/agent",
};

/** Runs fn with fetch going to the fixtures and `github`, and the App token stubbed; restores both after. */
export async function withFakes<T>(github: FakeGitHub, fn: () => Promise<T>, openrouter?: FakeOpenRouter): Promise<T> {
  const realFetch = globalThis.fetch;
  const realToken = credentials.installationToken;
  const realKey = process.env.OPENROUTER_API_KEY;
  if (openrouter) process.env.OPENROUTER_API_KEY = "sk-or-local-night";
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input instanceof Request ? input.url : input);
    if (openrouter && url === OPENROUTER_URL) return openrouter.handle(url, init);
    if (url.startsWith("https://api.github.com/")) {
      const r = github.handle(init?.method ?? "GET", url, init?.body ? JSON.parse(String(init.body)) : undefined);
      return new Response(r.json === undefined ? null : JSON.stringify(r.json), { status: r.status });
    }
    if (url.startsWith("https://rss.arxiv.org/rss/")) return new Response(feed());
    if (url === `https://arxiv.org/abs/${ID}` || url === `https://arxiv.org/abs/${ID}v1`) return new Response(fixture(`abs-${ID}.html`));
    if (url === `https://arxiv.org/html/${ID}v1`) return new Response(fixture(`${ID}v1.html`));
    return new Response("", { status: 404 });
  }) as typeof fetch;
  (credentials as { installationToken: unknown }).installationToken = async () => "fake-installation-token";
  try {
    return await fn();
  } finally {
    globalThis.fetch = realFetch;
    (credentials as { installationToken: unknown }).installationToken = realToken;
    if (openrouter) {
      if (realKey === undefined) delete process.env.OPENROUTER_API_KEY;
      else process.env.OPENROUTER_API_KEY = realKey;
    }
  }
}

function feed(): string {
  const abs = fixture(`abs-${ID}.html`);
  const title = /<meta name="citation_title" content="([^"]+)"/.exec(abs)?.[1] ?? "Fixture paper";
  return `<?xml version="1.0"?><rss xmlns:arxiv="http://arxiv.org/schemas/atom" version="2.0"><channel><item><title>${title}</title>` +
    `<link>https://arxiv.org/abs/${ID}</link><description>arXiv:${ID}v1 Announce Type: new\nAbstract: Fixture abstract for the local night.</description>` +
    `<category>cs.AI</category><arxiv:announce_type>new</arxiv:announce_type></item></channel></rss>`;
}

export async function runNight(opts: NightSimOptions) {
  const github = opts.github ?? new FakeGitHub({ "README.md": "paper-desk\n" });
  const turns: { agent: string; message: string }[] = [];

  const script = gold(`${ID}.script.json`) as { beats: { kind: string; narration_template: string; on_screen_template: string }[]; never_say: string[] };
  const abort = new AbortController();
  const openrouter = opts.models === "openrouter" ? new FakeOpenRouter() : undefined;
  const usage: { agent: string; model: string; inputTokens: number; cacheReadTokens: number; outputTokens: number; cost: number }[] = [];
  /** One turn through the agent's own model: OpenRouter answers with what the fixture turn would have returned. */
  const viaModel = async (agent: string, message: string, answer: unknown) => {
    if (!openrouter) return answer;
    openrouter.answer(JSON.stringify(answer));
    const def = ((await import(`../../${AGENT_FILES[agent]}`)) as { default: { model: Parameters<typeof generateText>[0]["model"] } }).default;
    const out = await generateText({ model: def.model, prompt: message });
    usage.push({
      agent,
      model: (def.model as { modelId: string }).modelId,
      inputTokens: out.usage.inputTokens ?? 0,
      cacheReadTokens: out.usage.inputTokenDetails.cacheReadTokens ?? 0,
      outputTokens: out.usage.outputTokens ?? 0,
      cost: (out.providerMetadata?.openrouter as { usage?: { cost?: number } } | undefined)?.usage?.cost ?? 0,
    });
    return JSON.parse(out.text) as unknown;
  };
  const renderTurn: Turn = async (message) => {
    const m = /Call render_video with date "([\d-]+)" and head_sha "([0-9a-f]{40})"/.exec(message);
    if (!m) throw new Error("renderer message names no date and sha");
    // The renderer's model picks the tool's arguments; here it answers with the ones the message names.
    const args = (await viaModel("renderer", message, { date: m[1], head_sha: m[2] })) as { date: string; head_sha: string };
    const rendererCtx = { session: { auth: { current: APP_AUTH } }, abortSignal: abort.signal, getSandbox: async () => opts.sandbox };
    return (renderVideo as any).execute(args, rendererCtx);
  };
  const agents: Record<string, Turn> = {
    picker: async () => ({ arxiv_ids: [ID], reasons: "The fixture paper." }),
    reader: async () => ReaderOutput.parse(gold(`${ID}.record.json`)),
    critic: async () => ({ missing: [], overstated: [] }),
    scriptwriter: async () => ({
      beats: script.beats.map((b) => ({ kind: b.kind, narration: b.narration_template, on_screen: b.on_screen_template })),
      never_say: script.never_say,
    }),
    ...opts.agents,
    renderer: opts.renderer ? opts.renderer(renderTurn) : renderTurn,
  };
  const ctx = {
    session: { auth: { current: APP_AUTH } },
    abortSignal: abort.signal,
    agent: (name: string) => ({
      send: async (message: string) => ({
        result: async () => {
          turns.push({ agent: name, message });
          const answer = await agents[name]!(message);
          const data = name === "renderer" ? answer : await viaModel(name, message, answer);
          return { status: "completed", data };
        },
      }),
    }),
  };

  const now = opts.now ?? new Date(`${opts.date}T17:00:00Z`);
  setClock(() => now);
  return withFakes(github, async () => {
    const night = (await (readNight as any).execute({ date: opts.date, ...(opts.arxiv_id ? { arxiv_id: opts.arxiv_id } : {}) }, ctx)) as {
      pr: number | null;
      head_sha: string | null;
      summary: string;
      ready_to_publish: boolean;
    };
    let published: { merged: boolean; sha: string } | null = null;
    let publishError: string | null = null;
    if ((opts.publish ?? true) && night.pr !== null && night.head_sha) {
      try {
        published = await (publishNight as any).execute({ pr: night.pr, head_sha: night.head_sha }, { session: { auth: { current: APP_AUTH } } });
      } catch (e) {
        publishError = e instanceof Error ? e.message : String(e);
      }
    }
    return { night, published, publishError, github, turns, openrouter, usage };
  }, openrouter).finally(() => setClock(null));
}
