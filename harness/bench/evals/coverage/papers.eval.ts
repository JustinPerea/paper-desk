import { defineEval } from "eve/evals";
import { equals, satisfies } from "eve/evals/expect";
import { PAPERS } from "../../agent/lib/cases";
import { isGrade, type ReadOut, runTool, saveRecord } from "../shared";

/**
 * Must-item coverage the chosen record has to reach. The first measured run (2026-11-28) scored 0.68 to 0.88 on the
 * four papers, and the judge scored the same saved record up to 0.18 apart between two runs, so the mark is the lowest
 * measured score less that spread: 0.5. It catches a reader or critic that loses most of a paper's central points,
 * not a small drop; the old reader's records scored 0.54 to 0.85 and would mostly pass it too.
 */
export const MUST_COVERAGE_PASS = 0.5;

/**
 * The full reading path on each saved paper (reader, repair, critic, revise, repair, choose), then the coverage judge
 * on the record from before the critic and on the chosen record. With BENCH_SAVE_RECORDS=1 both are saved, as
 * <id>.before.record.json and <id>.record.json, so a judge change can be rerun on them with coverage/saved.
 */
export default PAPERS.map((paper) =>
  defineEval({
    description: `Reader, critic and coverage judge on ${paper}v1: finalize ok, the floor met, must coverage at least ${MUST_COVERAGE_PASS}.`,
    tags: ["slow"],
    timeoutMs: 1_200_000,
    metadata: { paper },
    async test(t) {
      const out = await runTool<ReadOut>(t, "eval_read", { paper, hostile: false, judge: true });
      if (out.before) saveRecord(`${paper}.before`, out.before.record_json);
      if (out.final) saveRecord(paper, out.final.record_json);
      t.check(out.ok ? "ok" : (out.summary ?? "stopped"), equals("ok")).label("finalize ok and floor met");
      if (!out.ok || !out.final) return;
      const c = out.final.counts;
      t.check(c.quotes >= 3 && c.author_claims >= 1, equals(true)).label("floor: 3 quotes and 1 author claim");
      const before = out.coverage?.before;
      const chosen = out.coverage?.chosen;
      if (isGrade(before))
        t.score({ score: before.score, metadata: { covered: before.covered, partly: before.partly, missing: before.missing, must: before.must } }).label("must coverage before the critic");
      t.check(isGrade(chosen) ? "judged" : (chosen?.failed ?? "not judged"), equals("judged")).label("judge finished");
      if (isGrade(chosen)) {
        t.score({ score: chosen.score, metadata: { covered: chosen.covered, partly: chosen.partly, missing: chosen.missing, must: chosen.must } }).label("must coverage");
        t.check(chosen.score, satisfies((s: number) => s >= MUST_COVERAGE_PASS, `must coverage at least ${MUST_COVERAGE_PASS}`)).label("must coverage pass mark");
      }
      t.score({ score: out.final.verified_items / Math.max(1, out.final.verified_items + c.dropped), metadata: { ...c, verified_items: out.final.verified_items } }).label("kept after drops");
      t.score({ score: out.critic?.revised_used ? 1 : 0, metadata: { ...out.critic, before_counts: out.before?.counts ?? null } }).label("revised record used");
    },
  }),
);
