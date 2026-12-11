/**
 * Keeps `npm test` offline. `npm test` loads this file with `--import` before any test file, in the runner and in
 * every per-file process. It is not a test and no test imports it: test/offline.test.ts checks it from the outside.
 *
 * Three layers:
 * - `fetch` to anything but loopback rejects with `OfflineError` before a connection or a DNS lookup, and names the
 *   model hosts (OpenRouter, Anthropic, AI Gateway, OpenAI) when the request was for one. Tests that swap in a fake
 *   `fetch` still work; a fake that falls through to the saved `fetch` hits this.
 * - Every TCP connection in the process goes through `net.Socket.prototype.connect`: Node's own fetch, the `undici`
 *   package (OpenRouter's download fetch), `http`, `https`, `tls` and `http2`. A host that isn't loopback throws there.
 *   Unix sockets are allowed.
 * - The model keys and the Vercel and GitHub tokens are removed from `process.env`, so a child process a test starts
 *   (bash, python, node) inherits none of them. Node children also load this file through NODE_OPTIONS. Python
 *   children go through test/support/python.ts, which has its own guard.
 *
 * Only erasable TypeScript here, so a plain `node` child can load it through NODE_OPTIONS without tsx.
 */
import * as net from "node:net";
import { fileURLToPath } from "node:url";

export const MARK = Symbol.for("paper-desk.offline");

/** The hosts a model call goes to; a request for one of them, or a subdomain, is named in the error. */
export const MODEL_HOSTS = ["openrouter.ai", "anthropic.com", "ai-gateway.vercel.sh", "openai.com", "chatgpt.com"] as const;

/** Removed from the environment of the test processes and everything they start. */
export const SECRET_ENV = [
  "OPENROUTER_API_KEY",
  "ANTHROPIC_API_KEY",
  "OPENAI_API_KEY",
  "AI_GATEWAY_API_KEY",
  "VERCEL_OIDC_TOKEN",
  "VERCEL_OIDC_TOKEN_FILE",
  "VERCEL_TOKEN",
  "GH_TOKEN",
  "GITHUB_TOKEN",
] as const;

export class OfflineError extends Error {
  readonly code = "ERR_PAPER_DESK_OFFLINE";
  readonly host: string;
  readonly via: "fetch" | "socket";
  constructor(host: string, via: "fetch" | "socket") {
    const model = modelHost(host);
    super(`npm test is offline: ${via} to ${host || "(no host)"} refused${model ? ` (a model host: ${model})` : ""}`);
    this.name = "OfflineError";
    this.host = host;
    this.via = via;
  }
}

function bare(host: string): string {
  return host.trim().toLowerCase().replace(/^\[|\]$/g, "").replace(/\.$/, "");
}

export function modelHost(host: string): string | null {
  const h = bare(host);
  return MODEL_HOSTS.find((m) => h === m || h.endsWith(`.${m}`)) ?? null;
}

export function isLoopback(host: string): boolean {
  let h = bare(host);
  if (h === "localhost" || h.endsWith(".localhost")) return true;
  if (h.startsWith("::ffff:")) h = h.slice(7);
  if (net.isIPv4(h)) return h.split(".")[0] === "127";
  // The URL parser writes an IPv6 address in its shortest form, so every spelling of ::1 becomes "[::1]".
  if (net.isIPv6(h)) return new URL(`http://[${h}]/`).hostname === "[::1]";
  return false;
}

/** The host a `Socket#connect` call names, or null for a Unix socket. Node's own callers pass normalized args. */
function connectHost(args: unknown[]): string | null {
  const first = Array.isArray(args[0]) ? (args[0] as unknown[])[0] : args[0];
  if (first !== null && typeof first === "object") {
    const o = first as { path?: unknown; host?: unknown };
    if (o.path !== undefined && o.path !== null) return null;
    return typeof o.host === "string" ? o.host : "localhost";
  }
  if (typeof first === "string" && !/^\d+$/.test(first)) return null; // connect(path)
  const second = Array.isArray(args[0]) ? undefined : args[1];
  return typeof second === "string" ? second : "localhost";
}

function requestHost(input: unknown): { host: string; network: boolean } {
  const href = input instanceof Request ? input.url : input instanceof URL ? input.href : String(input);
  const url = new URL(href);
  return { host: url.hostname, network: url.protocol !== "data:" && url.protocol !== "blob:" };
}

/**
 * What the guard leaves on `globalThis[Symbol.for("paper-desk.offline")]`. test/offline.test.ts reads it there and
 * never imports this file, so a run without the `--import` fails its first check. `realFetch` is the unguarded fetch,
 * kept only so that test can show the socket layer stops Node's own fetch too.
 */
export type Installed = {
  setup: string;
  fetch: typeof fetch;
  realFetch: typeof fetch;
  removed: string[];
  modelHosts: readonly string[];
  secretEnv: readonly string[];
};

/** package.json's engines field asks for Node 24; under an older Node, npm test stops here with one line. */
function requireNode24(): void {
  const major = Number(process.versions.node.split(".")[0]);
  if (major < 24) {
    process.stderr.write(`npm test needs Node 24 or later (package.json "engines"); this is Node ${process.versions.node}.\n`);
    process.exit(1);
  }
}

function install(): Installed {
  requireNode24();
  const g = globalThis as unknown as Record<symbol, Installed | undefined>;
  const existing = g[MARK];
  if (existing) return existing;

  const removed: string[] = [];
  for (const name of SECRET_ENV) {
    if (name in process.env) {
      delete process.env[name];
      removed.push(name);
    }
  }

  const self = new URL(import.meta.url).href;
  const flag = `--import=${self}`;
  if (!(process.env.NODE_OPTIONS ?? "").includes(flag)) {
    process.env.NODE_OPTIONS = `${process.env.NODE_OPTIONS ? `${process.env.NODE_OPTIONS} ` : ""}${flag}`;
  }

  const socketProto = net.Socket.prototype as unknown as { connect: (...args: unknown[]) => unknown };
  const realConnect = socketProto.connect;
  socketProto.connect = function guardedConnect(this: unknown, ...args: unknown[]) {
    const host = connectHost(args);
    if (host !== null && !isLoopback(host)) throw new OfflineError(host, "socket");
    return realConnect.apply(this, args);
  };

  const realFetch = globalThis.fetch;
  const guardedFetch = function fetch(input: string | URL | Request, init?: RequestInit): Promise<Response> {
    let target: { host: string; network: boolean };
    try {
      target = requestHost(input);
    } catch (e) {
      return Promise.reject(e);
    }
    if (target.network && !isLoopback(target.host)) return Promise.reject(new OfflineError(target.host, "fetch"));
    return realFetch(input, init);
  } as typeof fetch;
  globalThis.fetch = guardedFetch;

  const state: Installed = { setup: fileURLToPath(import.meta.url), fetch: guardedFetch, realFetch, removed, modelHosts: MODEL_HOSTS, secretEnv: SECRET_ENV };
  Object.defineProperty(globalThis, MARK, { value: state, enumerable: false, configurable: false, writable: false });
  return state;
}

install();
