import { DefaultSandbox, defineSandbox } from "eve/sandbox";

/** No automatic just-bash install, as for every agent in the repo (see agent/subagents/reader/sandbox.ts). */
export const environment = DefaultSandbox.environment({ justBash: { autoInstall: false } });

export default defineSandbox(() => environment.open());
