import { DefaultSandbox, defineSandbox } from "eve/sandbox";

/**
 * This subagent's own sandbox, with no automatic just-bash install. A subagent without a sandbox file gets eve's
 * built-in default environment, whose just-bash auto-install is on, and a cold `eve dev` or `eve eval` prepares every
 * agent's environment, so one missing file is enough to add just-bash to package.json and the lockfile. The agent has
 * no tools and never opens the sandbox. test/sandbox.test.ts checks every agent in the repo has a file like this.
 */
export const environment = DefaultSandbox.environment({ justBash: { autoInstall: false } });

export default defineSandbox(() => environment.open());
