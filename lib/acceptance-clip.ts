/**
 * The first `n` characters of `s`, counted in code points, with "…" when it is longer. Cutting at a UTF-16 index splits
 * a letter outside the BMP (𝒲 is two code units), and the half left over is a lone surrogate in the JSON report.
 */
export function clip(s: string, n: number): string {
  const cps = Array.from(s);
  return cps.length > n ? `${cps.slice(0, n).join("")}…` : s;
}

/** The first `n` characters of `s` in code points, with no mark. */
export function head(s: string, n: number): string {
  return Array.from(s).slice(0, n).join("");
}
