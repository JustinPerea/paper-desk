/**
 * Checks on a night's video.mp4 that need no ffmpeg: the MP4 header, its duration from the movie header box, its
 * size, and the marker the renderer writes into its metadata, which binds the video to one night's script.json.
 * read_night runs them before it commits the file and publish_night runs them again before it merges.
 */

export const MAX_VIDEO_BYTES = 25_000_000;
export const MIN_VIDEO_SECONDS = 20;
export const MAX_VIDEO_SECONDS = 180;

/** The metadata comment the renderer writes: the night's date and the SHA-256 of the script.json it rendered. */
export function videoMarker(date: string, scriptSha256: string): string {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) throw new Error("bad date");
  if (!/^[0-9a-f]{64}$/.test(scriptSha256)) throw new Error("bad script hash");
  return `paper-desk night ${date} script-sha256 ${scriptSha256}`;
}

const ascii = (b: Uint8Array, at: number) => String.fromCharCode(b[at]!, b[at + 1]!, b[at + 2]!, b[at + 3]!);

/** Top-level and moov-level boxes are enough: ftyp first, then the movie header's timescale and duration. */
export function mp4Seconds(bytes: Uint8Array): number | null {
  if (bytes.length < 16 || ascii(bytes, 4) !== "ftyp") return null;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const boxes = (start: number, end: number) => {
    const out: { type: string; body: number; end: number }[] = [];
    let at = start;
    while (at + 8 <= end) {
      let size = view.getUint32(at);
      let header = 8;
      if (size === 1) {
        if (at + 16 > end) break;
        size = Number(view.getBigUint64(at + 8));
        header = 16;
      } else if (size === 0) size = end - at;
      if (size < header || at + size > end) break;
      out.push({ type: ascii(bytes, at + 4), body: at + header, end: at + size });
      at += size;
    }
    return out;
  };
  const moov = boxes(0, bytes.length).find((b) => b.type === "moov");
  const mvhd = moov && boxes(moov.body, moov.end).find((b) => b.type === "mvhd");
  if (!mvhd || mvhd.body + 32 > mvhd.end) return null;
  const v1 = bytes[mvhd.body] === 1;
  const timescale = view.getUint32(mvhd.body + (v1 ? 20 : 12));
  const duration = v1 ? Number(view.getBigUint64(mvhd.body + 24)) : view.getUint32(mvhd.body + 16);
  return timescale > 0 ? duration / timescale : null;
}

function contains(bytes: Uint8Array, text: string): boolean {
  const needle = new TextEncoder().encode(text);
  outer: for (let i = 0; i + needle.length <= bytes.length; i++) {
    for (let j = 0; j < needle.length; j++) if (bytes[i + j] !== needle[j]) continue outer;
    return true;
  }
  return false;
}

/**
 * An integrity check, not an authenticity check. The marker is public (the date and the SHA-256 of a public
 * script.json), so anyone can write it into a file. It stops wrong-night, wrong-script and foreign-file mistakes;
 * who may put a video in a night PR is settled elsewhere: only the App can create blobs and commit to night branches.
 *
 * Problems as codes (empty means the video may go in the night PR), plus its length when it has one. */
export function checkVideo(bytes: Uint8Array, date: string, scriptSha256: string): { problems: string[]; seconds: number | null } {
  if (bytes.length > MAX_VIDEO_BYTES) return { problems: ["video_too_large"], seconds: null };
  const seconds = mp4Seconds(bytes);
  if (seconds === null) return { problems: ["video_not_mp4"], seconds: null };
  const problems: string[] = [];
  if (seconds < MIN_VIDEO_SECONDS || seconds > MAX_VIDEO_SECONDS) problems.push("video_length_out_of_range");
  if (!contains(bytes, videoMarker(date, scriptSha256))) problems.push("video_not_from_this_script");
  return { problems, seconds: Math.round(seconds * 10) / 10 };
}
