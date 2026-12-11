/**
 * Runs the acceptance checks on an extraction bundle (a harness `out/` dir or a published `papers/<id>/` dir).
 *
 *   node --import tsx scripts/acceptance.ts <paper id> <bundle dir> [--truth <file>] [--json]
 *
 * The paper id is an argument, never read from the bundle. The truth defaults to
 * test/fixtures/ground-truth/<paper id>.json, and its path is printed; the table grids are read from tables/<same name>
 * beside it. The run FAILs when the truth's id is another
 * paper's, or when the bundle's index.json names another paper. Prints `PASS|FAIL <family> <item>: <reason>` per
 * verdict, then the count for every family, zero included. Exits 1 on any FAIL, 2 on bad arguments.
 */
import { existsSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { checkBundle, familyCounts, loadTruth, type Verdict } from "../lib/acceptance.ts";

const USAGE = "usage: node --import tsx scripts/acceptance.ts <paper id> <bundle dir> [--truth <file>] [--json]";
const ID = /^\d{4}\.\d{4,5}v\d+$/;

/** The arxiv_id the bundle's index.json gives, if any; a check against the argument, never a source for it. */
function bundleId(dir: string): string | undefined {
  try {
    const id = (JSON.parse(readFileSync(join(dir, "index.json"), "utf8")) as { arxiv_id?: unknown }).arxiv_id;
    return typeof id === "string" && id !== "" ? id : undefined;
  } catch {
    return undefined;
  }
}

function main(argv: string[]): number {
  const args = argv.slice();
  let json = false;
  let truthPath: string | undefined;
  const rest: string[] = [];
  while (args.length > 0) {
    const a = args.shift() as string;
    if (a === "--json") json = true;
    else if (a === "--truth") {
      truthPath = args.shift();
      if (!truthPath) {
        console.error(USAGE);
        return 2;
      }
    } else rest.push(a);
  }
  const [id, bundle] = rest;
  if (!id || !bundle || rest.length > 2 || !ID.test(id)) {
    console.error(USAGE + (id && !ID.test(id) ? `\nnot an arXiv id with its version: ${id}` : ""));
    return 2;
  }
  const dir = resolve(bundle);
  if (!existsSync(dir)) {
    console.error(`no such directory: ${dir}`);
    return 2;
  }
  const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
  const file = truthPath ? resolve(truthPath) : join(root, "test", "fixtures", "ground-truth", `${id}.json`);
  if (!existsSync(file)) {
    console.error(`no ground truth for ${id}: ${file}`);
    return 2;
  }
  // with --json the path goes to stderr, so stdout stays one JSON document
  (json ? console.error : console.log)(`truth: ${file}`);
  const truth = loadTruth(file);
  const run: Verdict[] = [];
  if (truth.id !== id) run.push({ family: "run", item: "truth id", pass: false, reason: `the truth is for ${String(truth.id)}, not ${id}` });
  const named = bundleId(dir);
  if (named !== undefined && named !== id) {
    run.push({ family: "run", item: "bundle id", pass: false, reason: `index.json names ${named}, not ${id}` });
  }
  const verdicts = [...run, ...checkBundle(dir, truth)];
  if (json) console.log(JSON.stringify(verdicts, null, 2));
  else {
    for (const v of verdicts) console.log(`${v.pass ? "PASS" : "FAIL"} ${v.family} ${v.item}: ${v.reason}`);
    console.log("");
    for (const [f, c] of familyCounts(verdicts)) console.log(`${f}: ${c.pass + c.fail} verdicts, ${c.pass} pass, ${c.fail} fail`);
  }
  return verdicts.some((v) => !v.pass) ? 1 : 0;
}

process.exitCode = main(process.argv.slice(2));
