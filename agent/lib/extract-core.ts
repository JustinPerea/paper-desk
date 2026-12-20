import { cleanText, LIMITS } from "../../lib/sanitize";

/**
 * The rules of a paper extraction, as plain functions: which licences allow it, which files a bundle may hold, how the
 * harness's report is read, how the root checks a bundle's tree, and the attribution file. No I/O, so the tests run
 * them directly. Only step bodies import this module.
 */

/**
 * A versioned arXiv id. The abs page, the PDF and the bundle's folder all use this exact string. Versions start at 1
 * and have no leading zero, so one paper has one spelling.
 */
export const ARXIV_VERSIONED_ID = /^\d{4}\.\d{4,5}v[1-9]\d*$/;

/** The harness as installed in the extractor's sandbox. sandbox.ts holds the same literals; a test keeps them equal. */
export const PAPER_EXTRACT_BIN = "/opt/paper-extract/venv/bin/paper-extract";
export const EXTRACT_ENV = { TIKTOKEN_CACHE_DIR: "/opt/paper-extract/tiktoken" };
export const HARNESS = { name: "paper-extract", commit: "2428939" } as const;

/**
 * How every command the extractor's server runs in the sandbox starts. The bash eve starts first turns user namespaces
 * off for the whole sandbox (USERNS_OFF; the command does not run if that write fails) and closes every file
 * descriptor above 2. Then timeout holds the command to its limit and kills what is left 5 s after it. unshare gives it
 * PID, mount, network and IPC namespaces of its own. The namespace's first process, a bash that keeps the sandbox's
 * capabilities, sets up its view as root (NAMESPACE_SETUP): a fresh /proc that shows only this namespace, an empty
 * read-only folder at /run, a fresh read-only /sys, and a read-only /dev that holds only null, zero, full, random,
 * urandom, the fd links and an empty /dev/shm of its own (`mount -n` writes nothing outside the namespace). The command
 * does not run if any step fails (exit 121), or if the seccomp filter is not root's plain 0644 file with its pinned
 * SHA-256 (exit 122). That bash then runs the command as its child (DROP) and stays the namespace's first process, in
 * timeout's process group: setpriv takes away every capability and any way to gain one later (no_new_privs, an empty
 * bounding set) and loads the filter, which every later process inherits; setsid puts the command's bash in a session
 * and process group of its own, so no signal it sends to its group reaches timeout, unshare or that first bash, and it
 * can't trace that bash, read it or outlive it. The trailing `exit` keeps bash from exec'ing setpriv in its own place. When the command ends, the first bash exits, and
 * every process the command started ends with the namespace, one in a session of its own included, before the next
 * command runs. The network namespace has only its own loopback. The command text is the inner bash's first argument,
 * one word, never parsed by the bash that sets up the view. sandbox.ts holds the same literals; a test keeps them equal.
 */
export const USERNS_OFF = "printf 0 > /proc/sys/user/max_user_namespaces || exit 120";
export const CLOSE_FDS = 'for f in /proc/$$/fd/*; do fd=${f##*/}; if [ "$fd" -gt 2 ]; then { exec {fd}>&-; } 2>/dev/null; fi; done';
export const NAMESPACE_FLAGS = "--pid --fork --mount --kill-child --net --ipc";
/**
 * The seccomp filter (sandbox.ts writes it at template build with workspace/seccomp_filter.py): only AF_UNIX, AF_INET
 * and AF_INET6 sockets, no io_uring, no pidfd_getfd, the process killed on another architecture or an x32 call.
 */
export const SECCOMP_FILTER = "/opt/paper-extract/seccomp/filter.bpf";
export const SECCOMP_SHA256 = "dcd40d713d7053cfccb7d7a00a49f96e35ab6e6b91102d013c47b47350b18953";
const DEV_NODES =
  "cd /dev && /usr/bin/mknod -m 666 null c 1 3 && /usr/bin/mknod -m 666 zero c 1 5 && /usr/bin/mknod -m 666 full c 1 7" +
  " && /usr/bin/mknod -m 666 random c 1 8 && /usr/bin/mknod -m 666 urandom c 1 9 && /usr/bin/ln -s /proc/self/fd fd" +
  " && /usr/bin/ln -s /proc/self/fd/0 stdin && /usr/bin/ln -s /proc/self/fd/1 stdout && /usr/bin/ln -s /proc/self/fd/2 stderr" +
  " && /usr/bin/mkdir -m 755 shm";
