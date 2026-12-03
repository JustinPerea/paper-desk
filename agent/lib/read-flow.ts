import type { AgentSession, WorkflowToolContext } from "eve/tools";
import { ReaderOutput } from "../../lib/reader-schema";
import type { CriticCounts, CriticRun, Finalized, PaperRef, PaperText } from "./night-core";
import { CRITIC_PASS, type CriticNotes, CriticOutput, criticPrompt, readerPrompt } from "./prompts";

/**
 * Reading one paper into a record, shared by read_night and the eval bench so both run the same sequence: the
 * reader's draft, one repair round when the verifier finds failures, finalize, the critic, the reader's revise turn
 * in the same session, one more repair round, finalize again, then the choose rule.
 *
 * This runs inside a workflow body, so it imports only zod schemas, prompts.ts and types. The steps come in as
 * arguments: eve registers only steps defined in the app being run, so production passes night-steps.ts and the bench
 * passes its own steps over saved pages.
 */

export type FinalizedOk = Extract<Finalized, { ok: true }>;

export interface ReadSteps<C extends { repair: string | null }, N extends CriticNotes = CriticNotes> {
  /** The repair message for a draft (null when everything verified); the bench adds its draft grade. */
  check(ref: PaperRef, output: unknown): Promise<C>;
  finalize(ref: PaperRef, output: unknown): Promise<Finalized>;
  /** The reader's revise message from the critic's output, checked against this paper's block ids. */
  notes(ref: PaperRef, critic: unknown): Promise<N>;
  /** The choose rule, the critic's counts in verification.json, and the floor. */
  choose(ref: PaperRef, before: Finalized, after: Finalized | null, critic: CriticRun): Promise<{ final: Finalized; critic: CriticCounts; stop: string | null }>;
}

/**
 * `review` is what the notes step returned without its message: counts in production, plus the bench's own flags.
 * The message, the only place the critic's text is, stays inside readPaper.
 */
export type ReadOutcome<C, N extends CriticNotes = CriticNotes> =
  | { ok: false; summary: string; first_check: C | null; before: Finalized | null; after: Finalized | null; critic: CriticCounts | null; review: Omit<N, "message"> | null }
  | { ok: true; final: FinalizedOk; first_check: C; before: FinalizedOk; after: Finalized | null; critic: CriticCounts; review: Omit<N, "message"> | null };

type Ctx = Pick<WorkflowToolContext, "agent" | "abortSignal">;

/** "no_data" when a turn completed without structured output, otherwise eve's status. */
const turnStatus = (r: { status: string; data?: unknown }) => (r.status === "completed" && !r.data ? "no_data" : r.status);

export async function readPaper<C extends { repair: string | null }, N extends CriticNotes = CriticNotes>(
  ctx: Ctx,
  paper: PaperText,
  steps: ReadSteps<C, N>,
  options: { critic: boolean } = { critic: CRITIC_PASS },
): Promise<ReadOutcome<C, N>> {
  // Called as plain functions, never as methods of `steps`: a step called as a method gets the steps object as `this`,
  // and the workflow runtime fails the step because it can't serialize the other functions on it.
  const { check, finalize, notes: reviewNotes, choose } = steps;
  const reader = ctx.agent("reader");
  const turn = async (session: AgentSession, message: string) =>
    (await session.send(message, { outputSchema: ReaderOutput, signal: ctx.abortSignal })).result();
  const fail = (summary: string, rest: Partial<Omit<Extract<ReadOutcome<C, N>, { ok: false }>, "ok" | "summary">> = {}) =>
    ({ ok: false as const, summary, first_check: null, before: null, after: null, critic: null, review: null, ...rest });

  // 1. The draft and one repair round.
  const first = await turn(reader, readerPrompt(paper));
  if (first.status !== "completed" || !first.data) return fail(`The reader didn't finish (${first.status}).`);
  let output: unknown = first.data;
  const first_check = await check(paper.ref, output);
  if (first_check.repair) {
    const second = await turn(reader, first_check.repair);
    if (second.status === "completed" && second.data) output = second.data;
  }
  const before = await finalize(paper.ref, output);
  if (!before.ok) return fail(`The record was malformed: ${before.error}`, { first_check, before });

  // 2. The critic reads the paper and the finalized record. Its notes go only to the reader, as a message built by
  // code; nothing it writes is returned from here except counts.
  const run: CriticRun = {
    status: "not_run",
    missing_listed: 0,
    overstated_listed: 0,
    missing_sent: 0,
    overstated_sent: 0,
    overstated_claims_sent: 0,
    overstated_numbers_sent: 0,
    overstated_compact_results_sent: 0,
    revise_status: "not_run",
    revise_repair_sent: false,
    error: null,
  };
  let stage: "critic" | "notes" | "revise" = "critic";
  let after: Finalized | null = null;
  let review: Omit<N, "message"> | null = null;
  // Anything that throws from here to the second finalize (a step that can't re-fetch the page, a send that rejects)
  // keeps the record from before: the critic pass may add to a night, never lose it. A cancelled run still stops.
  // With the critic pass off (CRITIC_PASS), nothing below runs and the counts say "not_run" with no error.
  if (options.critic) try {
    const critique = await (await ctx.agent("critic").send(criticPrompt(paper, before.recordJson), { outputSchema: CriticOutput, signal: ctx.abortSignal })).result();
    run.status = turnStatus(critique);
    if (critique.status === "completed" && critique.data) {
      stage = "notes";
      const { message, ...counts } = await reviewNotes(paper.ref, critique.data);
      review = counts;
      const notes = { message, ...counts };
      run.missing_listed = notes.missing_listed;
      run.overstated_listed = notes.overstated_listed;
      run.missing_sent = notes.missing_sent;
      run.overstated_sent = notes.overstated_sent;
      run.overstated_claims_sent = notes.overstated_claims_sent;
      run.overstated_numbers_sent = notes.overstated_numbers_sent;
      run.overstated_compact_results_sent = notes.overstated_compact_results_sent;
      // 3. The reader's revise turn, in its own session, then the same repair path as the draft.
      if (notes.message) {
        stage = "revise";
        const revised = await turn(reader, notes.message);
        run.revise_status = turnStatus(revised);
        if (revised.status === "completed" && revised.data) {
          let revisedOutput: unknown = revised.data;
          const revisedCheck = await check(paper.ref, revisedOutput);
          if (revisedCheck.repair) {
            run.revise_repair_sent = true;
            const fixed = await turn(reader, revisedCheck.repair);
            if (fixed.status === "completed" && fixed.data) revisedOutput = fixed.data;
          }
          after = await finalize(paper.ref, revisedOutput);
        }
      }
    }
  } catch (e) {
    if (ctx.abortSignal?.aborted) throw e;
    after = null;
    run.error = stage;
  }

  // 4. Choose, and stop under the floor.
  const chosen = await choose(paper.ref, before, after, run);
  if (chosen.stop !== null || !chosen.final.ok) return fail(chosen.stop ?? "The record was malformed.", { first_check, before, after, critic: chosen.critic, review });
  return { ok: true, final: chosen.final, first_check, before, after, critic: chosen.critic, review };
}
