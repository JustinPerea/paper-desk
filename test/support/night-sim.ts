import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { credentials } from "../../agent/lib/github";
import { ReaderOutput } from "../../lib/reader-schema";
import publishNight from "../../agent/tools/publish_night";
import readNight from "../../agent/tools/read_night";
import renderVideo from "../../agent/subagents/renderer/tools/render_video";
import { FakeGitHub } from "./fake-github";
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
  sandbox: LocalSandbox;
  /** Starts from this repo instead of an empty one. */
  github?: FakeGitHub;
  /** Replaces the renderer turn's output, to test what read_night does with a bad answer. */
  renderer?: (real: Turn) => Turn;
  /** Replaces another agent's turn. */
  agents?: Partial<Record<"picker" | "reader" | "critic" | "scriptwriter", Turn>>;
  /** Run publish_night after read_night. Defaults to true. */
  publish?: boolean;
}

/** Runs fn with fetch going to the fixtures and `github`, and the App token stubbed; restores both after. */
export async function withFakes<T>(github: FakeGitHub, fn: () => Promise<T>): Promise<T> {
  const realFetch = globalThis.fetch;
  const realToken = credentials.installationToken;
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input instanceof Request ? input.url : input);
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
  const renderTurn: Turn = async (message) => {
    const m = /Call render_video with date "([\d-]+)" and head_sha "([0-9a-f]{40})"/.exec(message);
    if (!m) throw new Error("renderer message names no date and sha");
    const rendererCtx = { session: { auth: { current: APP_AUTH } }, abortSignal: abort.signal, getSandbox: async () => opts.sandbox };
    return (renderVideo as any).execute({ date: m[1], head_sha: m[2] }, rendererCtx);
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
          const data = await agents[name]!(message);
          return { status: "completed", data };
        },
      }),
    }),
  };

  return withFakes(github, async () => {
    const night = (await (readNight as any).execute({ date: opts.date }, ctx)) as {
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
    return { night, published, publishError, github, turns };
  });
}
