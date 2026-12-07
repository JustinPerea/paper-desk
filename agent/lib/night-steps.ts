import { type Candidate, parseArxivRss, selectNew } from "../../lib/arxiv-feed";
import { FatalError } from "eve/workflow";
import { requireNightRunner } from "./caller";
import { MAX_RSS_BYTES } from "./fetch";
import { gh, GitHubError, OWNER, REPO, repoPath } from "./github";
import * as core from "./night-core";
import type { CriticCounts, CriticRun, Finalized, PaperLoad, PaperRef, PaperText, ScriptCheck } from "./night-core";
import { type CriticNotes, criticNotes } from "./prompts";
import { alreadyRead, CATEGORIES, fetchText, loadPaper, MAX_CANDIDATES, nightState, parsedFor, todayInNewYork, yesterdayInNewYork } from "./night-io";

export type { PaperLoad, PaperRef, PaperText } from "./night-core";

/**
 * The "use step" functions of read_night. They live apart from the tool so the workflow body imports nothing that
 * pulls in Node built-ins (cheerio, Connect, eve's auth): the body reaches this module only through step calls.
 * The checks themselves are in night-core.ts, shared with the eval harness; these steps add the network reads.
 */

export async function checkRunner(auth: unknown): Promise<void> {
  "use step";
  requireNightRunner(auth as Parameters<typeof requireNightRunner>[0], "read_night");
}

/**
 * The scheduled run accepts only today's date in America/New_York (the nightly schedule runs at 07:30 ET, never near
 * midnight). A rerun Justin asks for by arXiv id also accepts yesterday's, so he can redo a night the next morning.
 */
export async function checkDate(date: string, rerun: boolean): Promise<void> {
  "use step";
  const today = todayInNewYork();
  if (date === today || (rerun && date === yesterdayInNewYork())) return;
  throw new Error(
    rerun
      ? `read_night accepts only today's or yesterday's date in America/New_York (${today})`
      : `read_night accepts only today's date in America/New_York (${today})`,
  );
}

/** Keeps only ids from tonight's list, in the picker's order, and cleans its reasons. */
export async function checkPick(pick: { arxiv_ids: string[]; reasons: string }, candidates: Candidate[]): Promise<{ ranked: string[]; reasons: string }> {
  "use step";
  return core.checkPick(pick, candidates);
}

export async function fetchCandidates(): Promise<Candidate[]> {
  "use step";
  const feed = await fetchText(`https://rss.arxiv.org/rss/${CATEGORIES.join("+")}`, MAX_RSS_BYTES);
  if (feed.status !== 200) throw new Error(`arXiv RSS -> ${feed.status}`);
  return selectNew(parseArxivRss(feed.text), await alreadyRead(), MAX_CANDIDATES);
}

/** The paper's text for the reader, or why this paper can't be read (no HTML page, or a page parsed too poorly). */
export async function fetchPaperText(arxivId: string): Promise<PaperLoad> {
  "use step";
  const loaded = await loadPaper(arxivId);
  if (!loaded) return { ok: false, reason: "no_html" };
  return core.paperLoad(loaded.parsed, {
    arxiv_id: arxivId,
    version: loaded.version,
    url: `https://arxiv.org/abs/${arxivId}${loaded.version}`,
    license: loaded.license,
    read_at: new Date().toISOString(),
  });
}

export async function checkOutput(ref: PaperRef, output: unknown): Promise<{ repair: string | null }> {
  "use step";
  return { repair: core.repairFor(ref, output, await parsedFor(ref)) };
}

export async function finalizeRecord(ref: PaperRef, output: unknown, pickReasons: string): Promise<core.Finalized> {
  "use step";
  return core.finalize(ref, output, pickReasons, await parsedFor(ref));
}

/** The reader's revise message from the critic's output. Block ids are checked against a fresh parse of the page. */
export async function reviewNotes(ref: PaperRef, critic: unknown): Promise<CriticNotes> {
  "use step";
  return criticNotes(critic, core.blockIds(await parsedFor(ref)));
}

/** The choose rule and the floor (night-core.ts), with the critic pass's counts written into verification.json. */
export async function chooseRecord(
  ref: PaperRef,
  before: Finalized,
  after: Finalized | null,
  critic: CriticRun,
): Promise<{ final: Finalized; critic: CriticCounts; stop: string | null }> {
  "use step";
  return core.chooseWithCritic(ref.arxiv_id, before, after, critic);
}

