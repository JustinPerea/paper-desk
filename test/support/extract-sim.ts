import { createHash } from "node:crypto";
import { linkSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import { defaultGitHubAuth, type GitHubInboundContext } from "eve/channels/github";
import { JUSTIN_GITHUB_ID } from "../../agent/lib/comment-gate";
import { credentials } from "../../agent/lib/github";
import { listingCommand, reportCheckCommand, unprivilegedText } from "../../agent/lib/extract-core";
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
export const REPORT_PASS = "# Validation report\n\n**Verdict: PASS**\n\n- Exact 8-gram coverage (strictest view): **99.75%**\n- Accounted for: **100.00%**\n";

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

/**
 * The extractor's sandbox without the harness: the extract command writes a synthetic bundle named after the PDF's
 * file stem (as the harness does), and the bundle listing and pdfinfo's page count are answered from the file system,
 * since this machine's find has no -printf. Anything else fails the way an unknown command would, and so does a
 * command not sent through core.unprivileged(): `commands` holds the shell text inside each one, `sent` what arrived.
 */
export class FakeExtractSandbox {
  readonly root = mkdtempSync(join(tmpdir(), "paper-desk-extract-"));
  commands: string[] = [];
  sent: string[] = [];
  envs: (Record<string, string> | undefined)[] = [];
  probes = 0;
  /** Runs right after the bundle listing, to change the files between the listing and the reads. */
  afterList?: (out: string) => void;
  networkOpen = false;
  /** The page count pdfinfo reports for the PDF; null makes pdfinfo fail, as it does on a file it can't read. */
  pages: number | null = 30;
  /** Replaces the harness command's exit status (124 is what timeout returns when it stopped the run). */
  harnessExit?: number;
  /** Drops one final newline from every command's stdout, for a transport that doesn't keep it. */
  stdoutWithoutFinalNewline = false;
  /**
   * Changes the bundle the extract command writes. A value of { symlink: target } writes a symlink; { hardlink: path }
   * a second link to that file (a path in the sandbox, from its working folder).
   */
  bundle: (stem: string) => Record<string, string | Uint8Array | { symlink: string } | { hardlink: string }> = syntheticBundle;
  /** Paths under out/ that the listing and the report check take as owned by another user; a test can't chown. */
  foreign = new Set<string>();
  /** Files the extract command writes beside out/, in the paper's folder (agent/, work/, raw/), as the harness keeps them. */
  beside: (stem: string) => Record<string, string | Uint8Array> = () => ({});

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

  async run({ command: sent, env }: { command: string; env?: Record<string, string> }): Promise<{ exitCode: number; stdout: string; stderr: string }> {
    const done = (exitCode: number, stdout = "", stderr = "") => ({ exitCode, stdout: this.stdoutWithoutFinalNewline ? stdout.replace(/\n$/, "") : stdout, stderr });
    this.sent.push(sent);
    const command = unprivilegedText(sent);
    if (command === null) return done(127, "", `not sent through unprivileged(): ${sent}`);
    if (command === NETWORK_PROBE) {
      this.probes++;
      return done(this.networkOpen ? 3 : 0);
    }
    this.commands.push(command);
    this.envs.push(env);
    const clear = /^rm -f (extract\/out\/\S+\/out\/validation_report\.md)$/.exec(command);
    if (clear) {
      rmSync(this.at(clear[1]!), { force: true });
      return done(0);
    }
    if (command === "rm -rf extract && mkdir -p extract") {
      rmSync(this.at("extract"), { recursive: true, force: true });
      mkdirSync(this.at("extract"), { recursive: true });
      return done(0);
    }
    const info = /^set -o pipefail; timeout -k 5 60 pdfinfo extract\/(\S+)\.pdf 2>\/dev\/null \| grep '\^Pages:' \| head -c 256$/.exec(command);
    if (info) {
      readFileSync(this.at(`extract/${info[1]}.pdf`));
      return this.pages === null ? done(1) : done(0, `Pages:           ${this.pages}\n`);
    }
    const run = /^timeout -k 30 600 \/opt\/paper-extract\/venv\/bin\/paper-extract run extract\/(\S+)\.pdf --route pdf --out extract\/out > extract\/run\.log 2>&1$/.exec(command);
    if (run) {
      const stem = run[1]!;
      readFileSync(this.at(`extract/${stem}.pdf`));
      writeFileSync(this.at("extract/run.log"), `run ${stem}: done\n`);
      const out = this.at(`extract/out/${stem}/out`);
      for (const [rel, content] of Object.entries(this.beside(stem))) {
        mkdirSync(dirname(join(out, "..", rel)), { recursive: true });
        writeFileSync(join(out, "..", rel), content);
      }
      for (const [rel, content] of Object.entries(this.bundle(stem))) {
        mkdirSync(dirname(join(out, rel)), { recursive: true });
        if (typeof content === "object" && "symlink" in content) symlinkSync(content.symlink, join(out, rel));
        else if (typeof content === "object" && "hardlink" in content) linkSync(this.at(content.hardlink), join(out, rel));
        else writeFileSync(join(out, rel), content);
      }
      return done(this.harnessExit ?? (/Verdict: PASS/.test(String(this.bundle(stem)["validation_report.md"] ?? "")) ? 0 : 1));
    }
    const tail = /^tail -c (\d+) extract\/run\.log$/.exec(command);
    if (tail) return done(0, readFileSync(this.at("extract/run.log"), "utf8").slice(-Number(tail[1])));
    // The sandbox user owns what it wrote, unless the test says otherwise.
    const own = (st: { uid: number }, rel: string) => st.uid === process.getuid!() && !this.foreign.has(rel);
    const check = /^find (extract\/out\/(\S+)\/out)\/validation_report\.md -maxdepth 0 /.exec(command);
    if (check) {
      if (command !== reportCheckCommand(check[2]!)) return done(127, "", `unexpected command: ${command}`);
      const path = `${check[1]}/validation_report.md`;
      let st;
      try {
        st = lstatSync(this.at(path));
      } catch {
        return done(1, "", `find: '${path}': No such file or directory`);
      }
      return done(0, st.isFile() && st.nlink === 1 && own(st, "validation_report.md") ? `${path}\n` : "");
    }
    const find = /^set -o pipefail; find (extract\/out\/\S+\/out) -mindepth 1 /.exec(command);
    if (find) {
      if (command !== listingCommand(find[1]!)) return done(127, "", `unexpected command: ${command}`);
      const base = this.at(find[1]!);
      const lines: string[] = [];
      // as find does: a folder the sandbox user owns is d, a plain file with one link that it owns is f, anything else x
      const walk = (dir: string) => {
        for (const name of readdirSync(dir).sort()) {
          const full = join(dir, name);
          const st = lstatSync(full);
          const rel = relative(base, full);
          if (st.isDirectory()) {
            lines.push(own(st, rel) ? `d\t0\t${rel}` : `x\t0\t${rel}`);
            walk(full);
          } else lines.push(st.isFile() && st.nlink === 1 && own(st, rel) ? `f\t${st.size}\t${rel}` : `x\t0\t${rel}`);
        }
      };
      try {
        walk(base);
      } catch {
        return done(1, "", "find: no such directory");
      }
      this.afterList?.(base);
      // head -c cuts the listing; find then dies of SIGPIPE, and pipefail reports it
      const listing = lines.map((l) => `${l}\n`).join("");
      const max = Number(/ \| head -c (\d+)$/.exec(command)![1]);
      return listing.length > max ? done(141, listing.slice(0, max)) : done(0, listing);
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