export const NAMESPACE_SETUP =
  'R="/usr/bin/setpriv --reuid=0 --regid=0 --clear-groups -- /usr/bin/env -i"; ' +
  "$R /usr/bin/umount -n -l /proc && $R /usr/bin/mount -n -t proc -o nosuid,nodev,noexec proc /proc" +
  " && $R /usr/bin/mount -n -t tmpfs -o ro,nosuid,nodev,noexec,mode=0755,size=4k paper-extract-run /run" +
  " && $R /usr/bin/umount -n -l /sys && $R /usr/bin/mount -n -t sysfs -o ro,nosuid,nodev,noexec sysfs /sys" +
  " && $R /usr/bin/umount -n -l /dev && $R /usr/bin/mount -n -t tmpfs -o nosuid,noexec,mode=0755,size=4k paper-extract-dev /dev" +
  ` && $R /bin/sh -c "${DEV_NODES}"` +
  " && $R /usr/bin/mount -n -t tmpfs -o nosuid,nodev,noexec,mode=1777 paper-extract-shm /dev/shm" +
  " && $R /usr/bin/mount -n -o remount,ro,bind /dev || exit 121; " +
  `test "$(/usr/bin/stat -c %u:%g:%a:%F -- ${SECCOMP_FILTER})" = "0:0:644:regular file" && test "$(/usr/bin/sha256sum < ${SECCOMP_FILTER})" = "${SECCOMP_SHA256}  -" || exit 122`;
export const UNPRIVILEGED_FLAGS = "--no-new-privs --inh-caps=-all --ambient-caps=-all --bounding-set=-all";
export const DROP = `/usr/bin/setpriv ${UNPRIVILEGED_FLAGS} --seccomp-filter ${SECCOMP_FILTER} -- /usr/bin/setsid -w /bin/bash -c "$1"; exit`;
/** A command's time limit in seconds when it names none. */
export const COMMAND_SECONDS = 120;
const prefix = (seconds: number, flags = NAMESPACE_FLAGS) =>
  `${USERNS_OFF}; ${CLOSE_FDS}; exec /usr/bin/timeout -k 5 ${seconds} /usr/bin/unshare ${flags} -- /bin/bash -c '${NAMESPACE_SETUP}; ${DROP}' unprivileged `;

/** One bash word that stands for `text` exactly: the text in single quotes, each ' in it written as '\''. */
export const shellWord = (text: string) => `'${text.replaceAll("'", "'\\''")}'`;

/** node on the extractor's image, by absolute path; the template's smoke run checks it and every folder above it. */
export const NODE = "/usr/local/bin/node";
/** The network check's own text: node fetches https://api.github.com with a 3 s limit and exits 0 only if the fetch fails. */
export const NETWORK_PROBE_TEXT =
  `${NODE} -e 'fetch("https://api.github.com",{signal:AbortSignal.timeout(3000)}).then(()=>process.exit(3),()=>process.exit(0))' >/dev/null 2>&1`;
/** The network check's namespaces: NAMESPACE_FLAGS without --net, so it sees the sandbox's own network. */
export const NETWORK_PROBE_FLAGS = "--pid --fork --mount --kill-child --ipc";
export const NETWORK_PROBE_SECONDS = 30;
/**
 * The network check stagePaper runs before a paper goes in: sent as every other command is (no capabilities,
 * no_new_privs, the seccomp filter, PID, mount and IPC namespaces of its own, a time limit), but in the sandbox's own
 * network namespace, so the session's network policy decides what it reaches. Exit 0: the fetch failed. sandbox.ts
 * holds the same text, and the template build sends it with the network open (exit 3) and after deny-all (exit 0).
 */
export const NETWORK_PROBE = prefix(NETWORK_PROBE_SECONDS, NETWORK_PROBE_FLAGS) + shellWord(NETWORK_PROBE_TEXT);

/**
 * A command as the extractor's server sends it: the whole shell text, pipes and redirections included, run by a bash
 * that setpriv starts with no capabilities and no_new_privs, in the namespaces above, within `seconds`.
 * extract-steps.ts sends every command through this.
 */
export function unprivileged(command: string, seconds = COMMAND_SECONDS): string {
  if (!Number.isInteger(seconds) || seconds < 1 || seconds > 3600) throw new Error(`unprivileged: bad time limit ${seconds}`);
  return prefix(seconds) + shellWord(command);
}

