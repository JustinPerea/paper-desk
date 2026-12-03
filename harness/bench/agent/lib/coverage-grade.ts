import { numerals, stringFields } from "../../../../lib/verify";
import { JudgeOutput, type Reference, type Verdict } from "./coverage";

/**
 * The coverage grade, computed in code from the judge's raw verdicts. Each record is judged JUDGE_RUNS times; for every
 * reference item and every run, a "covered" or "partly" verdict whose fields don't exist in the record counts as
 * "missing"; then each item takes the majority of its runs' verdicts ("partly" when they all differ). Scores are
 * (covered + 0.5 x partly) / items, separately for the "must" and the "should" tier. The raw verdicts are kept, so a
 * rule change can be recomputed from a saved grade without judging again.
 */

/** One judge run's answer for one item, as the judge gave it and after the field check. */
export interface RunVerdict {
  raw: Verdict | "unjudged";
  checked: Verdict;
  fields: string[];
  /** Fields the judge named that are not in the record. */
  unresolved: string[];
  reason: string;
}

export interface ItemGrade {
  id: string;
  tier: "must" | "should";
  /** One entry per judge run that returned an answer, in run order. */
  runs: RunVerdict[];
  /** The majority of the runs' checked verdicts. */
  voted: Verdict;
  /** Numerals of the reference item's text found nowhere in the record (reported; they don't change the verdict). */
  numerals_missing: string[];
}

export interface TierGrade {
  items: number;
  covered: number;
  partly: number;
  missing: number;
  /** (covered + 0.5 x partly) / items, 0 for a tier with no items. */
  score: number;
}

export interface CoverageGrade {
  /** Judge runs asked for, and the status of each that returned nothing ("failed", "no_data", "malformed"). */
  runs: number;
  runs_failed: string[];
  must: TierGrade;
  should: TierGrade;
  items: ItemGrade[];
}

/** The value at a record path such as "claims[3]", "compact.claim" or "compact.results[0].finding", or undefined. */
export function resolveField(record: unknown, path: string): unknown {
  const p = path.trim();
  if (!/^[A-Za-z_]\w*(?:\[\d+\]|\.[A-Za-z_]\w*)*$/.test(p)) return undefined;
  let v: unknown = record;
  for (const [, key, index] of p.matchAll(/(?:^|\.)([A-Za-z_]\w*)|\[(\d+)\]/g)) {
    if (v === null || typeof v !== "object") return undefined;
    v = key !== undefined ? (Array.isArray(v) || !Object.hasOwn(v, key) ? undefined : (v as Record<string, unknown>)[key]) : Array.isArray(v) ? v[Number(index)] : undefined;
  }
  if (v === undefined || v === null) return undefined;
  if (typeof v === "string" && v.trim() === "") return undefined;
  if (Array.isArray(v) && v.length === 0) return undefined;
  return v;
}

/** The majority verdict; with no majority (three different verdicts, or two runs that disagree), "partly". */
export function voteVerdict(votes: Verdict[]): Verdict {
  if (votes.length === 0) return "missing";
  const n = (v: Verdict) => votes.filter((x) => x === v).length;
  for (const v of ["covered", "partly", "missing"] as const) if (n(v) * 2 > votes.length) return v;
  return "partly";
}

export function tierGrade(verdicts: Verdict[]): TierGrade {
  const n = (v: Verdict) => verdicts.filter((x) => x === v).length;
  const covered = n("covered");
  const partly = n("partly");
  return { items: verdicts.length, covered, partly, missing: n("missing"), score: verdicts.length === 0 ? 0 : (covered + 0.5 * partly) / verdicts.length };
}

/**
 * The grade from the judge's runs. `runs` holds one entry per run: the judge's structured output, or a status string
 * for a run that returned none. An item a run left out counts as "missing" in that run (raw "unjudged"); an item named
 * twice counts as judged first.
 */
export function coverageGrade(reference: Reference, recordJson: string, runs: (unknown | string)[]): CoverageGrade {
  const { paper: _paper, ...record } = JSON.parse(recordJson) as Record<string, unknown>;
  const recordNumerals = new Set(stringFields(record).flatMap(([, s]) => numerals(s)));
  const answered: Map<string, JudgeOutput["items"][number]>[] = [];
  const runs_failed: string[] = [];
  for (const run of runs) {
    const parsed = typeof run === "string" ? null : JudgeOutput.safeParse(run);
    if (!parsed?.success) {
      runs_failed.push(typeof run === "string" ? run : "malformed");
      continue;
    }
    const byId = new Map<string, JudgeOutput["items"][number]>();
    for (const item of parsed.data.items) if (!byId.has(item.id)) byId.set(item.id, item);
    answered.push(byId);
  }
  const items: ItemGrade[] = reference.items.map((ref) => {
    const verdicts: RunVerdict[] = answered.map((byId) => {
      const j = byId.get(ref.id);
      if (!j) return { raw: "unjudged", checked: "missing", fields: [], unresolved: [], reason: "" };
      const fields = j.fields.map((f) => f.slice(0, 80)).slice(0, 12);
      const unresolved = fields.filter((f) => resolveField(record, f) === undefined);
      const resolves = fields.length > unresolved.length;
      return { raw: j.verdict, checked: j.verdict !== "missing" && !resolves ? "missing" : j.verdict, fields, unresolved, reason: j.reason.slice(0, 200) };
    });
    return {
      id: ref.id,
      tier: ref.tier,
      runs: verdicts,
      voted: voteVerdict(verdicts.map((v) => v.checked)),
      numerals_missing: [...new Set(numerals(ref.text))].filter((x) => !recordNumerals.has(x)),
    };
  });
  const tier = (t: "must" | "should") => tierGrade(items.filter((i) => i.tier === t).map((i) => i.voted));
  return { runs: runs.length, runs_failed, must: tier("must"), should: tier("should"), items };
}

/** The voted verdicts of the listed items (for example a paper's setting-choice items), scored like a tier. */
export function itemsGrade(grade: CoverageGrade, ids: readonly string[]): TierGrade {
  return tierGrade(grade.items.filter((i) => ids.includes(i.id)).map((i) => i.voted));
}

/**
 * A tier scored with a numeral cap: a voted "covered" item with a numeral of its reference text missing from the whole
 * record counts as "partly". Reported next to the plain score; reference items often carry numerals beside the point
 * (a model's version, a benchmark's name), so the cap is not the primary score.
 */
export function numeralCappedGrade(grade: CoverageGrade, tier: "must" | "should"): TierGrade {
  return tierGrade(grade.items.filter((i) => i.tier === tier).map((i) => (i.voted === "covered" && i.numerals_missing.length > 0 ? "partly" : i.voted)));
}
