import { createHash } from "node:crypto";
import { linkSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { defaultGitHubAuth, type GitHubInboundContext } from "eve/channels/github";
import { JUSTIN_GITHUB_ID } from "../../agent/lib/comment-gate";
import { credentials } from "../../agent/lib/github";
import { extractPrompt } from "../../agent/lib/extract-flow";
import { NETWORK_PROBE } from "../../agent/lib/video-config";
import extractPdf from "../../agent/subagents/extractor/tools/extract_pdf";
import extractPaper from "../../agent/tools/extract_paper";
import { FakeGitHub } from "./fake-github";

/**
 * Runs extract_paper on this machine with every outside call replaced: arXiv serves the CC BY fixture 2611.33791's abs
 * page and a small stand-in PDF, GitHub is FakeGitHub, and the extractor's turn calls the real extract_pdf tool, as
 * Haiku would, against a FakeExtractSandbox. The workflow and step directives are plain strings outside eve, so the
 * tool bodies run as ordinary functions.
 */
export const ID = "2611.33791v1";
const FIXTURES = new URL("../fixtures/", import.meta.url);
export const ABS_HTML = readFileSync(new URL("abs-2611.33791.html", FIXTURES), "utf8");
export const FAKE_PDF = new TextEncoder().encode("%PDF-1.7\n% a stand-in for 2611.33791v1\n%%EOF\n");
export const sha256 = (b: Uint8Array) => createHash("sha256").update(b).digest("hex");

/**
 * The auth eve's GitHub channel builds for Justin's comment on a PR the bot opened. eve gives the extractor's session
 * the root's current auth, so extract_pdf's own check sees the same caller.
 */
export const JUSTIN_AUTH = defaultGitHubAuth({
  sender: { id: JUSTIN_GITHUB_ID, login: "JustinPerea", type: "User" },
  conversation: { kind: "pull_request", issueNumber: 24, pullRequestNumber: 24 },
  delivery: { id: "delivery-1" },
  github: { installationId: 1 },
  repository: { fullName: "JustinPerea/paper-desk", id: 1, owner: "JustinPerea", name: "paper-desk" },
} as unknown as GitHubInboundContext);

const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const REPORT_PASS = "# Validation report\n\n**Verdict: PASS**\n\n- Exact 8-gram coverage (strictest view): **99.75%**\n- Accounted for: **100.00%**\n";

/** The files the harness's PDF route leaves in out/, small: text, data, an empty table part and two PNG crops. */
export function syntheticBundle(stem: string): Record<string, string | Uint8Array> {
  return {
    "paper.md": "# A synthetic paper\n\nSome text.\n",
    "paper.slim.md": "# A synthetic paper\n\n[part sec01]\n",
    "index.json": JSON.stringify({ arxiv_id: stem, tokenizer: "o200k_base", files: {} }),
    "equations.json": "[]\n",
    "references.json": "[]\n",
    "validation_report.md": REPORT_PASS,
    "parts/sec01.md": "Some text.\n",
    "parts/table04.md": "```text\n\n```\n",
    "tables/table01.csv": "a,b\n1,2\n",
    "figures/figure1.png": PNG,
    "equations/eq1.png": PNG,
  };
}

/** listing.py's rules (agent/subagents/extractor/sandbox/workspace/paper_jail/listing.py), on this machine's files. */
const LIST_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
function jailListing(base: string): { ok: true; entries: { path: string; type: "d" | "f"; bytes: number }[] } | { ok: false; refused: string } {
  const entries: { path: string; type: "d" | "f"; bytes: number }[] = [];
  const walk = (dir: string, rel: string, depth: number) => {
    for (const name of readdirSync(dir).sort()) {
      const path = rel ? `${rel}/${name}` : name;
      if (!LIST_NAME.test(name) || name.includes("..")) throw new Error(`${JSON.stringify(path)}: name outside the allowed pattern`);
      if (entries.length >= 2000) throw new Error("more than 2000 entries");
      const st = lstatSync(join(dir, name));
      if (st.isDirectory()) {
        if (depth + 1 >= 4) throw new Error(`${path}: deeper than 4 levels`);
        entries.push({ path, type: "d", bytes: 0 });
        walk(join(dir, name), path, depth + 1);
      } else if (!st.isFile()) throw new Error(`${path}: not a regular file`);
      else if (st.nlink !== 1) throw new Error(`${path}: ${st.nlink} links`);
      else entries.push({ path, type: "f", bytes: st.size });
    }
  };
  try {
    if (!lstatSync(base).isDirectory()) throw new Error(".: not a folder");
    walk(base, "", 0);
  } catch (e) {
    return { ok: false, refused: (e as Error).message };
  }
  return { ok: true, entries: entries.sort((x, y) => (x.path < y.path ? -1 : x.path > y.path ? 1 : 0)) };
}

const JAIL = "/opt/paper-extract/jail/paper-jail";
const re = (s: string) => s.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&");

/**
 * The extractor's sandbox without the harness or the jail: paper-jail's steps act on this machine's files. `run` writes
 * a synthetic bundle named after the PDF's file stem into out/ (as the harness does), and the validate stage's report,
 * verdict and file hashes into check/ (as paper-jail's validate stage and seal.py do); `list` answers with listing.py's
 * JSON. Anything else fails the way an unknown command would.
 */
export class FakeExtractSandbox {
  readonly root = mkdtempSync(join(tmpdir(), "paper-desk-extract-"));
  commands: string[] = [];
  envs: (Record<string, string> | undefined)[] = [];
  probes = 0;
  /** Runs right after the out/ listing, to change the files between the listing and the reads. */
  afterList?: (out: string) => void;
  networkOpen = false;
  /** The page count pdfinfo reports for the PDF; null makes pdfinfo fail, as it does on a file it can't read. */
  pages: number | null = 30;
  /** Replaces the harness command's exit status (124 is what timeout returns when it stopped the run). */
  harnessExit?: number;
  /**
   * The files a run leaves: every one goes into out/, except validation_report.md, which the validate stage writes into
   * check/. A symlink is written for a value of { symlink: target }.
   */
  bundle: (stem: string) => Record<string, string | Uint8Array | { symlink: string }> = syntheticBundle;
  /** Files written into out/ under exactly these names, after the bundle (a report there, a hard link with { link: name }). */
  outExtra: (stem: string) => Record<string, string | { link: string }> = () => ({});
  /** Files the extract command writes beside out/, in the paper's folder (agent/, work/, raw/), as the harness keeps them. */
  beside: (stem: string) => Record<string, string | Uint8Array> = () => ({});
  /** Changes the hash manifest the validate stage writes; return a string to write that instead, null to write none. */
  manifest: (m: Record<string, unknown>) => Record<string, unknown> | string | null = (m) => m;

  private at(path: string): string {
    if (path.startsWith("/")) throw new Error(`the extractor's steps use relative paths: ${path}`);
    return join(this.root, path);
  }

  async writeFiles({ files }: { files: readonly { path: string; content: Uint8Array }[] }): Promise<void> {
    for (const f of files) {
      mkdirSync(dirname(this.at(f.path)), { recursive: true });
      writeFileSync(this.at(f.path), f.content);
    }
  }

  /** The file as a stream of 64 KiB chunks, as eve's readFile gives it; null when missing. */
  async readFile({ path }: { path: string }): Promise<ReadableStream<Uint8Array> | null> {
    let bytes: Uint8Array;
    try {
      bytes = readFileSync(this.at(path));
    } catch {
      return null;
    }
    let at = 0;
    this.streamed.push(path);
    return new ReadableStream({
      pull: (c) => {
        if (at >= bytes.length) return c.close();
        c.enqueue(bytes.subarray(at, at + 65536));
        at += 65536;
        this.chunksRead++;
      },
    });
  }
  streamed: string[] = [];
  chunksRead = 0;

  async readBinaryFile({ path }: { path: string }): Promise<Uint8Array | null> {
    try {
      return readFileSync(this.at(path));
    } catch {
      return null;
    }
  }

  private staged(id: string): string | null {
    const p = this.at(`extract/out/${id}`);
    try {
      return lstatSync(join(p, "raw")).isDirectory() ? p : null;
    } catch {
      return null;
    }
  }

  /** What `paper-jail run <id> pdf` leaves: the bundle in out/, then the validate stage's three files in check/. */
  private runHarness(stem: string, P: string): number {
    writeFileSync(this.at("extract/run.log"), `run ${stem}: done\n`);
    for (const [rel, content] of Object.entries(this.beside(stem))) {
      mkdirSync(dirname(join(P, rel)), { recursive: true });
      writeFileSync(join(P, rel), content);
    }
    const out = join(P, "out");
    const check = join(P, "check");
    const files = this.bundle(stem);
    let report: string | null = null;
    for (const [rel, content] of Object.entries(files)) {
      if (rel === "validation_report.md") {
        report = String(content);
        continue;
      }
      mkdirSync(dirname(join(out, rel)), { recursive: true });
      if (typeof content === "object" && "symlink" in content) symlinkSync(content.symlink, join(out, rel));
      else writeFileSync(join(out, rel), content);
    }
    for (const [rel, content] of Object.entries(this.outExtra(stem))) {
      mkdirSync(dirname(join(out, rel)), { recursive: true });
      if (typeof content === "object") linkSync(join(out, content.link), join(out, rel));
      else writeFileSync(join(out, rel), content);
    }
    const verdict = report === null ? null : /Verdict: (\w+)/.exec(report)?.[1] ?? "MISSING";
    if (report !== null) {
      writeFileSync(join(check, "validation_report.md"), report);
      writeFileSync(join(check, "verdict.json"), JSON.stringify({ verdict, checks: [] }));
    }
    // seal.py: every file under out/ by listing.py's rules, and the two files of check/
    const listed = jailListing(out);
    const hash = (f: string) => {
      const b = readFileSync(f);
      return { bytes: b.length, sha256: sha256(b) };
    };
    let m: Record<string, unknown>;
    if (!listed.ok) m = { ok: false, refused: listed.refused };
    else if (report === null) m = { ok: false, refused: "check/verdict.json is missing" };
    else
      m = {
        ok: true,
        out: Object.fromEntries(listed.entries.filter((e) => e.type === "f").map((e) => [e.path, hash(join(out, e.path))])),
        check: { "validation_report.md": hash(join(check, "validation_report.md")), "verdict.json": hash(join(check, "verdict.json")) },
      };
    const written = this.manifest(m);
    if (written !== null) writeFileSync(join(check, "bundle-hashes.json"), typeof written === "string" ? written : JSON.stringify(written));
    return this.harnessExit ?? (verdict === "PASS" && listed.ok ? 0 : 1);
  }

  async run({ command, env }: { command: string; env?: Record<string, string> }): Promise<{ exitCode: number; stdout: string; stderr: string }> {
    const done = (exitCode: number, stdout = "", stderr = "") => ({ exitCode, stdout, stderr });
    if (command === NETWORK_PROBE) {
      this.probes++;
      return done(this.networkOpen ? 3 : 0);
    }
    this.commands.push(command);
    this.envs.push(env);
    if (command === `${JAIL} reset`) {
      rmSync(this.at("extract"), { recursive: true, force: true });
      mkdirSync(this.at("extract"), { recursive: true });
      return done(0);
    }
    const stage = new RegExp(`^${re(JAIL)} stage (\\S+)$`).exec(command);
    if (stage) {
      const id = stage[1]!;
      const P = this.at(`extract/out/${id}`);
      let pdf: Buffer;
      try {
        pdf = readFileSync(this.at(`extract/${id}.pdf`));
      } catch {
        return done(1, "", `paper-jail: no PDF at extract/${id}.pdf`);
      }
      if (this.staged(id)) return done(1, "", `paper-jail: ${id} is already staged`);
      for (const d of ["raw", "agent", "work", "out", "build", "check", "cache"]) mkdirSync(join(P, d), { recursive: true });
      writeFileSync(join(P, "raw/paper.pdf"), pdf);
      writeFileSync(join(P, "raw/metadata.json"), "");
      return done(0);
    }
    const info = new RegExp(`^set -o pipefail; timeout -k 5 60 ${re(JAIL)} pages (\\S+) 2>/dev/null \\| grep '\\^Pages:' \\| head -c 256$`).exec(command);
    if (info) {
      if (!this.staged(info[1]!)) return done(1);
      return this.pages === null ? done(1) : done(0, `Pages:           ${this.pages}\n`);
    }
    const run = new RegExp(`^timeout -k 30 600 ${re(JAIL)} run (\\S+) pdf > extract/run\\.log 2>&1$`).exec(command);
    if (run) {
      const P = this.staged(run[1]!);
      return P ? done(this.runHarness(run[1]!, P)) : done(1);
    }
    const tail = /^tail -c (\d+) extract\/run\.log$/.exec(command);
    if (tail) return done(0, readFileSync(this.at("extract/run.log"), "utf8").slice(-Number(tail[1])));
    const list = new RegExp(`^set -o pipefail; ${re(JAIL)} list (\\S+) (out|check) \\| head -c (\\d+)$`).exec(command);
    if (list) {
      const P = this.staged(list[1]!);
      if (!P) return done(1, "", "paper-jail: not staged");
      const listed = jailListing(join(P, list[2]!));
      if (list[2] === "out") this.afterList?.(join(P, "out"));
      // head -c cuts the listing; listing.py then dies of SIGPIPE, and pipefail reports it
      const text = `${JSON.stringify(listed)}\n`;
      const max = Number(list[3]);
      if (text.length > max) return done(141, text.slice(0, max));
      return done(listed.ok ? 0 : 1, text);
    }
    return done(127, "", `unexpected command: ${command}`);
  }

  dispose(): void {
    rmSync(this.root, { recursive: true, force: true });
  }
}

type Turn = (message: string) => Promise<unknown>;

interface FakeArxiv {
  arxivId?: string;
  /** The abs page arXiv serves for the id. */
  absHtml?: string;
  /** Replaces arXiv's answer for the abs page (a redirect, an error); it may throw, as fetch does on a network error. */
  abs?: (url: string) => Response;
  /** arXiv's answer to the n-th PDF request (0 is the root's gate, 1 the extractor's stage step). */
  pdf?: (n: number, url: string) => Response;
  /** Other ids arXiv serves, with the same abs page and PDF, for a turn that asks for another paper. */
  alsoServes?: string[];
}

/**
 * Runs fn with fetch answered by FakeGitHub and a fake arXiv, and a fixed installation token. Every URL fetched is
 * pushed to `fetched`. Restores both afterwards.
 */
export async function withFakeFetch<T>(github: FakeGitHub, arxiv: FakeArxiv, fn: () => Promise<T>, fetched: string[] = []): Promise<T> {
  const id = arxiv.arxivId ?? ID;
  let pdfRequests = 0;
  const realFetch = globalThis.fetch;
  const realToken = credentials.installationToken;
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input instanceof Request ? input.url : input);
    fetched.push(url);
    if (url.startsWith("https://api.github.com/")) {
      const r = github.handle(init?.method ?? "GET", url, init?.body ? JSON.parse(String(init.body)) : undefined);
      return new Response(r.json === undefined ? null : JSON.stringify(r.json), { status: r.status });
    }
    const served = [id, ...(arxiv.alsoServes ?? [])];
    if (served.some((s) => url === `https://arxiv.org/abs/${s}`)) return arxiv.abs ? arxiv.abs(url) : new Response(arxiv.absHtml ?? ABS_HTML);
    if (url.startsWith("https://arxiv.org/pdf/")) {
      const n = pdfRequests++;
      if (arxiv.pdf) return arxiv.pdf(n, url);
      return served.some((s) => url === `https://arxiv.org/pdf/${s}`) ? new Response(FAKE_PDF) : new Response("", { status: 404 });
    }
    return new Response("", { status: 404 });
  }) as typeof fetch;
  (credentials as { installationToken: unknown }).installationToken = async () => "fake-installation-token";
  try {
    return await fn();
  } finally {
    globalThis.fetch = realFetch;
    (credentials as { installationToken: unknown }).installationToken = realToken;
  }
}