/** Idempotent: a retried step reuses the branch, overwrites the files and finds the open PR. */
export async function openNightPr(
  date: string,
  ref: PaperRef,
  recordJson: string,
  verificationJson: string,
  script: { scriptJson: string | null; codes: string[]; problems: string },
  counts: core.RecordCounts,
): Promise<{ number: number; url: string; head_sha: string }> {
  "use step";
  const { scriptJson } = script;
  // The script check's outcome goes into verification.json, so a failed night can be diagnosed from the PR.
  verificationJson = core.verificationJson({
    ...JSON.parse(verificationJson),
    script: { passed: scriptJson !== null, codes: script.codes, problems: script.problems.slice(0, 4000) },
  });
  const branch = `night/${date}`;
  try {
    await gh("GET", repoPath(`/git/ref/heads/${branch}`));
  } catch (e) {
    if (!(e instanceof GitHubError && e.status === 404)) throw e;
    const main = await gh<{ object: { sha: string } }>("GET", repoPath("/git/ref/heads/main"));
    await gh("POST", repoPath("/git/refs"), { ref: `refs/heads/${branch}`, sha: main.object.sha });
  }
  const dir = `nights/${date}`;
  const onBranch = async (): Promise<{ name: string; path: string; sha: string }[]> => {
    try {
      return await gh("GET", repoPath(`/contents/${dir}?ref=${encodeURIComponent(branch)}`));
    } catch (e) {
      if (!(e instanceof GitHubError && e.status === 404)) throw e;
      return [];
    }
  };
  let headSha = "";
  const existing = await onBranch();
  const put = async (name: string, content: string, message: string) => {
    const sha = existing.find((f) => f.name === name)?.sha;
    const res = await gh<{ commit: { sha: string } }>("PUT", repoPath(`/contents/${dir}/${name}`), {
      message,
      content: Buffer.from(content).toString("base64"),
      branch,
      ...(sha ? { sha } : {}),
    });
    headSha = res.commit.sha;
  };
  await put("record.json", recordJson, `Night ${date}: record for ${ref.arxiv_id}${ref.version}`);
  await put("verification.json", verificationJson, `Night ${date}: verification for ${ref.arxiv_id}${ref.version}`);
  const written = ["record.json", "verification.json"];
  if (scriptJson) {
    await put("script.json", scriptJson, `Night ${date}: script for ${ref.arxiv_id}${ref.version}`);
    written.push("script.json");
  }
  // A rerun for the same date must not carry files from an earlier run (an old script, say) into the merge.
  for (const f of existing.filter((x) => !written.includes(x.name))) {
    const res = await gh<{ commit: { sha: string } }>("DELETE", repoPath(`/contents/${f.path}`), {
      message: `Night ${date}: remove ${f.name} from an earlier run`,
      sha: f.sha,
      branch,
    });
    headSha = res.commit.sha;
  }
  const title = `Night ${date}: ${ref.arxiv_id}${ref.version}`;
  const body = [
    `Paper: ${ref.url}`,
    `License: ${ref.license ?? "not stated"}`,
    "",
    `Verified: ${counts.quotes} quotes, ${counts.claims} claims, ${counts.numbers} numbers, ${counts.limits} limits, ${counts.counter_evidence} counter-evidence entries. Dropped: ${counts.dropped}.`,
    scriptJson
      ? "Script: passed its check (every number traces to a verified number)."
      : `Script: none, it failed its check (${script.codes.join(", ")}). This PR can't merge.`,
    "The picker's reasons, every dropped item and the script check's problems are in verification.json.",
  ].join("\n");
  const open = await gh<{ number: number }[]>("GET", repoPath(`/pulls?state=open&head=${OWNER}:${encodeURIComponent(branch)}`));
  let number = open[0]?.number;
  if (number === undefined) {
    number = (await gh<{ number: number }>("POST", repoPath("/pulls"), { title, head: branch, base: "main", body })).number;
  } else {
    await gh("PATCH", repoPath(`/pulls/${number}`), { title, body });
  }
  // The sha from our own last write, not a read of the PR, which can lag behind it for a moment.
  return { number, url: `https://github.com/${OWNER}/${REPO}/pull/${number}`, head_sha: headSha };
}

