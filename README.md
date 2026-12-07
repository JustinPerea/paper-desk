# paper-desk

An agent that reads one new arXiv paper each night and writes two things from it: a record of what the paper claims, with exact quotes and numbers tied to the paragraph they came from, and a script for a 60 to 110 second video about the paper. A deterministic verifier checks every quote and number against the paper's own HTML before anything is published; a night merges only if those checks pass.

This is an entry for the [eve Builder Challenge](https://eve.dev/challenge). The name is a working name.

## Status

The deterministic part is built: the arXiv HTML parser, the record schema, the quote and number verifier, and the script check. No model is called yet. The eve agent (nightly schedule, reader, scriptwriter and publish) comes next.

## Files

- `lib/arxiv-html.ts` parses an arXiv HTML page (LaTeXML) into the abstract, sections, paragraphs, tables and figure captions, each with the id arXiv gives it (`S3.p2`, `S4.T1`). Those ids are the anchors quotes point to.
- `lib/record.ts` is the record schema. Every quote has an anchor; every number names its unit, what it is compared with, under what condition, and the quote it comes from; every claim says whether the authors made it or it is an inference. `counter_evidence` lists what in the paper narrows or cuts against its main claim, each entry backed by its own quotes.
- `lib/verify.ts` checks a record against the parsed paper. A quote must appear at its anchor; a number must appear in its quote; any numeral in free text must come from a verified number or quote. Whatever fails is dropped and listed.
- `lib/script.ts` is the video script schema and its check: five or six beats written as templates. Numbers appear only as `{{id}}` placeholders that name a verified record number; code renders them as words for narration and as printed on screen, and the check rejects any other number, number word, name or link.
- `agent/lib/read-flow.ts` is how a night reads its paper: the reader drafts a record, the verifier sends failures back once, a critic lists what the record leaves out or overstates, the reader revises and the verifier checks again, and the revised record is kept only if it loses none of the record's limits, counter-evidence entries or overclaim flags, and no verified author claims, numbers or summary results beyond those the critic said were overstated. A switch in `agent/lib/prompts.ts` (`CRITIC_PASS`) turns the critic pass off. The critic's notes go only to the reader. A night stops unless its record has at least three verified quotes and one verified claim by the authors.
- `agent/subagents/renderer/` turns a night's script into `video.mp4`; see [The video](#the-video).
- `agent/lib/models.ts` picks the provider for every model turn: OpenRouter (`OPENROUTER_API_KEY`, the default) or Anthropic directly (`ANTHROPIC_API_KEY`), with the same Claude models either way.
- `lib/sanitize.ts` strips markup, caps lengths, keeps only http(s) URLs, and flags text that reads like an instruction to an agent. It does not make paper text trustworthy; it makes suspect text visible.

## Run

Node 22 or later for this code (eve itself will need Node 24).

```bash
npm ci --ignore-scripts
npm test
npm run typecheck
```

The tests use three CC BY 4.0 papers kept in `test/fixtures/`, with their authors and licenses listed in `test/fixtures/README.md`.

## The video

When a night's script passes its check, read_night opens the PR and then asks the `renderer` subagent for the video. The renderer is a Haiku agent with one tool, `render_video`, and its own Vercel Sandbox: no network, no default tools, and none of the root sandbox's GitHub credentials.

1. `render_video` runs on the eve server. It reads the night's `script.json` and `record.json` at the PR's head commit and copies them into the render sandbox.
2. In the sandbox, Kokoro-82M speaks each beat (`tts.py`), then `render-video.ts` draws one HTML page per caption, screenshots each with headless Chrome and joins them with ffmpeg into an H.264/AAC MP4. Each slide is held as long as its words take to say, and the MP4's metadata carries a marker with the night's date and the SHA-256 of the script it was made from. Narration and render are separate workflow steps, each well under a minute on 4 vCPUs.
3. `render_video` reads the MP4 back on the server, checks it (`lib/video-check.ts`: MP4 header, 20 to 180 seconds, at most 25 MB, the marker) and uploads it as a git blob. The renderer answers with the blob's sha and a result code, never free text.
4. read_night checks the blob again against the `script.json` on the night branch, commits it as `nights/<date>/video.mp4` and adds a line to the PR body. publish_night accepts `video.mp4` only when the same check passes at the head it merges.

A video that fails at any step leaves the PR as it was, and the night's summary gives the reason as a code. The settings (video on or off, narration, format, model, vCPUs) are single values in `agent/lib/video-config.ts`. The render sandbox's `prepare` installs pinned builds of Chrome for Testing, ffmpeg, Inter and Kokoro at `eve build`, and every night starts from that snapshot.

To render a night by hand, outside eve, from any `script.json` and `record.json`:

```bash
node agent/subagents/renderer/sandbox/workspace/render-video.ts --script nights/<date>/script.json \
  --record nights/<date>/record.json --out video.mp4 --work frames --chrome <chrome-headless-shell>
```

`npm run night:local -- <out dir>` runs the whole night on your machine (read_night, the renderer, the commit and publish_night) with arXiv served from a fixture, GitHub faked and every model turn answered from fixtures; set `RENDER_CHROME` (and `TTS_HOME`, `TTS_PYTHON` for narration). `scripts/prove-render.sh` holds the steps that prove the same path on Vercel.

## License

Apache-2.0. The fixture papers keep their own CC BY 4.0 licenses.
