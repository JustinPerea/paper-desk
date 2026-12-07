import { defineWorkflowTool } from "eve/tools";
import { getWorkflowMetadata } from "eve/workflow";
import { z } from "zod";
import { ScriptOutput } from "../../lib/script-schema";
import {
  checkDate,
  checkNight,
  checkOutput,
  checkScriptOutput,
  checkPick,
  checkRunner,
  chooseRecord,
  claimNight,
  fetchCandidates,
  fetchPaperText,
  finalizeRecord,
  openNightPr,
  releaseNight,
  refreshNightLock,
  releaseNightLock,
  reviewNotes,
  scriptBrief,
  takeNightLock,
  type PaperText,
} from "../lib/night-steps";
import { Pick, pickerPrompt, SCRIPT_REPAIRS, scriptRepairPrompt } from "../lib/prompts";
import { readPaper } from "../lib/read-flow";
import { addNightVideo } from "../lib/video-flow";

/**
 * The token that marks this run's lock commits. The workflow run's id is the same on every replay and every step retry
 * of one run, so a retried take finds its own lock. Outside a workflow run (the tests call execute directly) there is
 * no id, so a random one stands in for the call.
 */
function runToken(): string {
  try {
    return getWorkflowMetadata().workflowRunId;
  } catch {
    return crypto.randomUUID();
  }
}

/** How many of the picker's ranked papers to try before giving up (a paper may have no HTML). */
const TRY_PAPERS = 3;

/**
 * One night: candidates from arXiv, the picker, the reader and the verifier (one repair round), the critic and the
 * reader's revise turn (one more repair round), the choose rule and the floor, then a PR with the verified record,
 * and, when the script passed, the video the renderer subagent makes from it.
 * Everything the root model sees is built here from counts and ids, never the reader's or the critic's prose.
 * A workflow tool, so the MCP channel does not publish it.
 */
