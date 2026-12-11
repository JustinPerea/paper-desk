/**
 * Checks of the typed slots in the extractor's declared blocks (lib/acceptance-registry.ts reads them), one function
 * per slot type that needs more than its pattern.
 */
import { lstatSync } from "node:fs";
import { join } from "node:path";

/**
 * Why `rel` is not a regular file of the bundle at `dir`, or null if it is: a relative path of non-empty components,
 * none "." or "..", with no symbolic link at any step and a regular file at the end.
 */
export function bundlePathProblem(dir: string, rel: string): string | null {
  if (rel === "") return "an empty path";
  if (rel.startsWith("/") || rel.includes("\\")) return `"${rel}" is not a relative path with "/" between its parts`;
  const parts = rel.split("/");
  if (parts.some((p) => p === "" || p === "." || p === "..")) return `"${rel}" has an empty, "." or ".." part`;
  let at = dir;
  for (const [i, p] of parts.entries()) {
    at = join(at, p);
    let st;
    try {
      st = lstatSync(at);
    } catch {
      return `"${rel}" is not in the bundle (${parts.slice(0, i + 1).join("/")} is missing)`;
    }
    if (st.isSymbolicLink()) return `"${rel}" goes through a symbolic link (${parts.slice(0, i + 1).join("/")})`;
    if (i < parts.length - 1 && !st.isDirectory()) return `"${rel}": ${parts.slice(0, i + 1).join("/")} is not a folder`;
    if (i === parts.length - 1 && !st.isFile()) return `"${rel}" is not a regular file`;
  }
  return null;
}
