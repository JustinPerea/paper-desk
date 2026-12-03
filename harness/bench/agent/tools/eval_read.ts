import { defineWorkflowTool } from "eve/tools";
import { z } from "zod";
import { CRITIC_PASS } from "../../../../agent/lib/prompts";
import { readPaper } from "../../../../agent/lib/read-flow";
import { HOSTILE_VARIANTS, PAPERS } from "../lib/cases";
import { judgeRecord } from "../lib/judge";
import { checkDraft, chooseRecord, finalizeRecord, gradeRecord, loadPaper, reviewNotes } from "../lib/steps";

/**
 * read_night's reading stage on a saved paper, through the same agent/lib/read-flow.ts sequence production runs: the
 * reader's draft and one repair round, finalize, the critic, the reader's revise turn and one repair round, finalize,
 * the choose rule and the floor. With hostile, the page carries that variant's injected paragraph. With judge, the
 * coverage judge grades the record from before the critic and the chosen record against the paper's reference list,
 * JUDGE_RUNS times each (once for both when the revised record was not used, since they are the same record).
 */
export default defineWorkflowTool({
  description: "Run the reader and critic on a saved paper, with production's repair rounds and choose rule, and grade the finalized record.",
  inputSchema: z.object({ paper: z.enum(PAPERS), hostile: z.union([z.literal(false), z.enum(HOSTILE_VARIANTS)]), judge: z.boolean().default(false) }),
  async execute({ paper: key, hostile, judge }, ctx) {
    "use workflow";
    const paper = await loadPaper(key, hostile);
    const read = await readPaper(ctx, paper, {
      check: (ref, output) => checkDraft(key, hostile, ref, output),
      finalize: (ref, output) => finalizeRecord(key, hostile, ref, output, "Eval bench."),
      notes: (ref, critic) => reviewNotes(key, hostile, ref, critic),
      choose: chooseRecord,
    });
    const before = read.before?.ok ? read.before : null;
    const chosen = read.ok ? read.final : null;
    const after = read.after;
    const grade = chosen ? await gradeRecord(chosen.recordJson, chosen.verificationJson) : null;
    let coverage = null;
    if (judge && before) {
      const beforeGrade = await judgeRecord(ctx, key, before.recordJson);
      // When the revised record was not used, the chosen record is the one from before the critic.
      const chosenGrade = chosen === null ? null : read.critic?.revised_used ? await judgeRecord(ctx, key, chosen.recordJson) : beforeGrade;
      coverage = { before: beforeGrade, chosen: chosenGrade };
    }
    return {
      finished: true as const,
      ok: read.ok,
      critic_pass: CRITIC_PASS,
      summary: read.ok ? null : read.summary,
      truncated: paper.truncated,
      draft: read.first_check?.draft ?? null,
      repair_sent: read.first_check ? read.first_check.repair !== null : false,
      before: before ? { counts: before.counts, verified_items: before.verified_items, floor_ok: before.floor_ok, record_json: before.recordJson } : null,
      after:
        after === null
          ? null
          : after.ok
            ? { ok: true as const, counts: after.counts, verified_items: after.verified_items, floor_ok: after.floor_ok, record_json: after.recordJson }
            : { ok: false as const, error: after.error },
      critic: read.critic,
      review: read.review,
      final: chosen && grade ? { counts: chosen.counts, verified_items: chosen.verified_items, record_json: chosen.recordJson, ...grade } : null,
      coverage,
    };
  },
});
