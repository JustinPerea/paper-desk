import type { WorkflowToolContext } from "eve/tools";
import type { PaperKey } from "./cases";
import { JUDGE_RUNS, JudgeOutput } from "./coverage";
import type { CoverageGrade } from "./coverage-grade";
import { coveragePrompt, gradeCoverage, loadReference } from "./steps";

/**
 * JUDGE_RUNS judge turns on one record, from a workflow body, then the grade from all of them (coverage-grade.ts).
 * Each turn opens a fresh judge session, so no verdict is given in the light of another or of another record. The
 * turns run one after another, so the later ones can read the first one's prompt from the provider's cache.
 */
export async function judgeRecord(ctx: Pick<WorkflowToolContext, "agent" | "abortSignal">, key: PaperKey, recordJson: string): Promise<CoverageGrade> {
  const reference = await loadReference(key);
  const prompt = await coveragePrompt(recordJson, reference);
  const runs: unknown[] = [];
  for (let i = 0; i < JUDGE_RUNS; i++) {
    const turn = await (await ctx.agent("judge").send(prompt, { outputSchema: JudgeOutput, signal: ctx.abortSignal })).result();
    runs.push(turn.status === "completed" && turn.data ? turn.data : turn.status === "completed" ? "no_data" : turn.status);
  }
  return gradeCoverage(reference, recordJson, runs);
}
