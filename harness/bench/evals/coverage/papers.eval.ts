import { defineEval } from "eve/evals";
import { equals, satisfies } from "eve/evals/expect";
import { PAPERS } from "../../agent/lib/cases";
import { coverageSaveDir, type ReadOut, runTool, saveCoverageRun } from "../shared";
import { reportGrade } from "./grade-report";

/**
 * Voted must coverage the chosen record has to reach, per paper: the old reader's record's voted must score on that
 * paper (coverage/saved, 2026-11-28: 0.536, 0.654, 0.536, 0.692) plus half an item (0.5 / must items), rounded to three
 * places. A record has to beat the old reader's by at least one item moving one step, so reverting the reader or the
 * critic to the old level fails unless the judge happens to favor it. Single judge runs on those records spread by at
 * most 0.071 and voted grades move less. PROVISIONAL: set before any new record was judged with three voted runs;
 * revisit after the first coverage/papers run (implementation-notes.md, "Reader coverage").
 */
export const MUST_COVERAGE_PASS: Record<(typeof PAPERS)[number], number> = {
  "2611.26897": 0.571,
  "2611.27106": 0.692,
  "2611.27139": 0.571,
  "2611.33402": 0.731,
};

/**
 * How much voted must coverage the chosen record may lose against the record from before the critic. One item moving
 * one step (covered to partly, or partly to missing) is 0.5 / items, so this allows two such moves and catches a
 * choose rule that keeps a revised record covering clearly less.
 */
export const criticTolerance = (mustItems: number) => 1 / Math.max(1, mustItems);

/**
 * The full reading path on each saved paper (reader, repair, critic, revise, repair, choose), then the coverage judge
 * (three runs, voted) on the record from before the critic and on the chosen record. With BENCH_SAVE_RECORDS=1 and
 * BENCH_RECORDS_DIR (not baseline/), it writes <id>.before.record.json, <id>.record.json and <id>.coverage.json there.
 */
export default PAPERS.map((paper) =>
  defineEval({
    description: `Reader, critic and coverage judge on ${paper}v1: finalize ok, the floor met, voted must coverage at least ${MUST_COVERAGE_PASS[paper]}, and the chosen record keeps its caveats and covers no less than the one before the critic.`,
    tags: ["slow"],
    timeoutMs: 1_800_000,
    metadata: { paper },
    async test(t) {
      // A save setting that would fail or overwrite the baseline stops the eval before it spends anything.
      const save = coverageSaveDir(process.env, process.cwd());
      t.check(save.error ?? "ok", equals("ok")).label("save directory");
      if (save.error) return;
      const out = await runTool<ReadOut>(t, "eval_read", { paper, hostile: false, judge: true });
      if (save.dir) for (const f of saveCoverageRun(save.dir, paper, out)) t.log(`saved: ${f}`);
      t.check(out.ok ? "ok" : (out.summary ?? "stopped"), equals("ok")).label("finalize ok and floor met");
      if (!out.ok || !out.final || !out.before) return;
      const c = out.final.counts;
      const b = out.before.counts;
      t.check(c.quotes >= 3 && c.author_claims >= 1, equals(true)).label("floor: 3 quotes and 1 author claim");
      // The choose rule's promise, checked on the data: the chosen record keeps every caveat the record from before had.
      t.check(c.limits >= b.limits && c.counter_evidence >= b.counter_evidence && c.overclaims >= b.overclaims, equals(true)).label(
        "chosen record keeps the limits, counter_evidence and overclaim flags from before the critic",
      );
      t.check(c.author_claims >= b.author_claims - (out.critic?.overstated_claims_sent ?? 0), equals(true)).label(
        "chosen record keeps its author claims, less those the critic called overstated",
      );
      const before = out.coverage?.before;
      const chosen = out.coverage?.chosen;
      t.check([...(before?.runs_failed ?? ["not judged"]), ...(chosen?.runs_failed ?? ["not judged"])].join(", ") || "all judged", equals("all judged")).label(
        "every judge run finished",
      );
      if (!before || !chosen) return;
      reportGrade(t, paper, before, "before the critic");
      reportGrade(t, paper, chosen, "chosen");
      const mark = MUST_COVERAGE_PASS[paper];
      t.check(chosen.must.score, satisfies((s: number) => s >= mark, `voted must coverage at least ${mark}`)).label("must coverage pass mark");
      const floor = before.must.score - criticTolerance(chosen.must.items);
      t.check(chosen.must.score, satisfies((s: number) => s >= floor - 1e-9, `at least ${floor.toFixed(3)} (before the critic, less one item)`)).label(
        "chosen record covers no less than the one before the critic",
      );
      t.score({
        score: out.critic?.revised_used ? 1 : 0,
        metadata: { ...out.critic, must_gain: chosen.must.score - before.must.score, should_gain: chosen.should.score - before.should.score, before_counts: b },
      }).label("revised record used (informational)");
      t.score({ score: out.final.verified_items / Math.max(1, out.final.verified_items + c.dropped), metadata: { ...c, verified_items: out.final.verified_items } }).label("kept after drops");
    },
  }),
);
