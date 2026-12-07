import { createHash } from "node:crypto";
import { checkVideo } from "../../lib/video-check";
import { gh, repoPath } from "./github";

/** GitHub reads and writes for the night video. Plain helpers: steps and publish_night call them, never a workflow body. */

export const sha256 = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");

/** A git blob's bytes. The blob API returns files of any size up to 100 MB; the contents API stops at 1 MB. */
export async function blobBytes(blobSha: string): Promise<Uint8Array> {
  const b = await gh<{ content: string; encoding: string }>("GET", repoPath(`/git/blobs/${blobSha}`));
  if (b.encoding !== "base64") throw new Error(`blob ${blobSha} has encoding ${b.encoding}`);
  return Buffer.from(b.content, "base64");
}

/** A file's bytes at a commit, or null when it isn't there. */
export async function fileBytesAt(path: string, ref: string): Promise<Uint8Array | null> {
  let f: { type: string; sha: string; content?: string; encoding?: string };
  try {
    f = await gh("GET", repoPath(`/contents/${path}?ref=${encodeURIComponent(ref)}`));
  } catch (e) {
    if (String(e).includes("-> 404")) return null;
    throw e;
  }
  if (f.type !== "file") throw new Error(`${path} is not a file`);
  if (f.encoding === "base64" && f.content) return Buffer.from(f.content, "base64");
  return blobBytes(f.sha);
}

/** Uploads bytes as a git blob. It belongs to no commit until read_night puts it in one. */
export async function createBlob(bytes: Uint8Array): Promise<string> {
  const b = await gh<{ sha: string }>("POST", repoPath("/git/blobs"), { content: Buffer.from(bytes).toString("base64"), encoding: "base64" });
  return b.sha;
}

/**
 * publish_night's check of a night's video.mp4 at the PR's head: an MP4 within the size and length limits whose
 * marker names this night and the SHA-256 of the script.json at the same commit. Codes only, never file content.
 */
export async function nightVideoProblems(date: string, sha: string): Promise<string[]> {
  const video = await fileBytesAt(`nights/${date}/video.mp4`, sha);
  if (!video) return ["video_missing"];
  const script = await fileBytesAt(`nights/${date}/script.json`, sha);
  if (!script) return ["video_without_script"];
  return checkVideo(video, date, sha256(script)).problems;
}
