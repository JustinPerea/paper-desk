import { strict as assert } from "node:assert";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

/**
 * Every eve agent in the repo (each app's root agent and every subagent, in production and in the harnesses) needs a
 * sandbox file with just-bash auto-install off. An agent without one gets eve's built-in default environment, whose
 * auto-install is on, and a cold `eve dev` or `eve eval` prepares every agent's environment: one missing file is
 * enough for eve to run `npm install --save-dev just-bash` and change package.json and the lockfile.
 */
const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

/** The apps: the repo root and each harness that has an agent/agent.ts. */
function apps(): string[] {
  const harness = join(ROOT, "harness");
  const found = [ROOT];
  for (const name of readdirSync(harness)) if (existsSync(join(harness, name, "agent", "agent.ts"))) found.push(join(harness, name));
  return found;
}

/** An app's agent directories: agent/ and every agent/subagents/<name>/ (nested subagents included). */
function agentDirs(app: string): string[] {
  const dirs: string[] = [];
  const walk = (dir: string) => {
    if (existsSync(join(dir, "agent.ts"))) dirs.push(dir);
    const subs = join(dir, "subagents");
    if (existsSync(subs) && statSync(subs).isDirectory()) for (const name of readdirSync(subs)) walk(join(subs, name));
  };
  walk(join(app, "agent"));
  return dirs;
}

/** The sandbox file's source, following a one-line re-export to the file it re-exports. */
function sandboxSource(file: string, depth = 0): string {
  const src = readFileSync(file, "utf8");
  const reexport = /^export \{ default, environment \} from "([^"]+)";\s*$/.exec(src.trim() + "\n");
  if (!reexport || depth > 2) return src;
  return sandboxSource(resolve(dirname(file), `${reexport[1]}.ts`), depth + 1);
}

test("every agent in every app has a sandbox file with just-bash auto-install off", () => {
  const checked: string[] = [];
  for (const app of apps()) {
    for (const dir of agentDirs(app)) {
      const name = relative(ROOT, dir) || ".";
      // eve takes agent/sandbox/sandbox.ts when the agent has workspace seeds in agent/sandbox/.
      const file = [join(dir, "sandbox.ts"), join(dir, "sandbox", "sandbox.ts")].find((f) => existsSync(f));
      assert.ok(file, `${name} has no sandbox.ts, so eve gives it the default environment with auto-install on`);
      assert.ok(!(existsSync(join(dir, "sandbox.ts")) && existsSync(join(dir, "sandbox"))), `${name} has both sandbox.ts and sandbox/, a build error`);
      const src = sandboxSource(file);
      // defineParentSandbox() shares the parent's sandbox, which carries the GitHub App's git credentials. Only an
      // app's root agent (agent/) has no parent to share; a subagent must open its own environment.
      const isSubagent = dir !== join(app, "agent");
      const parent = /defineParentSandbox\(\)/.test(src);
      assert.ok(!(parent && isSubagent), `${name}/sandbox.ts uses defineParentSandbox(), which would share the parent's sandbox and its git credentials`);
      const environments = [...src.matchAll(/\b\w+Sandbox\.environment\(([^;]*)\)/g)];
      assert.ok(parent || environments.length > 0, `${name}/sandbox.ts opens no environment`);
      // A VercelSandbox environment never installs just-bash. Only the renderer and the extractor have one, and each
      // must run with no network.
      for (const [call, args] of environments) {
        if (call.startsWith("VercelSandbox.")) {
          assert.ok(
            ["agent/subagents/renderer", "agent/subagents/extractor"].includes(name),
            `${name}: only the renderer and the extractor open a Vercel Sandbox of their own`,
          );
          assert.match(src, /environment\.open\(\{\s*networkPolicy: "deny-all"/, `${name}/sandbox.ts must open with networkPolicy "deny-all"`);
          continue;
        }
        assert.match(args!, /justBash:\s*\{\s*autoInstall:\s*false\s*\}/, `${name}/sandbox.ts: ${call}`);
      }
      checked.push(name);
    }
  }
  // The walk found the agents it should: the production root and its six subagents, the bench's six, the gate's root.
  for (const expected of [
    "agent",
    "agent/subagents/reader",
    "agent/subagents/critic",
    "agent/subagents/renderer",
    "agent/subagents/extractor",
    "harness/bench/agent/subagents/judge",
    "harness/github-gate/agent",
  ])
    assert.ok(checked.includes(expected), `walk missed ${expected}`);
  assert.equal(checked.length, 14);
});
