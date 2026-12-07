import { connectGitHubCredentials } from "@vercel/connect/eve";
import { APP_LOGIN, JUSTIN_GITHUB_ID, OWNER, REPO } from "./comment-gate";
import { fetchBoundedText, FETCH_TIMEOUT_MS, MAX_GIT_BLOB_JSON_BYTES, MAX_JSON_BYTES } from "./fetch";

// Shared identity constants live in comment-gate.ts so the gate imports without Vercel Connect; re-exported here.
export { APP_LOGIN, JUSTIN_GITHUB_ID, OWNER, REPO };
export const JUSTIN_PRINCIPAL_ID = `github:${JUSTIN_GITHUB_ID}`;

/** The GitHub App created through Vercel Connect. Its installation token is minted per call. */
export const credentials = connectGitHubCredentials("github/paper-desk");

export class GitHubError extends Error {
  constructor(
    public readonly status: number,
    method: string,
    path: string,
    body: string,
  ) {
    super(`GitHub ${method} ${path} -> ${status}: ${body.slice(0, 500)}`);
  }
}

const GIT_BLOB_GET = /^\/repos\/[^/]+\/[^/]+\/git\/blobs\/[0-9a-f]{40}$/;
const GIT_BLOB_POST = /^\/repos\/[^/]+\/[^/]+\/git\/blobs$/;
const BLOB_TIMEOUT_MS = 60_000;

async function token(): Promise<string> {
  const t = credentials.installationToken;
  if (t === undefined) throw new Error("GitHub App credentials have no installation token");
  return typeof t === "function" ? await t() : t;
}

/** One GitHub REST call as the App. Throws on a non-2xx status with the path and body. */
export async function gh<T = any>(method: string, path: string, body?: unknown): Promise<T> {
  const isBlobGet = method === "GET" && GIT_BLOB_GET.test(path);
  const isBlobPost = method === "POST" && GIT_BLOB_POST.test(path);
  const res = await fetchBoundedText(`https://api.github.com${path}`, {
    method,
    headers: {
      authorization: `Bearer ${await token()}`,
      accept: "application/vnd.github+json",
      "x-github-api-version": "2022-11-28",
      ...(body === undefined ? {} : { "content-type": "application/json" }),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
    maxBytes: isBlobGet ? MAX_GIT_BLOB_JSON_BYTES : MAX_JSON_BYTES,
    timeoutMs: isBlobGet || isBlobPost ? BLOB_TIMEOUT_MS : FETCH_TIMEOUT_MS,
    redirect: "error",
  });
  if (!res.ok) throw new GitHubError(res.status, method, path, res.text);
  return (res.text ? JSON.parse(res.text) : undefined) as T;
}

export const repoPath = (rest: string) => `/repos/${OWNER}/${REPO}${rest}`;

/** Night branches are the only head a night PR may use. */
export const NIGHT_BRANCH = /^night\/(\d{4}-\d{2}-\d{2})$/;
