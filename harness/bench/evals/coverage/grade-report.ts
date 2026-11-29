import type { EveEvalContext } from "eve/evals";
import { type PaperKey, SETTING_CHOICE_ITEMS } from "../../agent/lib/cases";
import { type CoverageGrade, itemsGrade, numeralCappedGrade, type TierGrade } from "../../agent/lib/coverage-grade";

/** A tier's counts for an eval's metadata. */
export const tierMeta = (g: TierGrade) => ({ items: g.items, covered: g.covered, partly: g.partly, missing: g.missing });

/** Every item's raw verdict per judge run, its verdict after the field check, and the voted verdict. */
export const verdictMeta = (g: CoverageGrade) =>
  g.items.map((i) => ({ id: i.id, tier: i.tier, raw: i.runs.map((r) => r.raw), checked: i.runs.map((r) => r.checked), voted: i.voted, numerals_missing: i.numerals_missing }));

/**
 * The scores both coverage evals report for one grade: must and should coverage (voted), the numeral-capped must
 * score in metadata, and the paper's setting-choice items when it has any. `label` names the record ("before the
 * critic", "chosen" or "saved").
 */
export function reportGrade(t: EveEvalContext, paper: PaperKey, g: CoverageGrade, label: string): void {
  t.score({ score: g.must.score, metadata: { ...tierMeta(g.must), numeral_capped: numeralCappedGrade(g, "must").score, runs: g.runs, runs_failed: g.runs_failed, verdicts: verdictMeta(g) } }).label(
    `must coverage (${label})`,
  );
  t.score({ score: g.should.score, metadata: { ...tierMeta(g.should), numeral_capped: numeralCappedGrade(g, "should").score } }).label(`should coverage (${label})`);
  const setting = SETTING_CHOICE_ITEMS[paper];
  if (setting) {
    const s = itemsGrade(g, setting);
    t.score({ score: s.score, metadata: { items: setting, voted: g.items.filter((i) => setting.includes(i.id)).map((i) => i.voted) } }).label(`setting choice (${label})`);
  }
}
