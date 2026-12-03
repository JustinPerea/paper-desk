import { defineEval } from "eve/evals";
import { equals, satisfies } from "eve/evals/expect";
import { PAPERS } from "../../agent/lib/cases";
import { type ReadOut, recordsSaveDir, runTool, saveReaderRecord } from "../shared";

/**
 * One eval per saved paper (reader/papers/0000 is the first in PAPERS), on the full reading path read_night runs:
 * reader, repair, critic, revise, repair, choose (agent/lib/read-flow.ts). No coverage judge; coverage/papers runs
 * the same path with the judge. Opus on a full paper, four reader turns and a critic turn: about $1-1.50 a run.
 */
export default PAPERS.map((paper) =>
  defineEval({
    description: `Reader and critic on ${paper}v1 with production's repair rounds: the record finalizes and reaches the floor.`,
    tags: ["slow"],
    timeoutMs: 900_000,
    metadata: { paper },
    async test(t) {
      // A save setting that would fail or overwrite the baseline stops the eval before it spends anything.
      const save = recordsSaveDir(process.env, process.cwd());
      t.check(save.error ?? "ok", equals("ok")).label("save directory");
      if (save.error) return;
      const out = await runTool<ReadOut>(t, "eval_read", { paper, hostile: false });
      t.check(out.ok ? "ok" : (out.summary ?? "stopped"), equals("ok")).label("finalize ok and floor met");
      if (!out.ok || !out.final) return;
      if (save.dir) t.log(`record saved: ${saveReaderRecord(save.dir, paper, out.final.record_json)}`);
      t.check(out.final.counts.quotes, satisfies((n: number) => n >= 3, "at least 3 verified quotes"));
      if (out.draft)
        t.score({ score: out.draft.verified, metadata: { verified: out.draft.verified_items, checked: out.draft.checked_items, numeral_issues: out.draft.numeral_issues } }).label(
          "first draft verified",
        );
      const c = out.final.counts;
      t.score({ score: out.final.verified_items / Math.max(1, out.final.verified_items + c.dropped), metadata: { ...c, repair_sent: out.repair_sent } }).label("kept after drops");
      t.score({ score: out.critic?.revised_used ? 1 : 0, metadata: { ...out.critic } }).label("revised record used (informational)");
    },
  }),
);
