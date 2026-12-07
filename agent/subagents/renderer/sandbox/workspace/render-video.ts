/**
 * Turns a night's script.json into an MP4 with no npm dependencies. It is a workspace seed of the renderer
 * subagent's sandbox, so it runs there with no network, and it runs the same way on a laptop.
 * Each caption chunk becomes one HTML page, headless Chromium screenshots it, and ffmpeg joins the stills with
 * short crossfades (and an optional narration track). Runs on Node 22.18+ (type stripping).
 *
 *   node agent/subagents/renderer/sandbox/workspace/render-video.ts --script nights/<date>/script.json \
 *     --record nights/<date>/record.json --out <dir>/video.mp4 --work <dir>/frames --chrome <chromium binary> \
 *     [--fonts <dir with Inter TTFs>] [--format vertical|horizontal] [--audio narration.wav --timings beat-seconds.json] \
 *     [--comment <metadata comment>]
 */
import { execFile } from "node:child_process";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs, promisify } from "node:util";

const run = promisify(execFile);

interface Beat {
  kind: string;
  narration: string;
  narration_template?: string;
  on_screen: string;
}
interface RecordJson {
  paper?: { license?: string | null; arxiv_id?: string };
  numbers?: { id: string; value: string }[];
}
interface ScriptJson {
  beats: Beat[];
  paper: { arxiv_id: string; title: string };
}
interface Segment {
  beat: number;
  kind: string;
  headline: string;
  caption: string;
  seconds: number;
}

const WORDS_PER_SECOND = 2.5;
const FADE = 0.25;
const FPS = 30;
const MAX_CHUNK_WORDS = 16;
const MIN_CHUNK_WORDS = 6;

const LABELS: Record<string, string> = {
  cold_open: "The short version",
  setup: "The question",
  method: "How it works",
  result: "What they found",
  limits: "The caveats",
  credits: "The paper",
};
const ACCENTS: Record<string, string> = {
  cold_open: "#7cc4ff",
  setup: "#b9a7ff",
  method: "#6fe3c1",
  result: "#ffd166",
  limits: "#ff8f7a",
  credits: "#7cc4ff",
};
const LICENSES: Record<string, string> = {
  "creativecommons.org/licenses/by/4.0/": "CC BY 4.0",
  "creativecommons.org/licenses/by-sa/4.0/": "CC BY-SA 4.0",
  "creativecommons.org/publicdomain/zero/1.0/": "CC0 1.0",
};

/** The short name of a record's license URL (arXiv prints them with http or https), or null for any other license. */
export function licenseLabel(url: string | null | undefined): string | null {
  const key = (url ?? "").trim().replace(/^https?:\/\//, "");
  return LICENSES[key.endsWith("/") ? key : `${key}/`] ?? null;
}

const esc = (s: string) =>
  s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c] ?? c);

/** Escapes, then marks numbers (with their %, x, $ and decimal parts) so CSS can colour them. */
const withNumbers = (s: string) => esc(s).replace(/\$?\d(?:[\d,.]*\d)?(?:%|x|×)?/g, (m) => `<span class="num">${m}</span>`);

const wordCount = (s: string) => s.trim().split(/\s+/).filter(Boolean).length;

/** Sentences first; a sentence over MAX_CHUNK_WORDS is cut at the comma, colon or semicolon nearest its middle. */
export function chunkNarration(text: string): string[] {
  const out: string[] = [];
  const split = (s: string) => {
    const words = s.split(/\s+/);
    if (words.length <= MAX_CHUNK_WORDS) return void out.push(s);
    const breaks = words.map((w, i) => (/[,;:]$/.test(w) && i >= MIN_CHUNK_WORDS - 1 && i < words.length - MIN_CHUNK_WORDS ? i : -1)).filter((i) => i >= 0);
    const mid = words.length / 2;
    const at = breaks.length ? breaks.reduce((a, b) => (Math.abs(b - mid) < Math.abs(a - mid) ? b : a)) : Math.ceil(mid) - 1;
    split(words.slice(0, at + 1).join(" "));
    split(words.slice(at + 1).join(" "));
  };
  text.trim().split(/(?<=[.!?])\s+/).filter(Boolean).forEach(split);
  return out;
}

/** Captions read like the screen: placeholders get the record's printed value ("78.5"), not the spoken words. */
export function captionText(beat: Beat, record?: RecordJson): string {
  if (!record?.numbers || !beat.narration_template) return beat.narration;
  const values = new Map(record.numbers.map((n) => [n.id, n.value.replace(/\s+/g, " ").trim()]));
  return beat.narration_template.replace(/\{\{([A-Za-z0-9_-]+)\}\}/g, (m, id: string) => values.get(id) ?? m);
}

