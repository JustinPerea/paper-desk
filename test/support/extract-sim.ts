import { createHash } from "node:crypto";
import { linkSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import { defaultGitHubAuth, type GitHubInboundContext } from "eve/channels/github";
import { JUSTIN_GITHUB_ID } from "../../agent/lib/comment-gate";
import { credentials } from "../../agent/lib/github";
import { bundleListingCommand, INBOX_PDF, INBOX_SEAL, NETWORK_PROBE, NETWORK_PROBE_TEXT, readCommand, SWEEP_COMMAND, tailCommand, unprivilegedParts } from "../../agent/lib/extract-core";
import { extractPrompt } from "../../agent/lib/extract-flow";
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
/** validate.py's report when raw/paper.pdf does not hold the bytes PAPER_PDF_SHA256 names (paper_pdf.bound). */
export const reportNotGraded = (got: string, expected: string) =>
  `# Validation report\n\n**Verdict: FAIL** (failures: paper PDF)\n\n## Paper PDF\n\n- FAIL: raw/paper.pdf was not graded: its SHA-256 is ${got.slice(0, 16)}…, not the expected ${expected.slice(0, 16)}…\n`;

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
 * Programs a command sent outside unprivileged() runs, which it must name by absolute path: a bare name is looked up
 * on PATH. Every program the three such commands name today, and the interpreters.
 */
const PATH_PROGRAM =
  /(?<![\w./-])(node|python3?|bash|sh|env|timeout|unshare|setpriv|setsid|readlink|rm|chown|chmod|sleep|stat|sha256sum|mount|umount|mknod|ln|mkdir|grep|cat|tr|ls)(?=[\s;&|)]|$)/g;

/** The programs in PATH_PROGRAM that `text` names without a path (as a word, not after `/` or inside another word), each once, in order. */
export function barePrograms(text: string): string[] {
  return [...new Set([...text.matchAll(PATH_PROGRAM)].map((m) => m[1]!))];
}

/**
 * The extractor's sandbox without the harness: the extract command writes a synthetic bundle named after the PDF's
 * file stem (as the harness does), and the bundle listing, the reads and pdfinfo's page count are answered from the
 * file system, since this machine's find has no -printf. An unknown command fails the way it would in bash. A command
 * not sent through core.unprivileged(), or any use of the sandbox's file API to read, is a violation: it throws, and
 * dispose() fails the test. `commands` holds the shell text inside each command, `seconds` its time limit, `sent`
 * what arrived.
 */
export class FakeExtractSandbox {
  readonly root = mkdtempSync(join(tmpdir(), "paper-desk-extract-"));
  commands: string[] = [];
  seconds: number[] = [];
  sent: string[] = [];
  violations: string[] = [];
  envs: (Record<string, string> | undefined)[] = [];
  probes = 0;
  /** The PAPER_PDF_SHA256 each harness run was started with, in order. */
  runHashes: string[] = [];
  /** Runs right after the bundle listing, to change the files between the listing and the reads. */
  afterList?: (out: string) => void;
  /** Runs after every command, with its shell text, to change the working folder between commands. */
  afterRun?: (command: string) => void;
  /** What the server wrote to the inbox (core.INBOX_PDF), the one path outside the working folder it may write. */
  inbox?: Uint8Array;
  /** Every path the server wrote through writeFiles, in order. */
  written: string[] = [];
  /**
   * The full-capability commands that arrived (NETWORK_PROBE, core.SWEEP_COMMAND and core.INBOX_SEAL, the only three
   * allowed), in order. Each must start in /; one that names another working folder is a violation.
   */
  full: ("probe" | "sweep" | "seal")[] = [];
  /** The text the stand-in takes for each command sent outside unprivileged(); a test may replace one. */
  fullTexts = { probe: NETWORK_PROBE, sweep: SWEEP_COMMAND, seal: INBOX_SEAL };
  /** Replaces the sweep's exit status (1 is what it returns when a process is left). */
  sweepExit?: number;
  /** The session's network: open, the probe's fetch succeeds in the sandbox's own namespace (exit 3). */
  networkOpen = false;
  /** Replaces the probe's exit status: the wrapper's own (120, 121, 122, 124, 137) or node's (127 when it is missing). */
  probeExit?: number;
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
  /** Paths under out/ that the listing and the reads take as owned by another user; a test can't chown. */
  foreign = new Set<string>();
  /**
   * When set, the extract command makes extract/out/<stem> a symlink to this folder (under extract/) and writes the
   * bundle through it.
   */
  outLink?: string;
  /**
   * What the sandbox file API would serve for a path, for a test that makes it differ from what the commands see.
   * Undefined falls back to the file system.
   */
  fileApi?: (path: string) => Uint8Array | undefined;
  /** Every file a read command read, in order, and how many of its bytes went out. */
  reads: { path: string; bytes: number }[] = [];
  /** What the extract command writes to extract/run.log. */
  runLog: (stem: string) => string = (stem) => `run ${stem}: done\n`;
  /** Files the extract command writes beside out/, in the paper's folder (agent/, work/, raw/), as the harness keeps them. */
  beside: (stem: string) => Record<string, string | Uint8Array> = () => ({});

