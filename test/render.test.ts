import { strict as assert } from "node:assert";
import { test } from "node:test";
import { checkVideo, MAX_VIDEO_BYTES, mp4Seconds, videoMarker } from "../lib/video-check";
import {
  captionText,
  chunkNarration,
  licenseLabel,
  page,
  segmentsFor,
} from "../agent/subagents/renderer/sandbox/workspace/render-video";
import { syntheticMp4 } from "./support/local-sandbox";
import { gold } from "./helpers";

const script = () => gold("2611.27106.script.json");
const record = () => gold("2611.27106.record.json");
const words = (s: string) => s.split(/\s+/).filter(Boolean).length;
const SHA = "ab".repeat(32);

test("narration splits into sentences, and a long sentence at the comma nearest its middle", () => {
  assert.deepEqual(chunkNarration("One short line. Another short line!"), ["One short line.", "Another short line!"]);
  const long = "The authors ran every workflow on six libraries with the same prompts, and the gap between valid output and correct output stayed wide.";
  const parts = chunkNarration(long);
  assert.equal(parts.length, 2);
  assert.equal(parts.join(" "), long);
  assert.ok(parts[0]!.endsWith("prompts,"));
  for (const p of parts) assert.ok(words(p) >= 6 && words(p) <= 16);
});

test("every caption of the gold script is between one and sixteen words, and nothing is lost", () => {
  const s = script();
  for (const b of s.beats) {
    const chunks = chunkNarration(b.narration);
    assert.equal(chunks.join(" "), b.narration.trim().replace(/\s+/g, " "));
    for (const c of chunks) assert.ok(words(c) <= 16, c);
  }
});

test("captions print numbers as the record does, not as the narrator says them", () => {
  const s = script();
  const r = record();
  const beat = s.beats.find((b: { number_ids: string[] }) => b.number_ids.length > 0);
  const caption = captionText(beat, r);
  assert.doesNotMatch(caption, /\{\{/);
  for (const id of beat.number_ids) assert.ok(caption.includes(r.numbers.find((n: { id: string }) => n.id === id).value.trim()), id);
  // a template id the record lacks stays visible rather than turning into another number
  assert.equal(captionText({ kind: "result", narration: "x", narration_template: "Up {{zz}}.", on_screen: "" }, r), "Up {{zz}}.");
});

test("segments hold each beat for its narration's length when timings are given", () => {
  const s = script();
  const timings = s.beats.map((_: unknown, i: number) => 10 + i);
  const segs = segmentsFor(s, record(), timings);
  s.beats.forEach((_: unknown, i: number) => {
    const total = segs.filter((x) => x.beat === i).reduce((n, x) => n + x.seconds, 0);
    assert.ok(Math.abs(total - (10 + i)) < 1e-9);
  });
  assert.throws(() => segmentsFor(s, record(), [1, 2]), /timings has 2 entries/);
});

test("the page escapes every text field, so paper text can't add markup", () => {
  const s = script();
  s.paper.title = 'Evil <img src=x onerror="alert(1)"> & co';
  const seg = { beat: 0, kind: "setup", headline: "<script>x</script> 78.5%", caption: "a </div><b>b</b>", seconds: 2 };
  const html = page(seg, s, "CC BY 4.0", { w: 1080, h: 1920 });
  assert.doesNotMatch(html, /<img|<script>|<b>b/);
  assert.match(html, /Evil &lt;img src=x onerror=&quot;alert\(1\)&quot;&gt; &amp; co/);
  assert.match(html, /<span class="num">78\.5%<\/span>/);
});

test("license labels accept arXiv's http and https license URLs and nothing else", () => {
  assert.equal(licenseLabel("http://creativecommons.org/licenses/by/4.0/"), "CC BY 4.0");
  assert.equal(licenseLabel("https://creativecommons.org/licenses/by/4.0"), "CC BY 4.0");
  assert.equal(licenseLabel("https://creativecommons.org/licenses/by-nc/4.0/"), null);
  assert.equal(licenseLabel(null), null);
});

test("the video marker takes only a date and a SHA-256", () => {
  assert.equal(videoMarker("2026-12-01", SHA), `paper-desk night 2026-12-01 script-sha256 ${SHA}`);
  assert.throws(() => videoMarker("2026-12-01' ; rm -rf /", SHA));
  assert.throws(() => videoMarker("2026-12-01", "abc"));
});

test("checkVideo: header, length, size and marker", () => {
  const good = syntheticMp4(95, videoMarker("2026-12-01", SHA));
  assert.deepEqual(checkVideo(good, "2026-12-01", SHA), { problems: [], seconds: 95 });
  assert.deepEqual(checkVideo(good, "2026-12-02", SHA).problems, ["video_not_from_this_script"]);
  assert.deepEqual(checkVideo(good, "2026-12-01", "cd".repeat(32)).problems, ["video_not_from_this_script"]);
  assert.deepEqual(checkVideo(syntheticMp4(5, videoMarker("2026-12-01", SHA)), "2026-12-01", SHA).problems, ["video_length_out_of_range"]);
  assert.deepEqual(checkVideo(Buffer.from("RIFF....WAVEfmt "), "2026-12-01", SHA).problems, ["video_not_mp4"]);
  assert.deepEqual(checkVideo(new Uint8Array(MAX_VIDEO_BYTES + 1), "2026-12-01", SHA).problems, ["video_too_large"]);
});

test("mp4Seconds survives truncated and malformed boxes", () => {
  const good = syntheticMp4(95, "x");
  for (let n = 0; n < good.length; n += 7) mp4Seconds(good.subarray(0, n));
  const bad = Buffer.from(good);
  bad.writeUInt32BE(0xffffff, 0);
  assert.equal(mp4Seconds(bad), null);
});
