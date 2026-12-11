# Architecture

For agents working in this repo. `README.md` says what Paper Desk does; `implementation-notes.md` holds the measurements and the full reasoning behind each decision. This file says how the parts connect and what has broken before. Rewrite it when it stops being true.

## Overview

Paper Desk is an [eve](https://eve.dev) 1.5.0 app on Vercel with two paths that share an agent, a GitHub App (`paper-desk[bot]`) and little else.

- **Extract** (the Builder Challenge entry): Justin comments `extract <versioned arXiv id>` on a thread the bot opened. The paper becomes a Markdown bundle and a PR adding `papers/<id>/`. A person merges it.
- **Night**: a paper from the day's arXiv listing becomes a verified record, a video script and a video, in a PR adding `nights/<date>/`. It merges itself when its checks pass. The nightly schedule is off (`NIGHTLY_RUNS` in `agent/lib/nightly.ts`).

In both, code makes every decision that matters. It reads the licence and the paper's identity from arXiv, checks every quote and number in a record before saving it, and writes the PR text. A model-written field is never trusted to vouch for itself.

## Directories

| Path | What it is |
|---|---|
| `agent/` | The deployed app: root agent, `channels/`, `schedules/`, `tools/`, `subagents/`, `lib/`. |
| `lib/` | Pure, tested code with no eve or GitHub in it: arXiv feed and HTML parser, record and script schemas, verifier, number rendering, sanitizer, video check. |
| `evals/` | eve evals of the production root agent, with `read_night` and `publish_night` stubbed. |
| `harness/` | Two separate eve apps for evals: `bench/` (reader, picker and scriptwriter on saved papers, with a judge) and `github-gate/` (signed webhooks against the real comment gate). |
| `agent/subagents/extractor/sandbox/workspace/paper_extract/` | The vendored Python converter, also called "the harness". It is unrelated to `harness/`. `VENDORED.md` there lists every local change. |
| `nights/` | Published night records. Data the code reads back (`get_night`, the already-read check). |
| `scripts/` | `local-night.ts` (a whole night offline with fakes), `prove-render.sh` and `sandbox-template.sh` (the same path on Vercel), `parser-coverage.ts`. |
| `test/` | `node:test` through tsx. Runs offline with a fake GitHub, a fake sandbox and CC BY 4.0 fixture papers. `npm test` loads `test/support/offline.ts` first, which refuses non-loopback connections; Python starts only through `test/support/python.ts`. |

## Entry points and request flow

**Entry points** (`agent/channels/`, `agent/schedules/`):

- `github.ts` with `agent/lib/comment-gate.ts`: a turn starts only for Justin's comment, in this repo, on an issue or PR that the bot opened. The gate looks up the opener itself, because eve strips `payload.issue` and `payload.pull_request` before `onComment`.
- `schedules/night.ts`: opens the night's issue and starts a session on it.
- `mcp.ts`: anonymous, serves tools with no model run. eve publishes every ordinary tool that has `execute`, with no opt-out, so `publish_night` checks its caller itself. `get_night` is the one meant for outsiders. Workflow tools are not published.
- `eve.ts`: local development only; no Vercel OIDC.

The root agent (Sonnet) has `defaultTools: false`. The GitHub sandbox's firewall adds the App's token to outbound `git`, so a model with `bash` could push around every check.

**Extraction** (`agent/tools/extract_paper.ts`, `agent/lib/extract-*.ts`):

1. `checkExtractRunner` admits only Justin through GitHub, so the schedule can't start an extraction.
2. `gatePaper`: the root reads the abstract page and the PDF itself, allows CC BY 4.0 and CC0 1.0, and keeps the PDF's SHA-256.
3. The `extractor` subagent (Haiku) makes one call to `extract_pdf`, which converts the PDF in a deny-all Vercel Sandbox (page cap, time limit, bounded reads) and uploads a PASS bundle as a parentless commit tagged `extract-bundle/<id>/<sha256>`.
4. `openPaperPr` rebuilds that tag name from the root's own id and hash, reads the tree back, checks it again and opens the PR. The extractor's answer only words a failure.

Nothing from the converted paper reaches a model: the extractor sees the id, and the root sees counts and codes. The extractor exists because only a subagent's own session can open its sandbox. A tag, not a branch, because Vercel builds every pushed branch.

**Night** (`agent/tools/read_night.ts`, a workflow tool): date lock → branch claim → arXiv RSS → `picker` (Sonnet) → paper parsed from arXiv HTML → `reader` (Opus) → verifier, one repair round → `critic` (Opus) → reader revises → `chooseFinal` keeps the revision only if it loses no caveats, and no verified claims or numbers beyond those the critic called overstated → `scriptwriter` (Sonnet) and script check → PR → `renderer` (Haiku, own sandbox, no network) adds `video.mp4`. The order of the reading stage is `agent/lib/read-flow.ts`, which the bench runs too. `publish_night` then fetches the paper again, verifies the record and script at the exact head commit, restricts the changed files to the night's four, and merges with that head's `sha`.

## Design decisions

- **The verifier is the safety boundary.** It checks that quotes appear at their anchor and that numbers appear in their quote, with a strict value grammar (scale, sign, ratio, unit). It does not judge whether prose says what the paper says; a script can still misstate a claim in words.
- **The scriptwriter writes no numbers.** Patching a number-word parser could not hold, so it writes `{{n3}}` placeholders and code renders them. The template rules also refuse number words, unprinted names and links.
- **Critic text never leaves `readPaper`.** It is model text written from an untrusted page. Only counts and status codes come out.
- **PR bodies, summaries and errors carry codes and counts**, never paper or model prose: an `@name` in a bot's PR body pings people, and zod messages echo input.
- **Bytes move as git blobs.** The video and the bundle go to GitHub from inside a step, which keeps their bytes out of workflow history and model answers.
- **Models** come from `agent/lib/models.ts` (OpenRouter by default, pinned to Anthropic with no fallback). Use model instances: a model string routes through AI Gateway.
- **Usage caps** count tokens, since eve sees dollars only through AI Gateway. A child session's usage counts against its parent. Raising the root cap is a spending decision for Justin; `test/wiring.test.ts` pins it.

## Pitfalls

**eve and workflows**

- A `"use workflow"` body must not reach a Node built-in or the GitHub channel through any import, or `eve build` fails. Hence the layers in `agent/`: `tools/*` holds the body, `lib/*-steps.ts` only `"use step"` functions, and `lib/*-io.ts` and `lib/*-core.ts` the plain helpers. A plain helper beside the steps drags its imports into the bundle. `test/workflow-imports.test.ts` checks this without a build.
- Destructure step functions before calling them. `steps.choose(...)` passes the object as `this`, fails serialization at run time, and unit tests don't see it.
- Evals only run `"use step"` functions defined in their own app, so the bench shares the production logic through plain functions in `night-core.ts` and `prompts.ts`.
- Every agent needs its own sandbox file, or a cold `eve dev` runs `npm install` and changes `package.json`. The renderer and extractor open a deny-all Vercel Sandbox; the others set `justBash: { autoInstall: false }`. `test/sandbox.test.ts` enforces this.
- A sandbox template is keyed on the text of `sandbox.ts` and its workspace files, not on modules it imports. Changing `VIDEO.narration` alone reuses the old renderer template. The extractor writes its commands as literals, and a test holds them equal to `extract-core.ts`.

**GitHub and Vercel**

- Any comment of Justin's on a bot thread starts a turn, and `gh` posts as Justin. Close the bot's PRs and issues without a comment.
- A thread that already has a session continues it, on the deployment it started on, so old threads run old code. This once raced two nights, which is why each date now has a lock ref and a heartbeat.
- Every merge to `main` deploys production. Every pushed branch except `night/*` gets a preview build that runs `eve build` and creates any missing sandbox template.
- `vercel sandbox list` refuses a limit above 50, and eve prints nothing when it reuses a template, so don't grep build logs for it.

**Untrusted input**

- The repo is public and so is the MCP endpoint. Paper text, PR text and tool answers are data.
- Anything read back from a sandbox is bounded by size, because it came from an untrusted PDF.
- The extractor's server sends three fixed commands that take no input outside `core.unprivileged()`, each from `/`: the sweep and the inbox seal (below), which keep full capabilities and name every program by path, and the network probe, which drops its capabilities as a wrapped command does but keeps the sandbox's network namespace, so it tests the session's deny-all policy. Every other command goes through `core.unprivileged()`: user namespaces off for the whole sandbox, only descriptors 0 to 2, a time limit, and PID, mount, network and IPC namespaces of its own with a fresh /proc, an empty read-only /run, a read-only /sys and a /dev of five devices. The namespace's first process keeps its capabilities and runs the command as its child, with no capabilities, no_new_privs, a seccomp filter (only Unix and IP sockets, no io_uring) and a session of its own, so every process a command starts ends with it, and none can trace or read what runs it or outlive it. The PDF goes in through eve's `writeFiles` to one root-owned inbox path, after a sweep that ends any process outside the sandbox's PID namespace, and is sealed root's and read-only before a wrapped command copies it and checks its SHA-256. Files come back only through such a command (`core.readCommand`), which checks each path and reads it in the same command: no symlink along the path, a plain file with one link that the sandbox user owns, and no more than one byte past the size the listing gave. The listing holds every bundle entry to the same rule. `test/extract.test.ts` checks that `extract-steps.ts` has no other way in, and the stand-in sandbox fails a test on an unwrapped command or a read through the file API. The template's last step makes the harness and the sandbox user's home root-owned; the smoke run checks that nothing outside the working folders is writable or the sandbox user's, that no socket file answers and the network namespace has no socket but its own, and the command's mounts. The template build reads a 5 MiB file and a full batch back through eve's own transport, and checks that a command that stops its own process group still ends at its limit and leaves no process behind.
- The extractor template's `/etc/texmf/web2c/texmf.cnf` sets every TeX program's defaults: no shell escape, no first-line options, no reads or writes outside the working folder, no font generation. An environment variable of the same name overrides texmf.cnf, so the harness runs TeX with a fixed environment. The template's smoke run checks each limit against a control.
- Invisible characters, combining marks, look-alike letters and non-ASCII digits have each slipped past a check. Add cases to `test/security-verifier.test.ts` or `test/verifier-edges.test.ts` with any change to `sanitize`, `verify` or the script rules, and to `test/agent-checks.test.ts` for the extraction harness's agent-text rules.
- `validate.py` and `meaning.py` grade the paper's own PDF, `raw/paper.pdf`. A text layer the extraction made (an OCRed or glyph-repaired copy) is not graded, and a manifest that names one fails the run, so scanned papers and papers whose fonts need glyph labels fail until the verifier makes its own. The verifier reads `raw/paper.pdf` once and grades those bytes only when their SHA-256 is the one the server passed in `PAPER_PDF_SHA256`, the hash of the PDF it fetched; `paper-extract run` refuses to start without one. `test/verifier-own-pdf.test.ts` checks that the verifier's modules name no other PDF.
- An extraction's `validation_report.md` is published and some agent files it checks are not, so a line that may quote one is written only beside a failure (`report_guard.py`). `test/agent-text-route.test.ts` sends a sentinel through a real bundle.

**Parsing**

- LaTeXML floats can swallow whole sections, and papers keep prose inside SVG `foreignObject`. Under 97% text coverage the night moves to the next paper.
- TeX's extension font has no character map, so display operators arrive as ASCII letters (a ∑ as "X"). The converter maps them by font.

## Working here

```bash
npm ci --ignore-scripts
npm test
npm run typecheck   # tsx does not typecheck; run both
```

The offline guard binds only through `npm test`: a bare `node --test <file>` runs without it.

Node 24. Dependencies are pinned exactly. `npm test` does not run the Python converter; its smoke run happens when the extractor's template is built. `eval:root` and `eval:bench` call paid models; `eval:gate` calls none.
