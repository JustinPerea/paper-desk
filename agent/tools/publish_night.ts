import { defineTool } from "eve/tools";
import { z } from "zod";
import { requireNightRunner } from "../lib/caller";
import { APP_LOGIN, gh, GitHubError, NIGHT_BRANCH, OWNER, REPO, repoPath } from "../lib/github";
import { checkNight } from "../lib/publish-check";
import { nightVideoProblems } from "../lib/video-io";

/**
 * The only side effect that publishes: merging a night PR. There is no human approval step (Justin's choice,
 * 2026-11-26): the merge happens only when the deterministic checks below pass, so the model can't publish
 * anything else. Justin reviews nights after they land and can revert one.
 */
/** The only files a night PR may change. video.mp4 is optional and must pass nightVideoProblems, which binds it to script.json. */
const NIGHT_FILES = ["record.json", "verification.json", "script.json", "video.mp4"];
const SHA_RE = /^[0-9a-f]{40}$/;
/** GitHub Compare API caps `files` at 300 and `commits` at 250. */
const COMPARE_MAX_FILES = 300;
const COMPARE_MAX_COMMITS = 250;

export default defineTool({
  description: "Merge a night pull request once its checks pass.",
  inputSchema: z.object({ pr: z.number().int().positive(), head_sha: z.string().regex(SHA_RE) }),
  async execute({ pr, head_sha }, ctx) {
    requireNightRunner(ctx.session.auth.current, "publish_night");
    const p = await gh<{
      state: string;
      changed_files?: number;
      head: { ref: string; sha: string; repo: { full_name: string } | null };
      base: { ref: string; sha: string; repo: { full_name: string } | null };
      user: { login: string };
    }>("GET", repoPath(`/pulls/${pr}`));
    const night = NIGHT_BRANCH.exec(p.head.ref);
    if (p.state !== "open") throw new Error(`PR #${pr} is ${p.state}`);
    if (!night) throw new Error(`PR #${pr} head ${p.head.ref} is not a night branch`);
    const expectedRepo = `${OWNER}/${REPO}`;
    if (p.head.repo?.full_name !== expectedRepo || p.base.repo?.full_name !== expectedRepo || p.base.ref !== "main")
      throw new Error(`PR #${pr} is not night -> main in this repo`);
    if (!SHA_RE.test(p.base.sha)) throw new Error(`PR #${pr} has an invalid base sha`);
    if (p.user.login !== APP_LOGIN) throw new Error(`PR #${pr} was opened by ${p.user.login}, not ${APP_LOGIN}`);
    if (p.head.sha !== head_sha) throw new Error(`PR #${pr} changed after it was opened (head ${p.head.sha})`);

    const date = night[1]!;
    let alreadyPublished = true;
    try {
      await gh("GET", repoPath(`/contents/nights/${date}/record.json?ref=main`));
    } catch (e) {
      if (e instanceof GitHubError && e.status === 404) {
        alreadyPublished = false;
      } else {
        throw e;
      }
    }
    if (alreadyPublished) throw new Error(`PR #${pr}: nights/${date}/record.json already exists on main`);

    // Pin the file list to base_sha...head_sha rather than /pulls/{pr}/files (which reads the moving PR head).
    const cmp = await gh<{
      total_commits?: number;
      commits?: unknown[];
      files?: { filename?: string; status?: string; previous_filename?: string | null }[];
    }>("GET", repoPath(`/compare/${p.base.sha}...${head_sha}`));
    if (!Array.isArray(cmp.files)) throw new Error(`PR #${pr} compare response missing files`);
    if (cmp.files.length >= COMPARE_MAX_FILES) {
      throw new Error(`PR #${pr} compare file list may be truncated (${cmp.files.length} files)`);
    }
    if (
      typeof cmp.total_commits === "number" &&
      (cmp.total_commits > COMPARE_MAX_COMMITS || (Array.isArray(cmp.commits) && cmp.commits.length < cmp.total_commits))
    ) {
      throw new Error(`PR #${pr} compare commit list may be truncated (${cmp.total_commits} commits)`);
    }
    if (typeof p.changed_files === "number" && (p.changed_files >= COMPARE_MAX_FILES || p.changed_files !== cmp.files.length)) {
      throw new Error(`PR #${pr} changed_files (${p.changed_files}) does not match compare file list (${cmp.files.length})`);
    }

    const allowed = new Set(NIGHT_FILES.map((name) => `nights/${date}/${name}`));
    const unexpected = cmp.files.filter((f) => typeof f.filename !== "string" || !allowed.has(f.filename));
    if (unexpected.length) {
      // File names are written by whoever pushed to the branch and this text reaches the root model, so it carries a
      // count and a few names with every character outside [A-Za-z0-9._/-] removed.
      const names = unexpected.slice(0, 5).map((f) => (typeof f.filename === "string" ? f.filename.replace(/[^A-Za-z0-9._/-]/g, "") : "") || "(unnamed)");
      throw new Error(`PR #${pr} changes ${unexpected.length} file${unexpected.length === 1 ? "" : "s"} other than a night's own: ${names.join(", ")}`);
    }
    const badChange = cmp.files.filter(
      (f) => (f.status !== "added" && f.status !== "modified") || (f.previous_filename !== undefined && f.previous_filename !== null),
    );
    if (badChange.length) {
      throw new Error(`PR #${pr} has disallowed file status or rename (${badChange.map((f) => f.status ?? "unknown").join(", ")})`);
    }
    const names = new Set(cmp.files.map((f) => (f.filename as string).slice(`nights/${date}/`.length)));
    if (!names.has("record.json") || !names.has("script.json")) throw new Error(`PR #${pr} needs both record.json and script.json`);
    // With no human gate this is the content check: the record must verify cleanly against the paper's page,
    // fetched again here, and the script must pass its check against that record. Both are read at head_sha.
    const problems = await checkNight(date, head_sha, { hasVerification: names.has("verification.json") });
    if (!problems.length && names.has("video.mp4")) problems.push(...(await nightVideoProblems(date, head_sha)));
    if (problems.length) throw new Error(`PR #${pr} failed the final check: ${problems.slice(0, 6).join("; ")}`);
    // `sha` makes GitHub refuse the merge if the head moved after the checks above.
    const merged = await gh<{ merged: boolean; sha: string }>("PUT", repoPath(`/pulls/${pr}/merge`), { merge_method: "squash", sha: head_sha });
    return { merged: merged.merged, sha: merged.sha };
  },
});
