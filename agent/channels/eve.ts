import { localDev, placeholderAuth } from "eve/channels/auth";
import { eveChannel, type EveAuthFn } from "eve/channels/eve";

/**
 * HTTP channel for local dev and evals (`eve dev` / `eve eval`). Nothing calls the eve channel from Vercel in
 * production (the nightly schedule runs as a Vercel Schedule, subagents are local, GitHub uses /eve/v1/github,
 * and external readers use /eve/v1/mcp), so Vercel OIDC auth is omitted here: eve's built-in `vercelOidc()` checks
 * `project_id` without checking `environment`, which would let a preview or development OIDC token open production
 * sessions and spend the model key.
 *
 * `localDevWithStubs` admits only callers that `localDev()` admits (`EVE_DEV=1` or `VERCEL_ENV=development` on a
 * loopback peer, never production) and grants `allowToolStubs` and `allowAgentInfo` for local root-agent evals.
 * In production, `localDev()` returns null and `placeholderAuth()` fails closed with 401.
 */
const authenticateLocal = localDev();
const localDevWithStubs: EveAuthFn = async (request) => {
  const caller = await authenticateLocal(request);
  return caller ? { ...caller, allowToolStubs: true, allowAgentInfo: true } : null;
};

export default eveChannel({
  auth: [localDevWithStubs, placeholderAuth()],
});