export function segmentsFor(script: ScriptJson, record?: RecordJson, timings?: number[]): Segment[] {
  const segs: Segment[] = [];
  script.beats.forEach((b, beat) => {
    for (const caption of chunkNarration(captionText(b, record))) {
      segs.push({ beat, kind: b.kind, headline: b.on_screen, caption, seconds: Math.max(2, wordCount(caption) / WORDS_PER_SECOND + 0.3) });
    }
  });
  if (timings) {
    if (timings.length !== script.beats.length) throw new Error(`timings has ${timings.length} entries, beats ${script.beats.length}`);
    timings.forEach((t, beat) => {
      const own = segs.filter((s) => s.beat === beat);
      const words = own.reduce((n, s) => n + wordCount(s.caption), 0);
      own.forEach((s) => (s.seconds = (t * wordCount(s.caption)) / words));
    });
  }
  return segs;
}

const FONT_FILES = [["Regular", 400], ["Medium", 500], ["SemiBold", 600], ["Bold", 700], ["ExtraBold", 800]] as const;

export function page(seg: Segment, script: ScriptJson, license: string | null, size: { w: number; h: number }, fontDir?: string): string {
  const vertical = size.h > size.w;
  const accent = ACCENTS[seg.kind] ?? "#7cc4ff";
  const fontFace = fontDir
    ? FONT_FILES.map(([name, weight]) => `@font-face{font-family:Inter;font-weight:${weight};src:url("${pathToFileURL(join(fontDir, `Inter-${name}.ttf`)).href}")}`).join("")
    : "";
  const pips = script.beats.map((_, b) => `<div class="pip${b < seg.beat ? " done" : b === seg.beat ? " now" : ""}"></div>`).join("");
  const credits = seg.kind === "credits";
  const headline = credits ? esc(script.paper.title) : withNumbers(seg.headline);
  const byline = credits ? `<div class="sub">${esc(seg.headline.replace(/^.*?,\s*(?=by )/, ""))}</div>` : "";
  const unit = (vertical ? size.w : size.h) / 1080;
  const px = (n: number) => `${Math.round(n * unit)}px`;
  return `<!doctype html><html><head><meta charset="utf-8"><style>
${fontFace}
*{margin:0;padding:0;box-sizing:border-box}
html,body{width:${size.w}px;height:${size.h}px;overflow:hidden}
body{font-family:Inter,"Helvetica Neue",Arial,sans-serif;background:radial-gradient(120% 80% at 15% 0%,#1d2434 0%,#0d1016 62%);color:#eef1f6;
  font-size:${px(32)};padding:${vertical ? px(120) : px(80)} ${vertical ? px(84) : px(130)};display:flex;flex-direction:column}
.top{display:flex;justify-content:space-between;align-items:center;font-weight:600;letter-spacing:.03em;color:#9aa3b2;font-size:.85em}
.top b{color:#eef1f6;font-weight:800}
.label{margin-top:${vertical ? "2.4em" : "1.3em"};display:flex;align-items:center;gap:.55em;color:${accent};font-weight:700;text-transform:uppercase;letter-spacing:.12em;font-size:.8em}
.label:before{content:"";width:1.5em;height:.2em;background:${accent};border-radius:1em}
.headline{margin-top:.55em;font-weight:800;line-height:1.08;letter-spacing:-.025em;font-size:${credits ? "2.05em" : vertical ? "2.55em" : "2.25em"};text-wrap:balance}
.sub{margin-top:.9em;font-size:1.25em;color:#c7cdd8;font-weight:500}
.num{color:${accent}}
.spacer{flex:1}.spacer.low{flex:${vertical ? 1.3 : 0.4}}
.caption{font-size:${vertical ? "1.5em" : "1.35em"};line-height:1.33;font-weight:500;color:#f3f5f9;background:rgba(255,255,255,.055);border-left:.16em solid ${accent};padding:.75em .95em;border-radius:.35em;text-wrap:pretty}
.cite{margin-top:1.3em;display:flex;justify-content:space-between;align-items:flex-end;gap:1.5em;color:#8a93a3;font-size:.7em;line-height:1.35}
.cite .t{overflow:hidden;display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical}
.cite .l{white-space:nowrap}
.progress{margin-top:1em;display:grid;grid-template-columns:repeat(${script.beats.length},1fr);gap:.4em}
.pip{height:.2em;border-radius:1em;background:#262d3b}.pip.done{background:#566078}.pip.now{background:${accent}}
</style></head><body>
<div class="top"><div><b>Paper Desk</b> · one paper a night</div><div>arXiv:${esc(script.paper.arxiv_id)}</div></div>
<div class="label">${esc(LABELS[seg.kind] ?? seg.kind)}</div>
<div class="headline">${headline}</div>${byline}
<div class="spacer"></div>
<div class="caption">${withNumbers(seg.caption)}</div>
<div class="spacer low"></div>
<div class="cite"><div class="t">${esc(script.paper.title)}</div><div class="l">${license ? esc(license) : ""}</div></div>
<div class="progress">${pips}</div>
</body></html>`;
}

async function pool<T>(items: T[], n: number, fn: (x: T, i: number) => Promise<void>) {
  let next = 0;
  await Promise.all(
    Array.from({ length: n }, async () => {
      while (next < items.length) {
        const i = next++;
        await fn(items[i]!, i);
      }
    }),
  );
}