/** The shell text and time limit inside an unprivileged() command, or null when `command` is not exactly one. */
export function unprivilegedParts(command: string): { text: string; seconds: number } | null {
  const m = /^printf 0 > \/proc\/sys\/user\/max_user_namespaces \|\| exit 120; .*?; exec \/usr\/bin\/timeout -k 5 (\d{1,4}) /.exec(command);
  if (!m) return null;
  const seconds = Number(m[1]);
  if (seconds < 1 || seconds > 3600) return null;
  const head = prefix(seconds);
  if (!command.startsWith(head)) return null;
  const word = command.slice(head.length);
  if (word.length < 2 || !word.startsWith("'") || !word.endsWith("'")) return null;
  const text = word.slice(1, -1).replaceAll("'\\''", "'");
  return unprivileged(text, seconds) === command ? { text, seconds } : null;
}

/** The shell text inside an unprivileged() command, or null when `command` is not exactly one. For the tests. */
export const unprivilegedText = (command: string): string | null => unprivilegedParts(command)?.text ?? null;

/** Where the PDF goes in the sandbox, and the harness's paper folder for it (the folder keeps the id's dots). */
export const pdfPath = (id: string) => `extract/${id}.pdf`;

/**
 * The one path the server writes in the sandbox. eve's writeFiles writes with the sandbox's full capabilities, so it
 * writes only into a folder the template makes root's with mode 755 (sandbox.ts), which no command can write. A
 * wrapped command then copies the PDF into a fresh working folder as the sandbox user.
 */
export const PDF_INBOX = "/opt/paper-extract/inbox";
export const INBOX_PDF = `${PDF_INBOX}/paper.pdf`;
/**
 * Run with the sandbox's full capabilities right after each writeFiles, before anything reads the file: eve leaves it
 * the sandbox user's, so it becomes root's and read-only. It must be a plain file, not a symlink. Every program it runs
 * is named by its full path, as in the sweep, so the working folder can't supply one.
 */
export const INBOX_SEAL = `test -f ${INBOX_PDF} && test ! -L ${INBOX_PDF} && /usr/bin/chown 0:0 ${INBOX_PDF} && /usr/bin/chmod 0444 ${INBOX_PDF}`;
/**
 * Run with the sandbox's full capabilities before each writeFiles and before the bundle is listed: every process in a
 * PID namespace other than this command's own (the sandbox's) is killed, which is every process an earlier command
 * left, since each runs in a namespace of its own. A zombie with no live thread is passed over, whatever namespace it
 * was in: nothing of it runs, and only its parent can reap it. Every other process is judged by its PID-namespace
 * link, which stays readable for a thread group whose leader has exited, since the kernel keeps a zombie's PID until
 * it is reaped; a process whose link can't be read counts as left. It tries for about 2 s and exits 1, naming what is
 * left, if anything still is. It also removes the inbox's PDF.
 */
export const SWEEP_COMMAND = [
  `/usr/bin/rm -f -- ${INBOX_PDF} || exit 1`,
  "r=$(/usr/bin/readlink /proc/$$/ns/pid) && test -n \"$r\" || exit 1",
  "for t in 1 2 3 4 5 6 7 8 9 10; do",
  "  left=",
  "  for p in /proc/[0-9]*; do",
  "    s=; read -r s 2>/dev/null < \"$p/stat\"; s=${s##*) }; set -- \"$p\"/task/[0-9]*",
  "    if [ \"${s%% *}\" = Z ] && [ $# -le 1 ]; then continue; fi",
  "    n=$(/usr/bin/readlink \"$p/ns/pid\" 2>/dev/null) || n=",
  "    if [ -z \"$n\" ]; then",
  "      if [ -e \"$p\" ]; then left=\"$left ${p#/proc/}?\"; fi",
  "      continue",
  "    fi",
  "    test \"$n\" = \"$r\" && continue",
  "    kill -KILL \"${p#/proc/}\" 2>/dev/null",
  "    left=\"$left ${p#/proc/}\"",
  "  done",
  "  test -z \"$left\" && exit 0",
  "  /usr/bin/sleep 0.2",
  "done",
  "echo \"processes outside the sandbox's PID namespace remain:$left\"; exit 1",
].join("\n");
/**
 * Clears the working folder, copies the PDF from the inbox to pdfPath(id), and exits 4 unless the copy's SHA-256 is
 * the one the server computed on the bytes it fetched.
 */
export function stageCommand(id: string, sha256: string): string {
  if (!/^[0-9a-f]{64}$/.test(sha256)) throw new Error(`stageCommand: not a SHA-256: ${sha256}`);
  const to = pdfPath(id);
  return `rm -rf extract && mkdir -p extract && cp -- ${INBOX_PDF} ${to} && h=$(sha256sum < ${to}) && test "$h" = "${sha256}  -" || exit 4`;
}
export const bundleDir = (id: string) => `extract/out/${id}/out`;

