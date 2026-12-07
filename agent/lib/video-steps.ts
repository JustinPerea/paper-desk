import type { WorkflowStepToolContext } from "eve/tools";
import { FatalError } from "eve/workflow";
import { checkVideo, videoMarker } from "../../lib/video-check";
import { requireNightRunner } from "./caller";
import { gh, repoPath } from "./github";
import { NETWORK_PROBE, VIDEO, VOICE } from "./video-config";
import type { RenderResult } from "./video-flow";
import { blobBytes, createBlob, fileBytesAt, sha256 } from "./video-io";

/**
 * The "use step" functions of the night video: four for the renderer's render_video tool, which run against the
 * renderer's own sandbox, and one for read_night, which commits the result. Each render stage is its own step, so
 * no single function invocation holds narration and render together, and a retried step redoes only its stage.
 * Steps return codes, hashes and sizes; the MP4's bytes never enter workflow history.
 */

const nightDir = (date: string) => `nights/${date}`;

/**
 * Copies the night's script.json and record.json at head_sha into the sandbox. Checks the caller first (a refused
 * caller gets a FatalError, so eve doesn't retry the step), then runs the network probe in the sandbox before any
 * input goes in: `networkOpen` means the sandbox can reach the internet and the render must stop.
 */
export async function stageNight(
  ctx: WorkflowStepToolContext,
  date: string,
  headSha: string,
): Promise<{ scriptSha256: string | null; networkOpen?: true }> {
  "use step";
  try {
    requireNightRunner(ctx.session.auth.current as Parameters<typeof requireNightRunner>[0], "render_video");
  } catch {
    throw new FatalError("render_video runs only in the nightly session or for Justin");
  }
  const probe = await (await ctx.getSandbox()).run({ command: NETWORK_PROBE });
  if (probe.exitCode !== 0) return { scriptSha256: null, networkOpen: true };
  const [script, record] = await Promise.all([fileBytesAt(`${nightDir(date)}/script.json`, headSha), fileBytesAt(`${nightDir(date)}/record.json`, headSha)]);
  if (!script || !record) return { scriptSha256: null };
  const sandbox = await ctx.getSandbox();
  await sandbox.writeFiles({
    files: [
      { path: `${nightDir(date)}/script.json`, content: script },
      { path: `${nightDir(date)}/record.json`, content: record },
    ],
  });
  return { scriptSha256: sha256(script) };
}

/** Kokoro narration in the sandbox. False when it failed, and the video goes out with captions only. */
export async function narrateNight(ctx: WorkflowStepToolContext, date: string): Promise<boolean> {
  "use step";
  const sandbox = await ctx.getSandbox();
  const r = await sandbox.run({ command: `bash render-night.sh narrate ${nightDir(date)}`, env: { TTS_VOICE: VOICE } });
  if (r.exitCode !== 0) console.warn(`render_video: narration failed (exit ${r.exitCode}): ${r.stderr.slice(-1000)}`);
  return r.exitCode === 0;
}

/** Stills and encode in the sandbox, with the marker that binds the MP4 to this script written into its metadata. */
export async function renderNight(ctx: WorkflowStepToolContext, date: string, scriptSha256: string, narrated: boolean): Promise<boolean> {
  "use step";
  const sandbox = await ctx.getSandbox();
  const r = await sandbox.run({
    command: `bash render-night.sh video ${nightDir(date)} ${VIDEO.format} '${videoMarker(date, scriptSha256)}' ${narrated ? 1 : 0}`,
  });
  if (r.exitCode !== 0) console.warn(`render_video: render failed (exit ${r.exitCode}): ${r.stderr.slice(-1000)}`);
  return r.exitCode === 0;
}

/** Reads the MP4 back on the eve server, checks it, and uploads it as a git blob. The sandbox never sees a token. */
export async function uploadVideo(ctx: WorkflowStepToolContext, date: string, scriptSha256: string, narrated: boolean): Promise<RenderResult> {
  "use step";
  const sandbox = await ctx.getSandbox();
  const bytes = await sandbox.readBinaryFile({ path: `${nightDir(date)}/video.mp4` });
  if (!bytes) return { rendered: false, blob_sha: null, bytes: null, seconds: null, narrated, error: "render_failed" };
  const { problems, seconds } = checkVideo(bytes, date, scriptSha256);
  if (problems.length) return { rendered: false, blob_sha: null, bytes: bytes.length, seconds, narrated, error: problems[0] as RenderResult["error"] };
  return { rendered: true, blob_sha: await createBlob(bytes), bytes: bytes.length, seconds, narrated, error: null };
}