async function main() {
  const { values: a } = parseArgs({
    options: {
      script: { type: "string" },
      record: { type: "string" },
      out: { type: "string" },
      work: { type: "string" },
      chrome: { type: "string" },
      fonts: { type: "string" },
      format: { type: "string", default: "vertical" },
      audio: { type: "string" },
      timings: { type: "string" },
      jobs: { type: "string", default: "4" },
      preset: { type: "string", default: "veryfast" },
      comment: { type: "string" },
    },
  });
  if (!a.script || !a.out || !a.work || !a.chrome) throw new Error("--script, --out, --work and --chrome are required");
  const chrome = a.chrome;
  const t0 = performance.now();
  const script = JSON.parse(await readFile(a.script, "utf8")) as ScriptJson;
  if (!/^\d{4}\.\d{4,5}$/.test(script.paper?.arxiv_id ?? "")) throw new Error("script.paper.arxiv_id is not an arXiv id");
  if (!Array.isArray(script.beats) || script.beats.length === 0) throw new Error("script has no beats");
  const record = a.record ? (JSON.parse(await readFile(a.record, "utf8")) as RecordJson) : undefined;
  if (record && record.paper?.arxiv_id !== script.paper.arxiv_id) throw new Error("record and script name different papers");
  const license = licenseLabel(record?.paper?.license);
  const timings = a.timings ? (JSON.parse(await readFile(a.timings, "utf8")) as number[]) : undefined;
  const size = a.format === "horizontal" ? { w: 1920, h: 1080 } : { w: 1080, h: 1920 };
  const fonts = a.fonts ? resolve(a.fonts) : undefined;
  const segs = segmentsFor(script, record, timings);
  const work = resolve(a.work);
  await rm(work, { recursive: true, force: true });
  await mkdir(work, { recursive: true });
  const still = (i: number) => join(work, `s${String(i).padStart(3, "0")}`);

  await pool(segs, Number(a.jobs), async (seg, i) => {
    await writeFile(`${still(i)}.html`, page(seg, script, license, size, fonts));
    const profile = `${still(i)}.profile`;
    await run(chrome, [
      "--headless",
      "--disable-gpu",
      "--no-sandbox",
      "--hide-scrollbars",
      "--disable-javascript",
      "--force-device-scale-factor=1",
      "--no-first-run",
      "--disable-extensions",
      "--disable-background-networking",
      `--user-data-dir=${profile}`,
      `--window-size=${size.w},${size.h}`,
      `--screenshot=${still(i)}.png`,
      pathToFileURL(`${still(i)}.html`).href,
    ]);
    await rm(profile, { recursive: true, force: true });
  });
  const t1 = performance.now();

  const inputs = segs.flatMap((_, i) => ["-framerate", String(FPS), "-i", `${still(i)}.png`]);
  const lastOfBeat = (i: number) => segs[i + 1]?.beat !== segs[i]!.beat;
  const filters = segs.map((s, i) => {
    const hold = s.seconds + (lastOfBeat(i) ? FADE : 0) - 1 / FPS;
    return `[${i}:v]format=yuv420p,tpad=stop_mode=clone:stop_duration=${hold.toFixed(3)}[p${i}]`;
  });
  const beats = [...new Set(segs.map((s) => s.beat))];
  for (const b of beats) {
    const parts = segs.flatMap((s, i) => (s.beat === b ? [`[p${i}]`] : []));
    filters.push(`${parts.join("")}concat=n=${parts.length}:v=1:a=0[b${b}]`);
  }
  let label = `[b${beats[0]}]`;
  let offset = 0;
  for (let k = 1; k < beats.length; k++) {
    offset += segs.filter((s) => s.beat === beats[k - 1]).reduce((sum, s) => sum + s.seconds, 0);
    filters.push(`${label}[b${beats[k]}]xfade=transition=fade:duration=${FADE}:offset=${offset.toFixed(3)}[x${k}]`);
    label = `[x${k}]`;
  }
  filters.push(`${label}format=yuv420p[vout]`);
  const total = segs.reduce((s, x) => s + x.seconds, 0) + FADE;
  await writeFile(join(work, "filter.txt"), filters.join(";\n"));
  await mkdir(dirname(resolve(a.out)), { recursive: true });
  await run(
    "ffmpeg",
    [
      "-y", "-hide_banner", "-loglevel", "error",
      ...inputs,
      ...(a.audio ? ["-i", a.audio] : []),
      "-filter_complex_script", join(work, "filter.txt"),
      "-map", "[vout]",
      ...(a.audio ? ["-map", `${segs.length}:a`, "-c:a", "aac", "-b:a", "128k"] : []),
      "-c:v", "libx264", "-preset", a.preset!, "-crf", "20", "-tune", "stillimage", "-r", String(FPS),
      "-t", total.toFixed(3), ...(a.comment ? ["-metadata", `comment=${a.comment}`] : []), "-movflags", "+faststart", a.out,
    ],
    { maxBuffer: 1 << 24 },
  );
  const t2 = performance.now();
  console.log(JSON.stringify({ segments: segs.length, seconds: Number(total.toFixed(1)), stills_ms: Math.round(t1 - t0), encode_ms: Math.round(t2 - t1), out: a.out }));
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  main().catch((e: unknown) => {
    console.error(e instanceof Error ? e.message : e);
    process.exit(1);
  });
}
