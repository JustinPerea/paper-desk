import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

const EXACT_SEMVER = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;

test("F12: package.json pins every dependency and devDependency to an exact version matching package-lock.json", () => {
  const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as {
    dependencies?: Record<string, string>;
    devDependencies?: Record<string, string>;
  };
  const lock = JSON.parse(readFileSync(new URL("../package-lock.json", import.meta.url), "utf8")) as {
    packages: Record<string, { version?: string; dependencies?: Record<string, string>; devDependencies?: Record<string, string> }>;
  };
  const root = lock.packages[""];
  if (!root) throw new Error("lockfile missing root package entry");

  for (const section of ["dependencies", "devDependencies"] as const) {
    const pkgDeps: Record<string, string> = pkg[section] ?? {};
    const lockDeps: Record<string, string> = root[section] ?? {};
    assert.deepEqual(lockDeps, pkgDeps, `package-lock.json root ${section} must match package.json`);
    for (const [name, version] of Object.entries(pkgDeps)) {
      assert.match(version, EXACT_SEMVER, `${section}.${name} must be an exact version pin, got ${JSON.stringify(version)}`);
      const resolved = lock.packages[`node_modules/${name}`]?.version;
      assert.equal(resolved, version, `${section}.${name} pin (${version}) must match lockfile resolved version (${resolved})`);
    }
  }
});