/** The one command the extractor runs. Pinned by test/extract.test.ts. */
export const extractCommand = (id: string) => `${PAPER_EXTRACT_BIN} run ${pdfPath(id)} --route pdf --out extract/out`;
/** Where the harness's output goes: eve keeps a command's whole stdout and stderr in memory, so they stay in the sandbox. */
export const RUN_LOG = "extract/run.log";
/**
 * coreutils timeout around the harness: TERM after 600 s, KILL 30 s later. The five measured papers took 14 to 47 s.
 * The whole command fits inside one workflow step (eve gives its workflow functions Vercel's maximum duration).
 */
export const HARNESS_TIME_LIMIT = "timeout -k 30 600";
/**
 * timeout's exit status when it stopped the command: 124 after TERM, 137 (128 + 9) when KILL was needed. A process the
 * kernel kills for running out of memory also exits 137, and is reported as a timeout as well.
 */
export const TIMED_OUT_EXIT_CODES: readonly number[] = [124, 137];
/** The command the extractor's sandbox runs: the harness command under the time limit, its output sent to RUN_LOG. */
/** Removes a report an earlier run left, so the one read after the harness runs is that run's own. */
export const clearReportCommand = (id: string) => `rm -f ${bundleDir(id)}/validation_report.md`;
export const runCommand = (id: string) => `${HARNESS_TIME_LIMIT} ${extractCommand(id)} > ${RUN_LOG} 2>&1`;
/** The harness command's outer limit: past HARNESS_TIME_LIMIT's 600 s and its 30 s grace. */
export const RUN_SECONDS = 660;
/** The report's path in the bundle. */
export const reportPath = (id: string) => `${bundleDir(id)}/validation_report.md`;
/** The run log's last 1000 bytes, when it is a plain file with one link that the sandbox user owns. */
export const tailCommand = () =>
  `test "$(find ${RUN_LOG} -maxdepth 0 -type f -links 1 -uid "$(id -u)")" = ${RUN_LOG} && tail -c 1000 ${RUN_LOG}`;
/** The bundle listing's longest output; a longer one is refused, not cut short. */
export const MAX_LISTING_BYTES = 256 * 1024;
/**
 * True in the sandbox only when `path` (relative to the working folder) resolves to itself: no symlink anywhere along
 * it, so the bundle is read where the harness wrote it.
 */
const realPathTest = (path: string) => `test "$(realpath -e -- ${shellWord(path)})" = "$(pwd -P)/"${shellWord(path)}`;
/**
 * Lists a bundle folder as `kind<TAB>bytes<TAB>path` lines, cut at one byte past MAX_LISTING_BYTES; with pipefail a cut
 * listing exits non-zero. d is a folder the sandbox user owns, f a plain file with one link that the sandbox user owns,
 * and x anything else, which refuses the bundle. The template's smoke run runs the same command on its own bundle
 * (test/extractor-sandbox.test.ts holds them equal).
 */
export const listingCommand = (dir: string) =>
  `set -o pipefail; find ${dir} -mindepth 1 \\( -type d -uid "$(id -u)" -printf 'd\\t0\\t%P\\n' \\) -o \\( -type f -links 1 -uid "$(id -u)" -printf 'f\\t%s\\t%P\\n' \\) -o -printf 'x\\t0\\t%P\\n' | head -c ${MAX_LISTING_BYTES + 1}`;
/** The listing uploadBundle sends: only when the bundle folder resolves to itself, then listingCommand. */
export const bundleListingCommand = (dir: string) => `${realPathTest(dir)} || exit 3; ${listingCommand(dir)}`;
/**
 * Reads files as the sandbox user, each checked and read in this one command, so the file checked is the file read.
 * A path must resolve to itself and be a plain file with one link that the sandbox user owns (the rule the listing
 * holds every bundle file to), or the command stops with exit 3 before reading it. Then at most max + 1 of its bytes
 * go out as one line, "b " and base64. parseReads takes them back.
 */
export const readCommand = (files: readonly { path: string; max: number }[]) =>
  "set -o pipefail; " +
  files
    .map(({ path, max }) => {
      const w = shellWord(path);
      return `${realPathTest(path)} && test "$(find ${w} -maxdepth 0 -type f -links 1 -uid "$(id -u)")" = ${w} || exit 3; printf 'b '; head -c ${max + 1} -- ${w} | base64 -w0 || exit 4; echo`;
    })
    .join("; ");
