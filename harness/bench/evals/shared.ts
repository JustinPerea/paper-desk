import { mkdirSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import type { EveEvalContext } from "eve/evals";
import type { CriticCounts, RecordCounts } from "../../../agent/lib/night-core";
import type { CoverageGrade } from "../agent/lib/coverage-grade";
import type { BenchNotes, DraftGrade, RecordGrade } from "../agent/lib/steps";

/**
 * Sends the mock root a request for one bench tool and returns that tool's output. The output comes from the recorded
 * tool call, not the root's reply, so a mock that garbles its reply can't change a grade.
 */
export async function runTool<T>(t: EveEvalContext, tool: string, input: unknown): Promise<T> {
  const turn = await t.send(JSON.stringify({ tool, input }));
  t.succeeded();
  t.noFailedCalls();
  const output = turn.requireToolCall(tool).output as T;
  // Token spend as the session stream records it: one line per usage.recorded fact, with what owns it.
  for (const e of turn.events as readonly { type: string; data?: { owner?: unknown; kind?: string; usage?: unknown } }[]) {
    if (e.type === "usage.recorded") t.log(`usage.recorded ${JSON.stringify({ owner: e.data?.owner, kind: e.data?.kind, usage: e.data?.usage })}`);
  }
  t.log(`${tool} output: ${JSON.stringify(output)}`);
  return output;
}

/** What eval_read returns (agent/tools/eval_read.ts). */
export type ReadOut = {
  finished: true;
  ok: boolean;
  /** CRITIC_PASS as the run saw it. */
  critic_pass: boolean;
  summary: string | null;
  truncated: boolean;
  draft: DraftGrade | null;
  repair_sent: boolean;
  before: { counts: RecordCounts; verified_items: number; floor_ok: boolean; record_json: string } | null;
  after: { ok: true; counts: RecordCounts; verified_items: number; floor_ok: boolean; record_json: string } | { ok: false; error: string } | null;
  critic: CriticCounts | null;
  review: (Omit<BenchNotes, "message">) | null;
  final: ({ counts: RecordCounts; verified_items: number; record_json: string } & RecordGrade) | null;
  coverage: { before: CoverageGrade; chosen: CoverageGrade | null } | null;
};


/**
 * With BENCH_SAVE_RECORDS=1, a finalized record goes to <BENCH_RECORDS_DIR>/<name>.record.json. The directory
 * defaults to baseline/ and, when relative, resolves against the working directory (run the bench from harness/bench).
 * reader/papers uses this default to refresh the old reader's baseline; coverage/papers uses coverageSaveDir instead.
 */
export function saveRecord(name: string, recordJson: string): string | null {
  if (process.env.BENCH_SAVE_RECORDS !== "1") return null;
  const dir = resolve(process.cwd(), process.env.BENCH_RECORDS_DIR || "baseline");
  mkdirSync(dir, { recursive: true });
  const file = resolve(dir, `${name}.record.json`);
  writeFileSync(file, recordJson);
  return file;
}

/**
 * Where coverage/papers saves, or why it can't: null dir and null error when saving is off. Saving needs an explicit
 * BENCH_RECORDS_DIR that is not baseline/, because <id>.record.json there would overwrite the old reader's records
 * that coverage/saved grades. Checked before the run starts, so a wrong setting costs nothing.
 */
export function coverageSaveDir(env: Record<string, string | undefined>, cwd: string): { dir: string | null; error: string | null } {
  if (env.BENCH_SAVE_RECORDS !== "1") return { dir: null, error: null };
  const raw = env.BENCH_RECORDS_DIR?.trim();
  if (!raw) return { dir: null, error: "BENCH_SAVE_RECORDS=1 needs BENCH_RECORDS_DIR (not baseline/)" };
  const dir = resolve(cwd, raw);
  if (dir === resolve(cwd, "baseline")) return { dir: null, error: "BENCH_RECORDS_DIR must not be baseline/: it holds the old reader's records" };
  return { dir, error: null };
}

/**
 * coverage/papers' files for one paper: <id>.before.record.json (the record from before the critic),
 * <id>.record.json (the chosen record) and <id>.coverage.json (both grades with every judge run's raw verdicts, the
 * voted verdicts and the choose rule's outcome). Each is written when it exists, so a night that stopped still leaves
 * what it had. Returns the paths written.
 */
export function saveCoverageRun(dir: string, paper: string, out: ReadOut): string[] {
  mkdirSync(dir, { recursive: true });
  const written: string[] = [];
  const put = (name: string, text: string) => {
    const file = resolve(dir, name);
    writeFileSync(file, text);
    written.push(file);
  };
  if (out.before) put(`${paper}.before.record.json`, out.before.record_json);
  if (out.final) put(`${paper}.record.json`, out.final.record_json);
  const coverage = {
    arxiv_id: paper,
    ok: out.ok,
    revised_used: out.critic?.revised_used ?? false,
    choose_reason: out.critic?.choose_reason ?? null,
    critic_status: out.critic?.status ?? null,
    before: out.coverage?.before ?? null,
    chosen: out.coverage?.chosen ?? null,
  };
  put(`${paper}.coverage.json`, JSON.stringify(coverage, null, 2) + "\n");
  return written;
}
