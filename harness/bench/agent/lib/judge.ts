import type { WorkflowToolContext } from "eve/tools";
import type { PaperKey } from "./cases";
import { type CoverageGrade, JudgeOutput } from "./coverage";
import { coveragePrompt, gradeCoverage, loadReference } from "./steps";

/**
 * One judge turn on one record, from a workflow body: the paper's reference list, the judge's verdicts on its "must"
 * items, and the grade. Each call opens a fresh judge session, so no record is judged in the light of another.
 */
export async function judgeRecord(ctx: Pick<WorkflowToolContext, "agent" | "abortSignal">, key: PaperKey, recordJson: string): Promise<CoverageGrade | { failed: string }> {
  const reference = await loadReference(key);
  const turn = await (await ctx.agent("judge").send(await coveragePrompt(recordJson, reference), { outputSchema: JudgeOutput, signal: ctx.abortSignal })).result();
  if (turn.status !== "completed" || !turn.data) return { failed: turn.status === "completed" ? "no_data" : turn.status };
  return gradeCoverage(reference, turn.data);
}