/** A batch read's most bytes and files; a file over the bytes is read alone. */
export const READ_BATCH_BYTES = 4 * 1024 * 1024;
export const READ_BATCH_FILES = 64;
/** Groups files, in order, into reads of at most READ_BATCH_BYTES and READ_BATCH_FILES (one file may pass the bytes). */
export function readBatches<T extends { size: number }>(files: readonly T[]): T[][] {
  const out: T[][] = [];
  let cur: T[] = [];
  let bytes = 0;
  for (const f of files) {
    if (cur.length > 0 && (bytes + f.size > READ_BATCH_BYTES || cur.length >= READ_BATCH_FILES)) {
      out.push(cur);
      cur = [];
      bytes = 0;
    }
    cur.push(f);
    bytes += f.size;
  }
  if (cur.length > 0) out.push(cur);
  return out;
}
/**
 * The files a readCommand printed, in order, or null unless it printed exactly `count` lines of "b " and canonical
 * base64. stdout may lack its final newline.
 */
export function parseReads(stdout: string, count: number): Uint8Array[] | null {
  const lines = stdout.split("\n");
  if (lines.at(-1) === "") lines.pop();
  if (lines.length !== count) return null;
  const out: Uint8Array[] = [];
  for (const line of lines) {
    if (!line.startsWith("b ")) return null;
    const b64 = line.slice(2);
    if (b64.length % 4 !== 0 || !/^[A-Za-z0-9+/]*={0,2}$/.test(b64)) return null;
    const bytes = Buffer.from(b64, "base64");
    if (bytes.toString("base64") !== b64) return null;
    out.push(new Uint8Array(bytes));
  }
  return out;
}

/**
 * The most pages a PDF may have. The five test papers run 28 to about 40 pages and took 14 to 47 s; 150 pages at the
 * slowest measured rate (about 1.2 s a page) is about 3 minutes, under a third of the harness's time limit, which
 * leaves room for pages dense with figures while letting in long papers with appendices.
 */
export const MAX_PAGES = 150;
/**
 * poppler's page count for a PDF in the sandbox, with its own short time limit. Only the `Pages:` line is kept, and
 * the output is capped, so the PDF's metadata (title, author) never leaves the sandbox. Run by stagePaper, and by the
 * template's smoke run on its test PDF.
 */
export const pageCountCommand = (pdf: string) => `set -o pipefail; timeout -k 5 60 pdfinfo ${pdf} 2>/dev/null | grep '^Pages:' | head -c 256`;
/** The page count from pageCountCommand's output: one `Pages: <n>` line, else null. */
export function parsePageCount(stdout: string): number | null {
  const m = /^Pages:[ \t]+(\d{1,9})\n?$/.exec(stdout);
  const n = m ? Number(m[1]) : NaN;
  return Number.isInteger(n) && n >= 1 ? n : null;
}
/** The validation report's largest size. */
export const MAX_REPORT_BYTES = 1024 * 1024;

// ---- the bundle's tag --------------------------------------------------------------------------------------------

/**
 * The tag extract_pdf's code writes for an uploaded bundle: a lightweight tag on a parentless commit of the bundle's
 * tree, named from the paper's id and the PDF's SHA-256. extract_paper builds the same name from its own id and the hash
 * it took itself, and reads the bundle from it, so no value relayed by a model decides which tree is published.
 * Writing a tag takes write access to the repo, and in the agent's code only uploadBundle writes one. A tag, not a
 * branch: Vercel builds previews of branch pushes, not tags. When a run ends, after the PR branch exists or on a
 * failure, every bundle tag is deleted, whichever paper it names.
 */
export const BUNDLE_TAG_PREFIX = "extract-bundle";
export function bundleTag(id: string, pdfSha256: string): string {
  if (!ARXIV_VERSIONED_ID.test(id) || !/^[0-9a-f]{64}$/.test(pdfSha256)) throw new Error("bundleTag takes a versioned arXiv id and a SHA-256");
  return `${BUNDLE_TAG_PREFIX}/${id}/${pdfSha256}`;
}
/** Whether a full ref name (refs/tags/...) is a bundle tag of exactly this paper, for any PDF hash. */
export function isBundleTagFor(ref: string, id: string): boolean {
  const prefix = `refs/tags/${BUNDLE_TAG_PREFIX}/${id}/`;
  return ref.startsWith(prefix) && /^[0-9a-f]{64}$/.test(ref.slice(prefix.length));
}
/** Whether a full ref name is a bundle tag of any paper: `refs/tags/extract-bundle/<versioned id>/<sha256>`. */
export function isBundleTag(ref: string): boolean {
  const m = new RegExp(`^refs/tags/${BUNDLE_TAG_PREFIX}/([^/]+)/[0-9a-f]{64}$`).exec(ref);
  return m?.[1] !== undefined && ARXIV_VERSIONED_ID.test(m[1]);
}
/**
 * The prefix to list bundle tags under with GitHub's matching-refs, which matches by string prefix: one paper's, with
 * a trailing slash so v10 is not listed under v1, or every paper's.
 */