/**
 * Claims tonight for one scheduled run by creating its branch at main's head. Creating a ref is atomic on GitHub, so
 * a second run for the same date gets a 422 and stops instead of racing the first on the same branch. Returns the
 * sha the branch was created at, or null when the branch already exists.
 */
export async function claimNight(date: string): Promise<string | null> {
  "use step";
  const main = await gh<{ object: { sha: string } }>("GET", repoPath("/git/ref/heads/main"));
  try {
    await gh("POST", repoPath("/git/refs"), { ref: `refs/heads/night/${date}`, sha: main.object.sha });
    return main.object.sha;
  } catch (e) {
    if (e instanceof GitHubError && e.status === 422) return null;
    throw e;
  }
}

/** A lock whose last heartbeat is older than this is a run that died without releasing it. */
const LOCK_STALE_MS = 90 * 60 * 1000;

const lockMessage = (date: string, token: string) => `Lock for the night ${date}\n\nrun: ${token}`;
/** The run token a lock commit's message carries, or null. */
const lockToken = (message: string | undefined): string | null => /^run: (\S+)$/m.exec(message ?? "")?.[1] ?? null;

interface LockCommit {
  tree: { sha: string };
  message?: string;
  committer?: { date?: string };
}

/** The ref's commit sha, or null when the ref doesn't exist. */
async function lockRef(date: string): Promise<string | null> {
  try {
    return (await gh<{ object: { sha: string } }>("GET", repoPath(`/git/ref/heads/night-lock/${date}`))).object.sha;
  } catch (e) {
    if (e instanceof GitHubError && e.status === 404) return null;
    throw e;
  }
}

async function lockCommit(sha: string): Promise<LockCommit | null> {
  try {
    return await gh<LockCommit>("GET", repoPath(`/git/commits/${sha}`));
  } catch (e) {
    if (e instanceof GitHubError && e.status === 404) return null;
    throw e;
  }
}

/**
 * The lock every run of a date takes (scheduled or Justin's rerun), so two runs of one date never go at once. It is
 * the ref `night-lock/<date>`, created atomically with POST /git/refs (a second create gets a 422) and pointed at a
 * commit made for the lock. The commit's committer date is the run's last heartbeat (refreshNightLock makes a new
 * commit each time), and its message carries the run's token.
 *
 * GitHub has no compare-and-delete, so a stale lock is never deleted to take it over. The taker makes a commit whose
 * parent is the stale lock's commit and moves the ref onto it with a fast-forward-only update (PATCH, force false).
 * Two runs that both read the same stale lock both try that; the first moves the ref, and the second's commit no
 * longer descends from the ref, so it gets a 422 and refuses.
 *
 * A step retry after a create whose response was lost finds its own token on the lock and carries on with it. If the
 * lock vanishes or changes between the reads and the update, the whole take is tried once more, then refused.
 * Returns the lock commit's sha, or null when another run holds a live lock.
 */
export async function takeNightLock(date: string, token: string): Promise<string | null> {
  "use step";
  const ref = `refs/heads/night-lock/${date}`;
  for (let round = 0; round < 2; round++) {
    const main = await gh<{ object: { sha: string } }>("GET", repoPath("/git/ref/heads/main"));
    const mainCommit = await gh<{ tree: { sha: string } }>("GET", repoPath(`/git/commits/${main.object.sha}`));
    const commit = await gh<{ sha: string }>("POST", repoPath("/git/commits"), {
      message: lockMessage(date, token),
      tree: mainCommit.tree.sha,
      parents: [main.object.sha],
    });
    try {
      await gh("POST", repoPath("/git/refs"), { ref, sha: commit.sha });
      return commit.sha;
    } catch (e) {
      // Only "already exists" means a lock is held; any other 422 is a bad request and must not read as "another run".
      if (!(e instanceof GitHubError && e.status === 422 && /Reference already exists/i.test(e.message))) throw e;
    }
    const heldSha = await lockRef(date);
    if (heldSha === null) continue; // vanished since the create
    const held = await lockCommit(heldSha);
    if (held === null) continue;
    if (lockToken(held.message) === token) return heldSha; // our own lock, from an earlier try of this step
    const at = Date.parse(held.committer?.date ?? "");
    // A lock whose age can't be read is treated as live: refusing a night costs less than running two at once.
    if (!Number.isFinite(at) || Date.now() - at < LOCK_STALE_MS) return null;
    const takeover = await gh<{ sha: string }>("POST", repoPath("/git/commits"), {
      message: lockMessage(date, token),
      tree: mainCommit.tree.sha,
      parents: [heldSha],
    });
    try {
      await gh("PATCH", repoPath(`/git/refs/heads/night-lock/${date}`), { sha: takeover.sha, force: false });
      return takeover.sha;
    } catch (e) {
      if (!(e instanceof GitHubError && e.status === 422)) throw e;
      // Someone else moved the ref first, or it vanished. A second round reads what is there now.
      if ((await lockRef(date)) === takeover.sha) return takeover.sha;
    }
  }
  return null;
}

