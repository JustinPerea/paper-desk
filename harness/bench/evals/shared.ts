import { mkdirSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import type { EveEvalContext } from "eve/evals";
import type { CriticCounts, RecordCounts } from "../../../agent/lib/night-core";
import type { CoverageGrade } from "../agent/lib/coverage";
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
  summary: string | null;
  truncated: boolean;
  draft: DraftGrade | null;
  repair_sent: boolean;
  before: { counts: RecordCounts; verified_items: number; floor_ok: boolean; record_json: string } | null;
  after: { ok: true; counts: RecordCounts; verified_items: number; floor_ok: boolean; record_json: string } | { ok: false; error: string } | null;
  critic: CriticCounts | null;
  review: (Omit<BenchNotes, "message">) | null;
  final: ({ counts: RecordCounts; verified_items: number; record_json: string } & RecordGrade) | null;
  coverage: { before: CoverageGrade | { failed: string }; chosen: CoverageGrade | { failed: string } | null } | null;
};

export const isGrade = (g: CoverageGrade | { failed: string } | null | undefined): g is CoverageGrade => !!g && !("failed" in g);

/**
 * With BENCH_SAVE_RECORDS=1, a finalized record goes to <BENCH_RECORDS_DIR>/<name>.record.json. The directory
 * defaults to baseline/ and, when relative, resolves against the working directory (run the bench from harness/bench).
 */
export function saveRecord(name: string, recordJson: string): string | null {
  if (process.env.BENCH_SAVE_RECORDS !== "1") return null;
  const dir = resolve(process.cwd(), process.env.BENCH_RECORDS_DIR || "baseline");
  mkdirSync(dir, { recursive: true });
  const file = resolve(dir, `${name}.record.json`);
  writeFileSync(file, recordJson);
  return file;
}