export function bundleTagListPrefix(id?: string): string {
  if (id !== undefined && !ARXIV_VERSIONED_ID.test(id)) throw new Error("bundleTagListPrefix takes a versioned arXiv id");
  return id === undefined ? `tags/${BUNDLE_TAG_PREFIX}/` : `tags/${BUNDLE_TAG_PREFIX}/${id}/`;
}

// ---- licence -----------------------------------------------------------------------------------------------------

/** The licences that allow redistributing a converted paper, keyed by their normalised URL. */
export const LICENSES: Readonly<Record<string, string>> = {
  "https://creativecommons.org/licenses/by/4.0/": "CC BY 4.0",
  "https://creativecommons.org/publicdomain/zero/1.0/": "CC0 1.0",
};

export type LicenseGate = { ok: true; url: string; name: string } | { ok: false; code: "license_missing" | "license_not_allowed" };

/**
 * A Creative Commons licence URL in one form: https, no "www.", a trailing slash, and no port, credentials, query or
 * fragment (a URL with any of those is not normalised and fails the gate). arXiv links to http:// URLs, and
 * licenseFromAbsHtml upgrades them to https.
 */
export function normalizeLicenseUrl(raw: string): string | null {
  let u: URL;
  try {
    u = new URL(raw.trim());
  } catch {
    return null;
  }
  if (u.protocol !== "http:" && u.protocol !== "https:") return null;
  if (u.username || u.password || u.port || u.search || u.hash) return null;
  const host = u.hostname.toLowerCase().replace(/^www\./, "");
  const path = u.pathname.endsWith("/") ? u.pathname : `${u.pathname}/`;
  return `https://${host}${path}`;
}

/** CC BY 4.0 and CC0 1.0 pass; every other licence, arXiv's own included, and a missing one fail. */
export function gateLicense(raw: string | null): LicenseGate {
  if (!raw) return { ok: false, code: "license_missing" };
  const url = normalizeLicenseUrl(raw);
  const name = url ? LICENSES[url] : undefined;
  return url && name ? { ok: true, url, name } : { ok: false, code: "license_not_allowed" };
}

// ---- bundle files ------------------------------------------------------------------------------------------------

const NAME = "[A-Za-z0-9][A-Za-z0-9._-]{0,80}";
/** The harness's top-level files. extraction.json is written by extract_pdf's code, never taken from the sandbox. */
const TOP = new Set(["paper.md", "paper.slim.md", "index.json", "equations.json", "references.json", "validation_report.md"]);
const KEEP = [new RegExp(`^parts/${NAME}\\.md$`), new RegExp(`^tables/${NAME}\\.(?:csv|json)$`), new RegExp(`^figures/${NAME}\\.json$`)];
const CROP = new RegExp(`^(?:figures|equations)/${NAME}\\.png$`);
export const BUNDLE_DIRS = new Set(["parts", "tables", "figures"]);
export const REQUIRED = ["paper.md", "paper.slim.md", "index.json", "validation_report.md", "extraction.json"];
export const EXTRACTION_JSON = "extraction.json";

export const MAX_FILE_BYTES = 5 * 1024 * 1024;
export const MAX_BUNDLE_BYTES = 25 * 1024 * 1024;
export const MAX_FILES = 500;

/**
 * A path under the harness's out/ folder: "keep" goes into the bundle, "crop" is an image crop left out (and listed),
 * "reject" is anything else, which refuses the whole bundle.
 */
export function classifyBundlePath(rel: string): "keep" | "crop" | "reject" {
  if (rel.includes("..") || rel.startsWith("/") || rel.includes("\\")) return "reject";
  if (TOP.has(rel) || KEEP.some((re) => re.test(rel))) return "keep";
  if (CROP.test(rel)) return "crop";
  return "reject";
}

/** A part that is only code fences and whitespace: the harness found a table there but extracted no cells. */
export function isEmptyPart(text: string): boolean {
  return text
    .split("\n")
    .filter((line) => !line.trim().startsWith("```"))
    .join("")
    .trim() === "";
}

