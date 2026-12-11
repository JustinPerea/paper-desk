import { spawnSync, type SpawnSyncOptionsWithStringEncoding, type SpawnSyncReturns } from "node:child_process";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

/**
 * The one way a test starts Python. Every run goes through test/support/offline-python/run.py, which refuses any
 * network host but loopback in that process and in the Python children it starts (see paper_desk_offline.py).
 * test/offline.test.ts fails if a test file starts python3 any other way.
 *
 * -I keeps the caller's PYTHONPATH, the user site and the current directory out of imports; -B writes no __pycache__
 * (into the extractor's workspace, among others).
 */
export const PYTHON = "python3";
export const OFFLINE_RUNNER = join(resolve(dirname(fileURLToPath(import.meta.url))), "offline-python", "run.py");

export const hasPython = spawnSync(PYTHON, ["--version"]).status === 0;

/** Runs `python3 -I -B run.py <args>`: args are `-c <code> ...`, `-m <module> ...` or `<script.py> ...`. */
export function runPython(args: readonly string[], options: Omit<SpawnSyncOptionsWithStringEncoding, "encoding"> = {}): SpawnSyncReturns<string> {
  return spawnSync(PYTHON, ["-I", "-B", OFFLINE_RUNNER, ...args], { ...options, encoding: "utf8" });
}
