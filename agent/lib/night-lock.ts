import { gh, GitHubError, repoPath } from "./github";

/**
 * Helpers of the night lock's steps in night-steps.ts. They live here because eve's workflow bundle keeps every
 * import that code outside a "use step" body still names, and github.ts reaches eve's Node-only GitHub channel
 * (test/workflow-imports.test.ts). night-steps.ts names these only inside step bodies, so the bundle drops the import.
 */

/** A lock whose last heartbeat is older than this is a run that died without releasing it. */
export const LOCK_STALE_MS = 90 * 60 * 1000;

export const lockMessage = (date: string, token: string) => `Lock for the night ${date}\n\nrun: ${token}`;
/** The run token a lock commit's message carries, or null. */
export const lockToken = (message: string | undefined): string | null => /^run: (\S+)$/m.exec(message ?? "")?.[1] ?? null;

export interface LockCommit {
  tree: { sha: string };
  message?: string;
  committer?: { date?: string };
}

/** The ref's commit sha, or null when the ref doesn't exist. */
export async function lockRef(date: string): Promise<string | null> {
  try {
    return (await gh<{ object: { sha: string } }>("GET", repoPath(`/git/ref/heads/night-lock/${date}`))).object.sha;
  } catch (e) {
    if (e instanceof GitHubError && e.status === 404) return null;
    throw e;
  }
}

export async function lockCommit(sha: string): Promise<LockCommit | null> {
  try {
    return await gh<LockCommit>("GET", repoPath(`/git/commits/${sha}`));
  } catch (e) {
    if (e instanceof GitHubError && e.status === 404) return null;
    throw e;
  }
}
