import type { ModelName } from "./models";

/**
 * The night video's settings, one value each, so a choice can be flipped without touching the code that uses it.
 * Changing `narration` or `vcpus` changes the render sandbox, so the next deploy builds a new snapshot.
 */
export const VIDEO = {
  /** true: read_night hands each night whose script passed to the renderer subagent (one Haiku turn a night). false: no video, no turn. */
  enabled: true as boolean,
  /** Where the MP4 goes. "pr" commits nights/<date>/video.mp4 into the night PR. Vercel Blob is not built. */
  store: "pr" as "pr",
  /** "kokoro": Kokoro-82M narration made inside the render sandbox, at no API cost. "none": captions only. */
  narration: "kokoro" as "kokoro" | "none",
  /** "vertical" is 1080x1920 (Shorts, Reels, X); "horizontal" is 1920x1080. */
  format: "vertical" as "vertical" | "horizontal",
  /** The renderer subagent's model: it makes one tool call a night. */
  model: "haiku" as ModelName,
  /** vCPUs for the render sandbox. 4 keeps narration and render each well under a minute; 2 roughly doubles both. */
  vcpus: 4,
};

/** Kokoro voice. af_heart is the voice the render spike used. */
export const VOICE = "af_heart";

/**
 * Run inside the render sandbox before anything is staged. The sandbox opens with no network, so the fetch must fail:
 * exit 0 means it did. Any other exit (the fetch worked, or node isn't there to tell) stops the render. Output is dropped.
 */
export const NETWORK_PROBE =
  "node -e 'fetch(\"https://api.github.com\",{signal:AbortSignal.timeout(3000)}).then(()=>process.exit(3),()=>process.exit(0))' >/dev/null 2>&1";
