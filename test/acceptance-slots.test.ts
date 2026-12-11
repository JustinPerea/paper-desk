import { equal, match } from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import { bundlePathProblem } from "../lib/acceptance-slots.ts";

describe("a bundle-path slot", () => {
  const root = mkdtempSync(join(tmpdir(), "bundle-path-"));
  const bundle = join(root, "bundle");
  mkdirSync(join(bundle, "figures"), { recursive: true });
  writeFileSync(join(bundle, "figures", "fig1.png"), "png");
  writeFileSync(join(root, "outside.png"), "png");
  symlinkSync(join(root, "outside.png"), join(bundle, "figures", "link.png"));
  symlinkSync(join(bundle, "figures"), join(bundle, "linked"));
  after(() => rmSync(root, { recursive: true, force: true }));

  it("names a regular file of the bundle", () => {
    equal(bundlePathProblem(bundle, "figures/fig1.png"), null);
  });
  it("fails for a missing file, a folder, or a path that leaves the bundle", () => {
    match(bundlePathProblem(bundle, "figures/fig2.png") ?? "", /is not in the bundle/);
    match(bundlePathProblem(bundle, "figures") ?? "", /is not a regular file/);
    match(bundlePathProblem(bundle, "../outside.png") ?? "", /"\.\." part/);
    match(bundlePathProblem(bundle, "figures/./fig1.png") ?? "", /"\." or/);
    match(bundlePathProblem(bundle, "figures//fig1.png") ?? "", /an empty/);
    match(bundlePathProblem(bundle, join(bundle, "figures/fig1.png")) ?? "", /not a relative path/);
    match(bundlePathProblem(bundle, "figures/fig1.png/x") ?? "", /is not a folder/);
  });
  it("fails for a symbolic link at any step", () => {
    match(bundlePathProblem(bundle, "figures/link.png") ?? "", /symbolic link \(figures\/link\.png\)/);
    match(bundlePathProblem(bundle, "linked/fig1.png") ?? "", /symbolic link \(linked\)/);
  });
});