/** Counts of text in one file that a rendered view of it doesn't show. */
export interface HiddenText {
  path: string;
  /** Unicode control characters (Cc) other than tab and newline. A CRLF line ending counts as a newline: the harness writes its CSVs that way. */
  control: number;
  /** Unicode format characters (Cf): zero-width and bidi marks, soft hyphens, a byte-order mark. */
  format: number;
  /** `<!--`, the start of an HTML comment. */
  html_comments: number;
}

const CONTROL = /[^\P{Cc}\t\n]/gu;
const FORMAT = /\p{Cf}/gu;

/**
 * A text file's hidden-text counts. A bundle is never refused for them; they are listed for the person reviewing the PR.
 * Decode the file with its byte-order mark kept (TextDecoder's ignoreBOM: true), so a leading one is counted.
 */
export function hiddenTextCounts(text: string): Omit<HiddenText, "path"> {
  const plain = text.replace(/\r\n/g, "\n");
  return {
    control: plain.match(CONTROL)?.length ?? 0,
    format: plain.match(FORMAT)?.length ?? 0,
    html_comments: plain.split("<!--").length - 1,
  };
}

/** The route lines validate.py may write as line 4 of the report (route_reasons.py holds the same sentences). */
export const REPORT_ROUTE_LINES: ReadonlySet<string> = new Set([
  "Route: TeX source.",
  ...[
    "the PDF route was requested",
    "arXiv has no TeX source for this paper",
    "the TeX route stopped before its bundle was built",
    "the TeX route ran out of time",
    "the TeX route's bundle did not pass validation",
  ].map((why) => `Route: PDF text layer (${why}).`),
]);

/**
 * The harness's verdict and shares from the first eight lines of validation_report.md, read by position and whole line
 * (cli.py's parse_report_head is the same reader). Line 1 is "# Validation report", line 2 is empty, lines 3 to 7 are
 * the bold verdict, the route's fixed line, the exact 8-gram share, the accounted-for share and the PDF word count, and
 * line 8 is empty on a PASS and starts "Failures: " on a FAIL (its names are not read).
 * validate.py writes them from numbers and fixed words only; the rest of the report carries text from the paper, so
 * nothing else is searched. A head that is missing, out of order, duplicated or malformed gives all nulls, which no
 * caller reads as PASS.
 */
export function parseReport(text: string): { verdict: string | null; accounted: number | null; exact: number | null } {
  const none = { verdict: null, accounted: null, exact: null };
  const lines = text.split("\n");
  if (lines.length < 8 || lines[0] !== "# Validation report" || lines[1] !== "") return none;
  const verdict = /^\*\*Verdict: (PASS|FAIL)\*\*$/.exec(lines[2]!)?.[1];
  const exact = /^Exact 8-gram coverage: ([0-9]{1,3}\.[0-9]{2})%$/.exec(lines[4]!)?.[1];
  const accounted = /^Accounted for: ([0-9]{1,3}\.[0-9]{2})%$/.exec(lines[5]!)?.[1];
  const words = /^PDF words: (0|[1-9][0-9]*)$/.exec(lines[6]!)?.[1];
  if (!verdict || !REPORT_ROUTE_LINES.has(lines[3]!) || !exact || !accounted || words === undefined) return none;
  if (verdict === "PASS" ? lines[7] !== "" : !lines[7]!.startsWith("Failures: ")) return none;
  if (Number(exact) > 100 || Number(accounted) > 100) return none;
  return { verdict, accounted: Number(accounted), exact: Number(exact) };
}

// ---- the root's check of a bundle tree ---------------------------------------------------------------------------

export interface TreeEntry {
  path: string;
  type: string;
  mode?: string;
  sha: string;
  size?: number;
}

/**
 * The root's check of the tree extract_pdf uploaded, read back from GitHub: only allowed paths, plain files, within the
 * caps, with every required file. Problems are codes, never paths or file content, so nothing from the sandbox reaches
 * the root model through them.
 */
export function checkBundleTree(entries: readonly TreeEntry[], truncated: boolean): { problems: string[]; blobs: TreeEntry[] } {
  const problems = new Set<string>();
  if (truncated) problems.add("tree_truncated");
  const blobs: TreeEntry[] = [];
  for (const e of entries) {
    if (e.type === "tree") {
      if (!BUNDLE_DIRS.has(e.path)) problems.add("dir_not_allowed");
      continue;
    }
    if (e.type !== "blob" || e.mode !== "100644") {
      problems.add("entry_not_a_file");
      continue;
    }
    if (e.path !== EXTRACTION_JSON && classifyBundlePath(e.path) !== "keep") problems.add("path_not_allowed");
    if (typeof e.size !== "number" || e.size > MAX_FILE_BYTES) problems.add("file_too_large");
    if (!/^[0-9a-f]{40}$/.test(e.sha)) problems.add("bad_sha");
    blobs.push(e);
  }
  if (blobs.length > MAX_FILES) problems.add("too_many_files");
  if (blobs.reduce((n, b) => n + (b.size ?? 0), 0) > MAX_BUNDLE_BYTES) problems.add("bundle_too_large");
  for (const r of REQUIRED) if (!blobs.some((b) => b.path === r)) problems.add("required_file_missing");
  return { problems: [...problems].sort(), blobs };
}