/**
 * read_night's step: checks the blob the renderer names against the script.json on the night branch, then commits it
 * as nights/<date>/video.mp4 on top of head_sha and notes it in the PR body. Safe to retry: a branch already one
 * commit past head_sha with this blob at the path is the earlier attempt's commit.
 */
export async function commitNightVideo(
  date: string,
  pr: number,
  headSha: string,
  blobSha: string,
  narrated: boolean,
): Promise<{ ok: true; head_sha: string; seconds: number } | { ok: false; codes: string[] }> {
  "use step";
  if (!/^[0-9a-f]{40}$/.test(blobSha)) return { ok: false, codes: ["video_blob_invalid"] };
  const branch = `night/${date}`;
  const path = `${nightDir(date)}/video.mp4`;
  const head = (await gh<{ object: { sha: string } }>("GET", repoPath(`/git/ref/heads/${branch}`))).object.sha;
  const headCommit = await gh<{ tree: { sha: string }; parents: { sha: string }[] }>("GET", repoPath(`/git/commits/${head}`));
  let video: Uint8Array;
  try {
    video = await blobBytes(blobSha);
  } catch (e) {
    if (String(e).includes("-> 404") || String(e).includes("-> 422")) return { ok: false, codes: ["video_blob_missing"] };
    throw e;
  }
  const script = await fileBytesAt(`${nightDir(date)}/script.json`, headSha);
  if (!script) return { ok: false, codes: ["video_without_script"] };
  const { problems, seconds } = checkVideo(video, date, sha256(script));
  if (problems.length || seconds === null) return { ok: false, codes: problems };

  let newHead = head;
  if (head !== headSha) {
    const meta = await gh<{ sha: string }>("GET", repoPath(`/contents/${path}?ref=${head}`)).catch(() => null);
    if (headCommit.parents[0]?.sha !== headSha || meta?.sha !== blobSha) return { ok: false, codes: ["branch_moved"] };
  } else {
    const tree = await gh<{ sha: string }>("POST", repoPath("/git/trees"), {
      base_tree: headCommit.tree.sha,
      tree: [{ path, mode: "100644", type: "blob", sha: blobSha }],
    });
    const commit = await gh<{ sha: string }>("POST", repoPath("/git/commits"), { message: `Night ${date}: video`, tree: tree.sha, parents: [head] });
    // Not forced: GitHub refuses the update unless it moves the branch forward from head.
    await gh("PATCH", repoPath(`/git/refs/heads/${branch}`), { sha: commit.sha, force: false });
    newHead = commit.sha;
  }
  // The branch now holds the video. The note in the PR body is best-effort: if it fails, the head returned is still
  // the video commit, or publish_night would refuse a PR whose head moved.
  try {
    const p = await gh<{ body: string | null }>("GET", repoPath(`/pulls/${pr}`));
    const line = `Video: nights/${date}/video.mp4, ${seconds} s, ${VIDEO.format}, ${narrated ? "Kokoro narration" : "captions only"}.`;
    const body = [...(p.body ?? "").split("\n").filter((l) => !l.startsWith("Video: ")), line].join("\n");
    await gh("PATCH", repoPath(`/pulls/${pr}`), { body });
  } catch (e) {
    console.warn(`read_night: the video is committed but the PR body update failed: ${String(e).slice(0, 300)}`);
  }
  return { ok: true, head_sha: newHead, seconds };
}

/**
 * After a failure past the point where the branch may have moved: the branch's real head when it is exactly one
 * commit on top of headSha and holds blobSha at the video path, otherwise headSha.
 */
export async function settledNightHead(date: string, headSha: string, blobSha: string): Promise<string> {
  "use step";
  const head = (await gh<{ object: { sha: string } }>("GET", repoPath(`/git/ref/heads/night/${date}`))).object.sha;
  if (head === headSha) return headSha;
  const commit = await gh<{ parents: { sha: string }[] }>("GET", repoPath(`/git/commits/${head}`));
  if (commit.parents.length !== 1 || commit.parents[0]!.sha !== headSha) return headSha;
  const meta = await gh<{ sha: string }>("GET", repoPath(`/contents/${nightDir(date)}/video.mp4?ref=${head}`)).catch(() => null);
  return meta?.sha === blobSha ? head : headSha;
}
