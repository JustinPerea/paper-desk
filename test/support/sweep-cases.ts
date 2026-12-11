import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { INBOX_PDF, SWEEP_COMMAND } from "../../agent/lib/extract-core";

/**
 * test/sweep.test.ts's cases and mutants: sweep_cases.sh runs a sweep's text, as root, against real processes in PID
 * namespaces of their own, one case at a time.
 */
export const CASES_SCRIPT = join(resolve(dirname(fileURLToPath(import.meta.url))), "sweep_cases.sh");

export type Outcome = Record<string, string>;

/** What the sweep must do in each case. Each returns why the outcome is wrong, or null. */
export const EXPECT = {
  // it removes the inbox's PDF, kills the process of another namespace and spares its own
  running: (o) => (o.exit === "0" && o.inbox === "gone" && o.own === "alive" && o.left === "0" ? null : "the sweep left the inbox, a process, or killed its own"),
  // a stopped process is killed all the same
  stopped: (o) => (o.exit === "0" && Number(o.stopped) >= 2 && o.left === "0" ? null : "a stopped process survived the sweep"),
  // a thread group whose first thread has exited shows Z, and is killed while another of its threads runs
  threads: (o) => (o.exit === "0" && Number(o.live) >= 1 && o.left === "0" ? null : "a thread outlived the sweep"),
  // a zombie with no live thread is passed over at once, wherever its link points, not waited on until the sweep fails
  zombie: (o) => (o.exit === "0" && Number(o.ms) < 1500 && o.zombies === "1" ? null : "the sweep waited on a zombie or failed over one"),
  // processes that keep coming back fail the sweep, which names them
  respawn: (o) => (o.exit === "1" && o.remain === "yes" ? null : "the sweep passed while processes kept coming back"),
  // a process whose link can't be read counts as left
  unreadable: (o) => (o.exit === "1" && o.marked === "yes" && o.left !== "0" ? null : "the sweep passed a process it could not read"),
} satisfies Record<string, (o: Outcome) => string | null>;
export type CaseName = keyof typeof EXPECT;

/** A change to the sweep and the case that must catch it. */
export type Mutant = { name: string; from: string; to: string; caught: CaseName };
export const MUTANTS: Mutant[] = [
  { name: "the inbox's PDF is not removed", from: `/usr/bin/rm -f -- ${INBOX_PDF} || exit 1\n`, to: "", caught: "running" },
  { name: "the sweep exits 0 when processes remain", from: `remain:$left"; exit 1`, to: `remain:$left"; exit 0`, caught: "respawn" },
  { name: "a link that can't be read counts as gone", from: `      if [ -e "$p" ]; then left="$left \${p#/proc/}?"; fi\n`, to: "", caught: "unreadable" },
  { name: "every Z entry is passed over, live threads or not", from: `if [ "\${s%% *}" = Z ] && [ $# -le 1 ]; then`, to: `if [ "\${s%% *}" = Z ]; then`, caught: "threads" },
  { name: "a zombie is not passed over", from: `    if [ "\${s%% *}" = Z ] && [ $# -le 1 ]; then continue; fi\n`, to: "", caught: "zombie" },
  { name: "the sandbox's own namespace is not spared", from: `    test "$n" = "$r" && continue\n`, to: "", caught: "running" },
  { name: "nothing is killed", from: `    kill -KILL "\${p#/proc/}" 2>/dev/null\n`, to: "", caught: "stopped" },
];

/** SWEEP_COMMAND with `m` applied; throws unless the text it changes is there exactly once. */
export function mutate(m: Mutant): string {
  const parts = SWEEP_COMMAND.split(m.from);
  if (parts.length !== 2) throw new Error(`mutant "${m.name}": its text occurs ${parts.length - 1} times in the sweep`);
  return parts.join(m.to);
}

/** Runs a sweep's text in the named cases (all when none is named) through sudo, and parses each case's line. */
export function runCases(text: string, cases: CaseName[] = []): Partial<Record<string, Outcome>> {
  const dir = mkdtempSync(join(tmpdir(), "sweep-cases-"));
  try {
    const file = join(dir, "sweep.sh");
    writeFileSync(file, text.replace(INBOX_PDF, "@INBOX@"));
    const r = spawnSync("sudo", ["-n", "/bin/bash", CASES_SCRIPT, file, dir, ...cases], { encoding: "utf8", timeout: 120_000 });
    if (r.status !== 0) throw new Error(`sweep_cases.sh exited ${r.status ?? r.signal}: ${r.stderr}`);
    const out: Partial<Record<string, Outcome>> = {};
    for (const line of r.stdout.trim().split("\n")) {
      const [name, ...pairs] = line.split(" ");
      if (!name) continue;
      out[name] = Object.fromEntries(pairs.map((p) => p.split("=", 2) as [string, string]));
    }
    return out;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