// ---- attribution -------------------------------------------------------------------------------------------------

/** Untrusted text for one Markdown line: cleaned (no markup, links, control or invisible characters), then escaped. */
export function mdText(raw: string | null | undefined, max: number): string {
  const s = cleanText(raw ?? "", max) ?? "";
  return s.replace(/[\\`*_{}\[\]()<>#+!|~]/g, (c) => `\\${c}`);
}

export interface Attribution {
  arxivId: string;
  title: string | null;
  authors: readonly string[];
  license: { url: string; name: string };
  pdfSha256: string;
  pdfBytes: number;
  paperDeskCommit: string | null;
  verdict: string;
  accounted: number | null;
  exact: number | null;
  emptyParts: readonly string[];
  omittedCrops: number;
  /** Only the files with a non-zero count. */
  hiddenText: readonly HiddenText[];
}

const MAX_LISTED_AUTHORS = 50;

const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;

/** ATTRIBUTION.md for papers/<id>/. Every value comes from the root's own reads: the abs page, the PDF and the tree. */
export function attributionMarkdown(a: Attribution): string {
  const authors = a.authors.slice(0, MAX_LISTED_AUTHORS).map((n) => mdText(n, LIMITS.title)).filter(Boolean);
  const more = a.authors.length > MAX_LISTED_AUTHORS ? `, and ${a.authors.length - MAX_LISTED_AUTHORS} more` : "";
  const pct = (n: number | null) => (n === null ? "unknown" : `${n}%`);
  const lines = [
    `# ${a.arxivId}: attribution`,
    "",
    `- Title: ${mdText(a.title, LIMITS.title) || "(not given on the abstract page)"}`,
    `- Authors: ${authors.length ? authors.join(", ") + more : "(not given on the abstract page)"}`,
    `- arXiv: https://arxiv.org/abs/${a.arxivId}`,
    `- Licence: ${a.license.name}, ${a.license.url}`,
    `- Source: https://arxiv.org/pdf/${a.arxivId}, ${a.pdfBytes} bytes, SHA-256 \`${a.pdfSha256}\``,
    `- Converted with: ${HARNESS.name} (commit ${HARNESS.commit}, vendored in this repository)` +
      (a.paperDeskCommit ? `, run by Paper Desk at commit \`${a.paperDeskCommit}\`` : ""),
    `- Validation: ${a.verdict}, ${pct(a.accounted)} of the PDF's words accounted for, ${pct(a.exact)} in exact 8-word matches (validation_report.md)`,
    "",
    "## Changes",
    "",
    "This folder is the paper converted from its PDF and annotated. The text is in paper.md, split into parts in parts/, " +
      "with tables extracted to tables/, an index (index.json), equations (equations.json), references (references.json) " +
      "and the converter's validation report. extraction.json records how it was made.",
    "",
    `The figure and equation image crops are not included (${a.omittedCrops} left out), so image links in paper.md point to files that are not in this folder.`,
  ];
  if (a.emptyParts.length)
    lines.push(
      "",
      `These table parts are empty: the converter found a table but extracted no cells. ${a.emptyParts.map((p) => `\`${p}\``).join(", ")}.`,
    );
  lines.push("", "## Text a rendered view doesn't show", "");
  if (!a.hiddenText.length)
    lines.push("No file has control characters other than tab and newline, Unicode format characters (such as zero-width or bidi marks) or HTML comments.");
  else {
    lines.push("Counted in each file that has any; check them before merging:", "");
    for (const h of a.hiddenText) {
      const parts = [
        h.control ? plural(h.control, "control character", "control characters") : "",
        h.format ? plural(h.format, "format character", "format characters") : "",
        h.html_comments ? plural(h.html_comments, "HTML comment", "HTML comments") : "",
      ].filter(Boolean);
      lines.push(`- \`${h.path}\`: ${parts.join(", ")}`);
    }
  }
  return lines.join("\n") + "\n";
}
