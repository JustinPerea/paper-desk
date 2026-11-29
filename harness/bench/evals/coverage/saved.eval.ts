import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { defineEval } from "eve/evals";
import { equals } from "eve/evals/expect";
import { PAPERS, SAVED_RECORDS } from "../../agent/lib/cases";
import type { CoverageGrade } from "../../agent/lib/coverage";
import { isGrade, runTool } from "../shared";

/**
 * The coverage judge on the old reader's saved records (harness/bench/baseline/ and the published 2026-11-26 night),
 * one eval per paper. Scores only, no pass mark: these records came before this change. Sonnet only, so it is cheap.
 * With BENCH_SAVED_DIR set, the records are read from <dir>/<arxiv id>.record.json instead, to re-judge records a
 * coverage/papers run saved.
 */
export default PAPERS.map((paper) =>
  defineEval({
    description: `Coverage judge on the saved record for ${paper}: must-item coverage, reported as a score.`,
    timeoutMs: 600_000,
    metadata: { paper },
    async test(t) {
      const dir = process.env.BENCH_SAVED_DIR;
      // eve runs from harness/bench/, so the repo root is two levels up.
      const file = dir ? resolve(process.cwd(), dir, `${paper}.record.json`) : resolve(process.cwd(), "../..", SAVED_RECORDS[paper]);
      t.log(`record: ${dir ? file : SAVED_RECORDS[paper]}`);
      const out = await runTool<{ coverage: CoverageGrade | { failed: string } }>(t, "eval_judge", { paper, record_json: readFileSync(file, "utf8") });
      t.check(isGrade(out.coverage) ? "judged" : out.coverage.failed, equals("judged")).label("judge finished");
      if (!isGrade(out.coverage)) return;
      const g = out.coverage;
      t.score({ score: g.score, metadata: { must: g.must, covered: g.covered, partly: g.partly, missing: g.missing, unjudged: g.unjudged } }).label("must coverage");
    },
  }),
);
