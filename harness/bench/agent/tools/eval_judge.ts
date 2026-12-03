import { defineWorkflowTool } from "eve/tools";
import { z } from "zod";
import { PAPERS } from "../lib/cases";
import { judgeRecord } from "../lib/judge";

/** The coverage judge alone, JUDGE_RUNS times, on a record the eval passes in (a saved record): no reader, no critic. */
export default defineWorkflowTool({
  description: "Grade a saved record's coverage of its paper's reference list with the coverage judge.",
  inputSchema: z.object({ paper: z.enum(PAPERS), record_json: z.string() }),
  async execute({ paper, record_json }, ctx) {
    "use workflow";
    return { finished: true as const, coverage: await judgeRecord(ctx, paper, record_json) };
  },
});