export default defineWorkflowTool({
  description:
    "Read tonight's paper (or the arXiv id Justin names) and open a pull request with the verified record and the video script. Returns the PR number, its head commit, whether anything verified, whether it's ready to publish, and a summary built from counts.",
  inputSchema: z.object({
    date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
    arxiv_id: z
      .string()
      .regex(/^\d{4}\.\d{4,5}$/)
      .optional()
      .describe("Only when Justin names a paper; otherwise tonight's feed is used."),
  }),
  async execute({ date, arxiv_id }, ctx) {
    "use workflow";
    await checkRunner(ctx.session.auth.current);
    await checkDate(date, arxiv_id !== undefined);
    // Every run of a date, scheduled or Justin's rerun, takes the date's lock first, so two runs can't go at once. It is
    // released on every way out: a result, a refusal, a thrown step.
    const token = runToken();
    const taken = await takeNightLock(date, token);
    if (taken === null) return nothingTonight(`Another run of night ${date} is in progress. Try again once it ends.`);
    // The run's current lock commit; each heartbeat replaces it.
    let lock: string = taken;
    // Set when a heartbeat finds another run holding the lock: the lock is no longer ours to release.
    let lockLost = false;
    // The heartbeat, at each step boundary: restarts the lock's age so a long run is never taken for a dead one.
    const beat = async () => {
      try {
        lock = await refreshNightLock(date, lock, token);
      } catch (e) {
        lockLost = true;
        throw e;
      }
    };
    try {
      const night = await checkNight(date);
      if (night.published) return nothingTonight(`Night ${date} is already published.`);
      // A rerun Justin asks for (arxiv_id) reuses the night's branch and PR. The scheduled run claims the branch
      // atomically first, so it never starts on one that exists.
      if (night.open_pr !== null && !arxiv_id)
        return nothingTonight(`Night ${date} already has PR #${night.open_pr} open. Close it and delete night/${date} to rerun, or name a paper.`);
      let claimed: string | null = null;
      if (!arxiv_id) {
        claimed = await claimNight(date);
        if (claimed === null)
          return nothingTonight(`Night ${date} already has a branch, from another run or a failed one. Delete night/${date} or name a paper to rerun.`);
      }
      const stop = async (summary: string) => {
        if (claimed !== null) await releaseNight(date, claimed);
        return nothingTonight(summary);
      };

      try {
        // 1. Candidates and the pick.
        let ranked: string[];
        let pickReasons = "";
        if (arxiv_id) {
          ranked = [arxiv_id];
          pickReasons = "Named by Justin.";
        } else {
          const candidates = await fetchCandidates();
          if (candidates.length === 0) return await stop("arXiv's feed has no new, unread papers tonight.");
          const picker = ctx.agent("picker");
          const picked = await (await picker.send(pickerPrompt(candidates), { outputSchema: Pick, signal: ctx.abortSignal })).result();
          if (picked.status !== "completed" || !picked.data) return await stop(`The picker didn't finish (${picked.status}).`);
          const checked = await checkPick(picked.data as Pick, candidates);
          ranked = checked.ranked;
          if (ranked.length === 0) return await stop("The picker returned no id from tonight's list.");
          pickReasons = checked.reasons;
        }
        await beat();

        // 2. The first ranked paper whose arXiv HTML is there and parses well. A named paper is the only one tried. The stop
        // message holds ids and numbers only, never paper text.
        let paper: PaperText | null = null;
        const noHtml: string[] = [];
        const tooPoor: string[] = [];
        for (const id of ranked.slice(0, TRY_PAPERS)) {
          const loaded = await fetchPaperText(id);
          if (loaded.ok) {
            paper = loaded.paper;
            break;
          }
          if (loaded.reason === "low_coverage")
            tooPoor.push(`The page for ${id} could not be parsed well enough (${loaded.percent}% of its text captured, ${loaded.needed}% needed).`);
          else noHtml.push(id);
        }
        if (!paper) return await stop([noHtml.length ? `No arXiv HTML for ${noHtml.join(", ")}.` : "", ...tooPoor].filter(Boolean).join(" "));

        await beat();

        // 3. The reader (draft and repair), the critic, the reader's revise turn (and repair), the choose rule and the
        // floor (lib/read-flow.ts). The critic's notes reach only the reader; this body gets back its counts.
        const read = await readPaper(ctx, paper, {
          check: checkOutput,
          finalize: (ref, output) => finalizeRecord(ref, output, pickReasons),
          notes: reviewNotes,
          choose: chooseRecord,
        });
        if (!read.ok) return await stop(read.summary);
        const { final, critic } = read;
        await beat();
        // 5. The script, from the verified record only, with one repair round.
        const writer = ctx.agent("scriptwriter");
        let script = { ok: false, problems: "", codes: ["not_run"], scriptJson: null as string | null };
        const brief = await scriptBrief(final.recordJson);
        const draft = await (await writer.send(brief, { outputSchema: ScriptOutput, signal: ctx.abortSignal })).result();
        if (draft.status === "completed" && draft.data) {
          script = await checkScriptOutput(final.recordJson, draft.data);
          for (let round = 0; round < SCRIPT_REPAIRS && !script.ok; round++) {
            const fixed = await (await writer.send(scriptRepairPrompt(script.problems), { outputSchema: ScriptOutput, signal: ctx.abortSignal })).result();
            if (fixed.status !== "completed" || !fixed.data) break;
            script = await checkScriptOutput(final.recordJson, fixed.data);
          }
        }

        await beat();
        const pr = await openNightPr(date, paper.ref, final.recordJson, final.verificationJson, script, final.counts);
        // 6. The video, from the script that passed (lib/video-flow.ts). It can add a commit, so head_sha comes from it.
        await beat();
        const video = script.ok ? await addNightVideo(ctx, date, pr) : { head_sha: pr.head_sha, note: "" };
        const c = final.counts;
        return {
          pr: pr.number,
          url: pr.url,
          head_sha: video.head_sha,
          verified: true,
          ready_to_publish: script.ok,
          summary:
            `${paper.ref.arxiv_id}${paper.ref.version}: ${c.quotes} quotes, ${c.claims} claims, ${c.numbers} numbers, ${c.limits} limits and ${c.counter_evidence} counter-evidence entries verified; ${c.dropped} items dropped.` +
            (critic.status === "not_run" && critic.error === null
              ? " The critic pass is off."
              : ` The critic listed ${critic.missing_listed + critic.overstated_listed} points and the revised record was ${critic.revised_used ? "used" : "not used"}.`) +
            (paper.truncated ? " The paper was longer than the reader's budget and was cut." : "") +
            (script.ok ? " The script passed its check." : ` The script failed its check (${script.codes.join(", ")}), so the PR stays open.`) +
            video.note,
        };
      } catch (e) {
        try {
          if (claimed !== null && !lockLost) await releaseNight(date, claimed);
        } catch {
          // Keep the original error if cleanup fails.
        }
        throw e;
      }
    } finally {
      if (!lockLost) await releaseNightLock(date, lock);
    }
  },
});

function nothingTonight(summary: string) {
  return { pr: null, url: null, head_sha: null, verified: false, ready_to_publish: false, summary };
}