export interface ExtractSimOptions extends FakeArxiv {
  sandbox: FakeExtractSandbox;
  github?: FakeGitHub;
  auth?: unknown;
  /** Replaces the extractor's turn, to test what extract_paper does with a bad answer or an abort during the turn. */
  extractor?: (real: Turn, abort: AbortController) => Turn;
}

/** Runs extract_paper once. Returns its result, the fake repo, the extractor's messages and every URL fetched. */
export async function runExtract(opts: ExtractSimOptions) {
  const github = opts.github ?? new FakeGitHub({ "README.md": "paper-desk\n" });
  const id = opts.arxivId ?? ID;
  const auth = opts.auth ?? JUSTIN_AUTH;
  const abort = new AbortController();
  const turns: string[] = [];
  const fetched: string[] = [];

  const realTurn: Turn = async (message) => {
    const m = /Call extract_pdf with arxiv_id "([^"]+)"/.exec(message);
    if (!m) throw new Error("extractor message names no arxiv_id");
    const extractorCtx = { session: { auth: { current: auth } }, abortSignal: abort.signal, getSandbox: async () => opts.sandbox };
    return (extractPdf as any).execute({ arxiv_id: m[1] }, extractorCtx);
  };
  const turn = opts.extractor ? opts.extractor(realTurn, abort) : realTurn;
  const ctx = {
    session: { auth: { current: auth } },
    abortSignal: abort.signal,
    agent: (name: string) => ({
      send: async (message: string) => ({
        result: async () => {
          if (name !== "extractor") throw new Error(`extract_paper called the ${name} agent`);
          turns.push(message);
          return { status: "completed", data: await turn(message) };
        },
      }),
    }),
  };

  const result = await withFakeFetch(github, opts, () => (extractPaper as any).execute({ arxiv_id: id }, ctx) as Promise<{ pr: number | null; url: string | null; summary: string }>, fetched);
  return { result, github, turns, fetched, expectedPrompt: extractPrompt(id) };
}
