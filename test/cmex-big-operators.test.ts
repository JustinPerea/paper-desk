import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { dirname, join, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

/**
 * The PDF route's big operators. TeX prints them from its extension font (cmex10, or LM Math Extension), which has no
 * character map, so the text layer gives each glyph's code as an ASCII character, in a text size and a display size.
 * The harness maps them back. Before this was complete, a display-size sum printed as a lone "X" line and its limit
 * landed on the fraction before it. The fixture holds the recorded glyphs of 2611.27106v1's equations (1) and (2);
 * test/support/cmex-layout.py runs the vendored eqlayout on them with stand-ins for the few PyMuPDF types it uses.
 */
const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const HARNESS = join(ROOT, "agent/subagents/extractor/sandbox/workspace/paper_extract/harness");
const python = spawnSync("python3", ["--version"]).status === 0;

type Out = {
  big_ops: Record<string, string>;
  clean: Record<string, string>;
  big_delims: string;
  equations: { number: string; layout: string; raw: string }[];
  two_sums: string;
  glyph_check_cmex: [boolean, Record<string, number>, Record<string, number>][];
  glyph_check_roman: [boolean, Record<string, number>, Record<string, number>][];
  oplus: [boolean, boolean];
  dropped: Record<string, boolean>;
};

function run(): Out {
  const r = spawnSync(
    "python3",
    ["-I", "-B", join(ROOT, "test/support/cmex-layout.py"), HARNESS, join(ROOT, "test/fixtures/cmex-display-sum.json")],
    { encoding: "utf8" },
  );
  assert.equal(r.status, 0, r.stderr);
  return JSON.parse(r.stdout) as Out;
}

/** OMX codes 0x46-0x61 and their glyph names, as listed in the AMS cmex10.afm on CTAN. */
const OMX: [number, string, string][] = [
  [0x46, "unionsqtext", "⨆"], [0x47, "unionsqdisplay", "⨆"], [0x48, "contintegraltext", "∮"],
  [0x49, "contintegraldisplay", "∮"], [0x4a, "circledottext", "⨀"], [0x4b, "circledotdisplay", "⨀"],
  [0x4c, "circleplustext", "⨁"], [0x4d, "circleplusdisplay", "⨁"], [0x4e, "circlemultiplytext", "⨂"],
  [0x4f, "circlemultiplydisplay", "⨂"], [0x50, "summationtext", "Σ"], [0x51, "producttext", "Π"],
  [0x52, "integraltext", "∫"], [0x53, "uniontext", "⋃"], [0x54, "intersectiontext", "⋂"],
  [0x55, "unionmultitext", "⨄"], [0x56, "logicalandtext", "⋀"], [0x57, "logicalortext", "⋁"],
  [0x58, "summationdisplay", "Σ"], [0x59, "productdisplay", "Π"], [0x5a, "integraldisplay", "∫"],
  [0x5b, "uniondisplay", "⋃"], [0x5c, "intersectiondisplay", "⋂"], [0x5d, "unionmultidisplay", "⨄"],
  [0x5e, "logicalanddisplay", "⋀"], [0x5f, "logicalordisplay", "⋁"], [0x60, "coproducttext", "∐"],
  [0x61, "coproductdisplay", "∐"],
];

const skip = !python && "no python3 on this machine";

test("every cmex big operator maps in both sizes, and only in the extension fonts", { skip }, () => {
  const out = run();
  const expected = Object.fromEntries(OMX.map(([code, , op]) => [String.fromCharCode(code), op]));
  assert.deepEqual(out.big_ops, expected);
  assert.deepEqual(out.clean, { CMEX10: "Σ", "LMMathExtension10-Regular": "Σ", CMR10: "X", "LMRoman10-Regular": "X" });
  assert.equal(out.big_delims, "[]⌊⌋⌈⌉{}", "the \\Big delimiters at 0x68-0x6F");
  assert.equal(out.two_sums, "ΣΣ", "a span holding two sums maps character by character");
});

test("a display-size sum lays out as Σ with its limit, with no stray X line (2611.27106v1 eq. 1 and 2)", { skip }, () => {
  const [eq1, eq2] = run().equations;
  assert.match(eq1!.raw, / X i ∈ D f , t /, "the fixture's sum is the display-size glyph, code 0x58");
  assert.equal(eq1!.layout, "FinalValid(f,t) = 1/(|D_{f,t}|) Σ_{i∈D_{f,t}} ⊮[v_i = 1], (1)");
  assert.equal(eq2!.layout, "ZRS(f,t) = 1/(|D_{f,t}|) Σ_{i∈D_{f,t}} ⊮[v_i = 1 ∧ c_i = 1], (2)");
});

test("the meaning check accepts Σ, ∫ and Π for a cmex glyph of either size, and never for a letter", { skip }, () => {
  const out = run();
  for (const [ok, missing, extra] of out.glyph_check_cmex) assert.deepEqual([ok, missing, extra], [true, {}, {}]);
  for (const [ok] of out.glyph_check_roman) assert.equal(ok, false, "a printed letter X, P, R or Y is not Σ, ∫ or Π");
});

test("the meaning check fails a rendering that drops any big operator", { skip }, () => {
  const out = run();
  assert.deepEqual(out.oplus, [true, false], "⨁ kept passes, ⨁ dropped fails");
  assert.deepEqual(Object.keys(out.dropped).sort(), OMX.map(([code]) => String.fromCharCode(code)).sort());
  for (const [code, ok] of Object.entries(out.dropped)) assert.equal(ok, false, `dropping ${code} must fail`);
});