  private at(path: string): string {
    if (path.startsWith("/")) throw new Error(`the extractor's steps use relative paths: ${path}`);
    return join(this.root, path);
  }

  /**
   * eve's writeFiles writes with the sandbox's full capabilities, so the steps may write only the inbox, which no
   * command can write. A write anywhere else is a violation; it still lands, following any symlink, as eve's would.
   */
  async writeFiles({ files }: { files: readonly { path: string; content: Uint8Array }[] }): Promise<void> {
    for (const f of files) {
      this.written.push(f.path);
      if (f.path === INBOX_PDF) {
        this.inbox = Uint8Array.from(f.content);
        continue;
      }
      this.violations.push(`writeFiles outside the inbox: ${f.path}`);
      mkdirSync(dirname(this.at(f.path)), { recursive: true });
      writeFileSync(this.at(f.path), f.content);
    }
  }

  /** A file as the test sees it on this machine, not through the sandbox. */
  peek(path: string): Uint8Array {
    return readFileSync(this.at(path));
  }

  /** The file as a stream, as eve's readFile gives it, from the file API's own view. The steps must not call it. */
  async readFile({ path }: { path: string }): Promise<ReadableStream<Uint8Array> | null> {
    this.violations.push(`readFile ${path}`);
    let bytes: Uint8Array;
    try {
      bytes = this.fileApi?.(path) ?? readFileSync(this.at(path));
    } catch {
      return null;
    }
    return new ReadableStream({
      start: (c) => {
        c.enqueue(bytes);
        c.close();
      },
    });
  }

  async readBinaryFile({ path }: { path: string }): Promise<Uint8Array | null> {
    this.violations.push(`readBinaryFile ${path}`);
    try {
      return this.fileApi?.(path) ?? readFileSync(this.at(path));
    } catch {
      return null;
    }
  }

  async run(args: { command: string; env?: Record<string, string>; workingDirectory?: string }): Promise<{ exitCode: number; stdout: string; stderr: string }> {
    const result = await this.runOne(args);
    this.afterRun?.(unprivilegedParts(args.command)?.text ?? "");
    return result;
  }

