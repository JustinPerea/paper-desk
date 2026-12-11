/**
 * Runs the acceptance checks on an extraction bundle (a harness `out/` dir or a published `papers/<id>/` dir).
 *
 *   node --import tsx scripts/acceptance.ts <bundle dir> [--truth <file>] [--json]
 *
 * The truth defaults to test/fixtures/ground-truth/<id>.json. The id comes from index.json's arxiv_id, else
 * extraction.json's, else the directory's name (the parent's name when the directory is called `out`).
 * Prints `PASS|FAIL <family> <item>: <reason>` per verdict, then a count per family. Exits 1 on any FAIL.
 */
import { existsSync, readFileSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { checkBundle, type GroundTruth } from "../lib/acceptance.ts";

function readId(dir: string): string {
  for (const f of ["index.json", "extraction.json"]) {
    const p = join(dir, f);
    if (!existsSync(p)) continue;
    try {
      const id = (JSON.parse(readFileSync(p, "utf8")) as { arxiv_id?: unknown }).arxiv_id;
      if (typeof id === "string" && id !== "") return id;
    } catch {
      // fall through to the next source
    }
  }
  const name = basename(dir);
  return name === "out" ? basename(dirname(dir)) : name;
}

function main(argv: string[]): number {
  const args = argv.slice();
  let json = false;
  let truthPath: string | undefined;
  const rest: string[] = [];
  while (args.length > 0) {
    const a = args.shift() as string;
    if (a === "--json") json = true;
    else if (a === "--truth") truthPath = args.shift();
    else rest.push(a);
  }
  const bundle = rest[0];
  if (!bundle || rest.length > 1 || (argv.includes("--truth") && !truthPath)) {
    console.error("usage: node --import tsx scripts/acceptance.ts <bundle dir> [--truth <file>] [--json]");
    return 2;
  }
  const dir = resolve(bundle);
  if (!existsSync(dir)) {
    console.error(`no such directory: ${dir}`);
    return 2;
  }
  const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
  const id = readId(dir);
  const file = truthPath ? resolve(truthPath) : join(root, "test", "fixtures", "ground-truth", `${id}.json`);
  if (!existsSync(file)) {
    console.error(`no ground truth for ${id}: ${file}`);
    return 2;
  }
  const truth = JSON.parse(readFileSync(file, "utf8")) as GroundTruth;
  const verdicts = checkBundle(dir, truth);
  if (json) console.log(JSON.stringify(verdicts, null, 2));
  else {
    for (const v of verdicts) console.log(`${v.pass ? "PASS" : "FAIL"} ${v.family} ${v.item}: ${v.reason}`);
    const fam = new Map<string, { pass: number; fail: number }>();
    for (const v of verdicts) {
      const c = fam.get(v.family) ?? { pass: 0, fail: 0 };
      if (v.pass) c.pass++;
      else c.fail++;
      fam.set(v.family, c);
    }
    console.log("");
    for (const [f, c] of fam) console.log(`${f}: ${c.pass} pass, ${c.fail} fail`);
  }
  return verdicts.some((v) => !v.pass) ? 1 : 0;
}

process.exitCode = main(process.argv.slice(2));
