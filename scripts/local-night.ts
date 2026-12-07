/**
 * The whole night on this machine, with the real renderer: read_night, the renderer's render_video tool, read_night's
 * video commit and publish_night, with arXiv served from the CC BY fixture 2611.27106, GitHub faked in memory and
 * every model turn answered from fixtures (test/support/night-sim.ts). Nothing leaves the machine and no model is
 * called. The render sandbox is a temp directory seeded like the real one, running Chrome, ffmpeg and, with
 * narration on, Kokoro from this machine.
 *
 *   RENDER_CHROME=<chrome-headless-shell or Chrome binary> [RENDER_FONTS=<dir with Inter-*.ttf>] \
 *   [TTS_HOME=<dir with kokoro-v1.0.int8.onnx and voices-v1.0.bin> TTS_PYTHON=<python with kokoro-onnx>] \
 *   npx tsx scripts/local-night.ts <out dir> [date] [fixtures|openrouter]
 *
 * With "openrouter", every model turn goes through its agent's real model instance (agent/lib/models.ts) to a faked
 * OpenRouter endpoint that answers with the same fixtures, and the requests and usage are printed.
 *
 * Writes the merged night (record.json, verification.json, script.json, video.mp4) to <out dir>/nights/<date>/.
 * With narration on (agent/lib/video-config.ts) and no Kokoro, the night still renders, with captions only.
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { todayInNewYork } from "../agent/lib/night-io";
import { mp4Seconds } from "../lib/video-check";
import { LocalSandbox } from "../test/support/local-sandbox";
import { runNight } from "../test/support/night-sim";

const [outDir, date = todayInNewYork(), models = "fixtures"] = process.argv.slice(2);
if (!outDir) throw new Error("usage: tsx scripts/local-night.ts <out dir> [date] [fixtures|openrouter]");
if (models !== "fixtures" && models !== "openrouter") throw new Error("models must be fixtures or openrouter");
if (!process.env.RENDER_CHROME) throw new Error("set RENDER_CHROME to a Chrome or chrome-headless-shell binary");

const sandbox = new LocalSandbox();
const t0 = performance.now();
try {
  const { night, published, publishError, github, turns, openrouter, usage } = await runNight({ date, sandbox, models });
  const requests = openrouter?.requests.map((r) => ({ model: r.model, provider: r.body.provider, usage: r.body.usage }));
  console.log(JSON.stringify({ turns: turns.map((t) => t.agent), night, published, publishError, sandbox_commands: sandbox.commands, openrouter: requests, usage }, null, 2));
  if (!published?.merged) throw new Error("the night did not merge");
  const dir = join(outDir, "nights", date);
  mkdirSync(dir, { recursive: true });
  for (const [path] of github.treeAt("main")) {
    if (!path.startsWith(`nights/${date}/`)) continue;
    writeFileSync(join(outDir, path), github.fileAt("main", path)!);
  }
  const video = github.fileAt("main", `nights/${date}/video.mp4`);
  if (!video) throw new Error("the merged night has no video.mp4");
  console.log(JSON.stringify({ out: join(dir, "video.mp4"), bytes: video.length, seconds: mp4Seconds(video), wall_s: Math.round((performance.now() - t0) / 1000) }));
} finally {
  sandbox.dispose();
}