  private async runOne({ command: sent, env, workingDirectory }: { command: string; env?: Record<string, string>; workingDirectory?: string }): Promise<{ exitCode: number; stdout: string; stderr: string }> {
    const done = (exitCode: number, stdout = "", stderr = "") => ({ exitCode, stdout: this.stdoutWithoutFinalNewline ? stdout.replace(/\n$/, "") : stdout, stderr });
    this.sent.push(sent);
    // the three commands the server runs with full capabilities, from /: the probe sees the session's network, the
    // sweep removes the inbox's file, the seal needs one
    const { probe, sweep, seal } = this.fullTexts;
    if ((sent === probe || sent === sweep || sent === seal) && unprivilegedParts(sent) === null) {
      if (workingDirectory !== "/") this.violations.push(`a command outside unprivileged() started outside /: ${workingDirectory ?? "the default working folder"}`);
      const bare = barePrograms(sent);
      if (bare.length > 0) this.violations.push(`a command outside unprivileged() names a program without its path: ${bare.join(", ")}`);
      // a command in a network namespace of its own sees only its own loopback, whatever the session's policy
      if (/\/usr\/bin\/unshare (?:--[\w-]+ )*--net /.test(sent)) this.violations.push("a command outside unprivileged() in a network namespace of its own");
    }
    if (sent === probe && unprivilegedParts(sent) === null) {
      this.full.push("probe");
      this.probes++;
      return done(this.probeExit ?? (this.networkOpen ? 3 : 0));
    }
    if (sent === sweep) {
      this.full.push("sweep");
      this.inbox = undefined;
      return done(this.sweepExit ?? 0, this.sweepExit ? "processes outside the sandbox's PID namespace remain: 41\n" : "");
    }
    if (sent === seal) {
      this.full.push("seal");
      return done(this.inbox === undefined ? 1 : 0);
    }
    const parts = unprivilegedParts(sent);
    if (parts === null) {
      this.violations.push(`not sent through unprivileged(): ${sent}`);
      throw new Error(`not sent through unprivileged(): ${sent}`);
    }
    const command = parts.text;
    if (command === NETWORK_PROBE_TEXT) {
      // a wrapped command has a network namespace of its own with no network, whatever the session's policy: its
      // fetch fails, so the probe passes and tells nothing about the session
      this.violations.push("the network probe inside unprivileged(), in a network namespace of its own");
      return done(0);
    }
    this.commands.push(command);
    this.seconds.push(parts.seconds);
    this.envs.push(env);
    // The sandbox user owns what it wrote, unless the test says otherwise.
    const own = (st: { uid: number }, rel: string) => st.uid === process.getuid!() && !this.foreign.has(rel);
    // as realpath -e and pwd -P compare them: the path resolves to itself, no symlink along it
    const real = (path: string) => {
      try {
        return realpathSync(this.at(path)) === join(realpathSync(this.root), path);
      } catch {
        return false;
      }
    };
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
    // core.stageCommand: a fresh working folder, the inbox's PDF copied in as the sandbox user, its SHA-256 checked
    const stage = /^rm -rf extract && mkdir -p extract && cp -- (\S+) extract\/(\S+)\.pdf && h=\$\(sha256sum < extract\/\2\.pdf\) && test "\$h" = "([0-9a-f]{64})  -" \|\| exit 4$/.exec(command);
    if (stage) {
      rmSync(this.at("extract"), { recursive: true, force: true });
      mkdirSync(this.at("extract"), { recursive: true });
      if (stage[1] !== INBOX_PDF || this.inbox === undefined) return done(4, "", `cp: cannot stat '${stage[1]}': No such file or directory\n`);
      writeFileSync(this.at(`extract/${stage[2]}.pdf`), this.inbox);
      return done(createHash("sha256").update(this.inbox).digest("hex") === stage[3] ? 0 : 4);
    }
    const info = /^set -o pipefail; timeout -k 5 60 pdfinfo extract\/(\S+)\.pdf 2>\/dev\/null \| grep '\^Pages:' \| head -c 256$/.exec(command);
    if (info) {
      readFileSync(this.at(`extract/${info[1]}.pdf`));
      return this.pages === null ? done(1) : done(0, `Pages:           ${this.pages}\n`);
    }
    const run = /^PAPER_PDF_SHA256=([0-9a-f]{64}) timeout -k 30 600 \/opt\/paper-extract\/venv\/bin\/paper-extract run extract\/(\S+)\.pdf --route pdf --out extract\/out > extract\/run\.log 2>&1$/.exec(command);
    if (run) {
      const stem = run[2]!;
      this.runHashes.push(run[1]!);
      // as validate.py does: raw/paper.pdf (here the PDF in extract/) is graded only when it holds the bytes the hash
      // names; otherwise the report holds that one failure and the run exits 1
      const staged = createHash("sha256").update(readFileSync(this.at(`extract/${stem}.pdf`))).digest("hex");
      if (run[1] !== staged) {
        writeFileSync(this.at("extract/run.log"), this.runLog(stem));
        const out = this.at(`extract/out/${stem}/out`);
        mkdirSync(out, { recursive: true });
        writeFileSync(join(out, "validation_report.md"), reportNotGraded(staged, run[1]!));
        return done(this.harnessExit ?? 1);
      }
      writeFileSync(this.at("extract/run.log"), this.runLog(stem));
      if (this.outLink) {
        mkdirSync(this.at(`extract/${this.outLink}`), { recursive: true });
        mkdirSync(this.at("extract/out"), { recursive: true });
        symlinkSync(this.at(`extract/${this.outLink}`), this.at(`extract/out/${stem}`));
      }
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
    if (command === tailCommand()) {
      const st = lstatSync(this.at("extract/run.log"));
      return st.isFile() && st.nlink === 1 ? done(0, readFileSync(this.at("extract/run.log"), "utf8").slice(-1000)) : done(1);
    }
    const reads = [...command.matchAll(/head -c (\d+) -- '([^']*)' \| base64 -w0/g)].map((m) => ({ path: m[2]!, max: Number(m[1]) - 1 }));
    if (reads.length > 0) {
      if (command !== readCommand(reads)) return done(127, "", `unexpected command: ${command}`);
      let out = "";
      for (const { path, max } of reads) {
        const rel = /^extract\/out\/[^/]+\/out\/(.+)$/.exec(path)?.[1] ?? path;
        let st;
        try {
          st = lstatSync(this.at(path));
        } catch {
          return done(3, out);
        }
        if (!real(path) || !st.isFile() || st.nlink !== 1 || !own(st, rel)) return done(3, out);
        const bytes = readFileSync(this.at(path)).subarray(0, max + 1);
        this.reads.push({ path, bytes: bytes.length });
        out += `b ${Buffer.from(bytes).toString("base64")}\n`;
      }
      return done(0, out);
    }
    const find = /^test "\$\(realpath -e -- '(extract\/out\/[^']+\/out)'\)" = /.exec(command);
    if (find) {
      if (command !== bundleListingCommand(find[1]!)) return done(127, "", `unexpected command: ${command}`);
      if (!real(find[1]!)) return done(3);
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

  /** Removes the files, then fails the test if a command arrived unwrapped or the file API was used to read. */
  dispose(): void {
    rmSync(this.root, { recursive: true, force: true });
    if (this.violations.length > 0) throw new Error(`the stand-in sandbox was used outside unprivileged(): ${this.violations.join("; ")}`);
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
