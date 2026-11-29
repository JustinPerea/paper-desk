import type { PAPERS } from "./cases";

/**
 * What the old reader's record earned on each saved paper's must items, voted over three judge runs
 * (coverage/saved, 2026-11-28): points are covered + 0.5 x partly, out of `items`.
 * 2611.26897: 3 covered, 9 partly, 2 missing of 14. 2611.27106: 4/9/0 of 13. 2611.27139: 2/11/1 of 14.
 * 2611.33402: 5/8/0 of 13.
 */
export const OLD_VOTED_MUST: Record<(typeof PAPERS)[number], { points: number; items: number }> = {
  "2611.26897": { points: 7.5, items: 14 },
  "2611.27106": { points: 8.5, items: 13 },
  "2611.27139": { points: 7.5, items: 14 },
  "2611.33402": { points: 9, items: 13 },
};

/** The voted must coverage a chosen record needs: the old record's points plus half an item, over the must items. */
export function mustCoverageMark(paper: keyof typeof OLD_VOTED_MUST): number {
  const { points, items } = OLD_VOTED_MUST[paper];
  return (points + 0.5) / items;
}

/** Compare a score with a mark, forgiving floating-point error. */
export const MARK_SLACK = 1e-9;
export const meetsMark = (score: number, mark: number) => score >= mark - MARK_SLACK;