/**
 * The heartbeat: makes a commit whose parent is the lock commit this run holds and moves the ref onto it with a
 * fast-forward-only update, so the lock's age restarts. When the update is refused and the ref carries this run's
 * token (a retry of this step after the update landed), that is ours. Otherwise another run took the lock, and the
 * step throws a FatalError so the run stops; it must not release a lock that is no longer its own.
 * Returns the new lock sha, which the run holds from here on.
 */
export async function refreshNightLock(date: string, lockSha: string, token: string): Promise<string> {
  "use step";
  const lost = () => new FatalError(`The lock for night ${date} was taken by another run, so this run stops without writing anything more.`);
  const held = await lockCommit(lockSha);
  if (held === null) throw lost();
  const commit = await gh<{ sha: string }>("POST", repoPath("/git/commits"), {
    message: lockMessage(date, token),
    tree: held.tree.sha,
    parents: [lockSha],
  });
  try {
    await gh("PATCH", repoPath(`/git/refs/heads/night-lock/${date}`), { sha: commit.sha, force: false });
    return commit.sha;
  } catch (e) {
    if (!(e instanceof GitHubError && e.status === 422)) throw e;
    const now = await lockRef(date);
    const current = now === null ? null : await lockCommit(now);
    if (now !== null && current !== null && lockToken(current.message) === token) return now;
    throw lost();
  }
}

/**
 * Releases the lock this run holds: deletes the ref only while it still points at our latest commit, so a run that
 * outlived its lock can't delete the one that replaced it. Never throws; a lock left behind goes stale after 90 minutes.
 */
export async function releaseNightLock(date: string, lockSha: string): Promise<void> {
  "use step";
  try {
    const held = await gh<{ object: { sha: string } }>("GET", repoPath(`/git/ref/heads/night-lock/${date}`));
    if (held.object.sha === lockSha) await gh("DELETE", repoPath(`/git/refs/heads/night-lock/${date}`));
  } catch {
    // Already gone, or GitHub is unreachable; either way the stale rule covers it.
  }
}

/** Releases a claim when the run ends without a PR: deletes the branch only if nothing was written to it. */
export async function releaseNight(date: string, claimedSha: string): Promise<void> {
  "use step";
  const ref = await gh<{ object: { sha: string } }>("GET", repoPath(`/git/ref/heads/night/${date}`)).catch(() => null);
  if (ref?.object.sha === claimedSha) await gh("DELETE", repoPath(`/git/refs/heads/night/${date}`));
}

/** Whether tonight is already published, and any open PR for it. Stops reruns from spending the model key twice. */
export async function checkNight(date: string): Promise<{ published: boolean; open_pr: number | null }> {
  "use step";
  return nightState(date);
}

/**
 * The scriptwriter's input: the verified record without the reader's own inferences (only claims the authors make),
 * and each number with `spoken`, the exact words the narrator will say for it, or null when it may only be shown.
 */
export async function scriptBrief(recordJson: string): Promise<string> {
  "use step";
  return core.scriptBrief(recordJson);
}

/** Checks the scriptwriter's output against the verified record. Problems go back to the scriptwriter, not the root. */
export async function checkScriptOutput(recordJson: string, output: unknown): Promise<ScriptCheck> {
  "use step";
  return core.checkScriptOutput(recordJson, output);
}
