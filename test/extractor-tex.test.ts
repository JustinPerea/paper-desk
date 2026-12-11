import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import {
  INSTALL_COMMANDS,
  TEX_APT_PACKAGES,
  TEX_INSTALL_COMMANDS,
  TEX_SMOKE_COMMAND,
  TEXMF_CNF_HARDENING,
  TEXMF_LOCAL,
  TL2025_ARCHIVES,
  TL2025_MAPS,
  TL2025_PACKAGES,
} from "../agent/subagents/extractor/sandbox/sandbox";

/**
 * The extractor template's TeX: what it installs for the TeX route, how each piece is pinned, the texmf.cnf values that
 * hold for every TeX program, and the smoke run that proves them on the template itself. The template key hashes
 * sandbox.ts's text, so every pin is a literal there.
 */
const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const sandboxSrc = readFileSync(join(ROOT, "agent/subagents/extractor/sandbox/sandbox.ts"), "utf8");

const literal = (name: string) => {
  const m = new RegExp(`^const ${name} = "([^"]+)";$`, "m").exec(sandboxSrc);
  assert.ok(m, `${name} is not a string literal`);
  return m[1]!;
};
const command = (needle: string) => {
  const found = TEX_INSTALL_COMMANDS.filter((c) => c.includes(needle));
  assert.equal(found.length, 1, `one install command has ${needle}`);
  return found[0]!;
};

test("every TeX and font package from Ubuntu is pinned to its version, and the left-out ones stay out", () => {
  const apt = command("apt-get install");
  assert.match(apt, /^sudo DEBIAN_FRONTEND=noninteractive apt-get install -y -qq --no-install-recommends xz-utils /);
  const named = apt.split(" ").slice(8);
  assert.deepEqual(named, [...TEX_APT_PACKAGES]);
  for (const p of TEX_APT_PACKAGES) assert.match(p, /^[a-z0-9.+-]+=[0-9][A-Za-z0-9.+~:-]*$/, `${p} is not pinned`);
  const names = TEX_APT_PACKAGES.map((p) => p.split("=")[0]!);
  const version = literal("TEXLIVE_VERSION");
  for (const p of TEX_APT_PACKAGES.filter((p) => p.startsWith("texlive-") && !p.startsWith("texlive-binaries=")))
    assert.equal(p.split("=")[1], version, p);
  for (const needed of ["texlive-latex-extra", "texlive-xetex", "texlive-binaries", "lmodern", "cm-super", "tex-gyre", "fonts-texgyre", "fonts-texgyre-math"])
    assert.ok(names.includes(needed), `${needed} is installed`);
  // None of the measured papers needs biber; lualatex can't run under openout_any=p; the other two are 1.8 GB and
  // 150 MB for files the frozen-repository packages below supply.
  for (const left of ["biber", "texlive-luatex", "texlive-fonts-extra", "texlive-bibtex-extra", "texlive-full"])
    assert.ok(!names.includes(left) && !TEX_INSTALL_COMMANDS.join("\n").includes(` ${left}`), `${left} is not installed`);
});

test("the frozen-repository packages are checked by SHA-512 before they are unpacked, into TEXMFLOCAL only", () => {
  assert.equal(TEXMF_LOCAL, "/usr/local/share/texmf");
  assert.deepEqual(TL2025_PACKAGES.map(([n]) => n), ["fontawesome5", "inconsolata", "plex", "newtx", "mweights", "xcharter", "zlmtt", "econ-bst", "newcomputermodern"]);
  for (const [name, sha] of TL2025_PACKAGES) assert.match(sha, /^[0-9a-f]{128}$/, `${name}'s SHA-512`);
  for (const a of TL2025_ARCHIVES) assert.match(a, /^https:\/\/[a-z0-9.-]+\/pub\/(tex|tug)\/historic\/systems\/texlive\/2025\/tlnet-final\/archive$/);
  const tl = command("tlnet-final");
  const check = tl.indexOf("sha512sum -c --strict --quiet -");
  const unpack = tl.indexOf("sudo tar -xJf");
  assert.ok(check > 0 && unpack > check, "checked before unpacked");
  for (const [name, sha] of TL2025_PACKAGES) assert.ok(tl.includes(`'${sha}  ${name}.tar.xz'`), `${name} is in the checksum list`);
  assert.ok(tl.includes(`-C ${TEXMF_LOCAL} --exclude=tlpkg --no-same-owner --no-same-permissions || exit 1;`));
  // A download that fails at both mirrors stops the build.
  assert.match(tl, /\|\| exit 1; done/);
  assert.ok(TEX_INSTALL_COMMANDS.includes(`sudo mktexlsr ${TEXMF_LOCAL} >/dev/null`));
  const maps = command("updmap-sys");
  for (const m of TL2025_MAPS) assert.ok(maps.includes(` ${m}`), m);
  assert.ok(!/tlmgr|TEXMFHOME|~\/texmf/.test(TEX_INSTALL_COMMANDS.join("\n")), "no user tree, no tlmgr");
});

test("pandoc comes from its own release, checked by the tarball's SHA-256 and in the smoke run by the binary's", () => {
  const version = literal("PANDOC_VERSION");
  assert.equal(version, "3.7.0.2");
  assert.match(literal("PANDOC_SHA256"), /^[0-9a-f]{64}$/);
  assert.match(literal("PANDOC_BIN_SHA256"), /^[0-9a-f]{64}$/);
  const pandoc = command("jgm/pandoc");
  assert.ok(pandoc.includes(`https://github.com/jgm/pandoc/releases/download/${version}/pandoc-${version}-linux-amd64.tar.gz`));
  assert.ok(pandoc.includes(`echo "${literal("PANDOC_SHA256")}  pandoc.tar.gz" | sha256sum -c -`));
  assert.ok(pandoc.includes(`pandoc-${version}/bin/pandoc`), "only the pandoc binary is unpacked");
  assert.ok(TEX_SMOKE_COMMAND.includes(`echo "${literal("PANDOC_BIN_SHA256")}  /usr/local/bin/pandoc" | sha256sum -c --quiet -`));
  // The uv download in the same template is the x86_64 build too.
  assert.ok(INSTALL_COMMANDS.some((c) => c.includes("uv-x86_64-unknown-linux-gnu.tar.gz")));
});

test("texmf.cnf turns off shell escape, first-line options, reads and writes outside the folder, and run-time font making", () => {
  assert.deepEqual(TEXMF_CNF_HARDENING.slice(1), [
    "shell_escape = f",
    "parse_first_line = f",
    "openin_any = p",
    "openout_any = p",
    "MKTEXTEX = 0",
    "MKTEXPK = 0",
    "MKTEXTFM = 0",
    "MKTEXMF = 0",
    "MKTEXFMT = 0",
  ]);
  assert.match(TEXMF_CNF_HARDENING[0]!, /^% /);
  // kpathsea warns on, and ignores, a line with no value.
  for (const line of TEXMF_CNF_HARDENING.slice(1)) assert.match(line, /^[A-Za-z_]+ = \S+$/);
  const cnf = command("texmf.cnf");
  assert.ok(cnf.endsWith("| sudo tee -a /etc/texmf/web2c/texmf.cnf >/dev/null"));
  for (const line of TEXMF_CNF_HARDENING) assert.ok(cnf.includes(`'${line}'`), line);
  // The smoke run reads each value back through kpathsea, as each program that runs sees it.
  assert.ok(TEX_SMOKE_COMMAND.includes("for p in pdflatex xelatex bibtex; do v=$(kpsewhich -progname=$p -var-value $1)"));
  for (const line of TEXMF_CNF_HARDENING.slice(1)) {
    const [key, value] = line.split(" = ");
    assert.ok(TEX_SMOKE_COMMAND.includes(`cnf ${key} ${value}`), `the smoke run checks ${key}`);
  }
});

test("prepare installs TeX with the network on and runs the TeX smoke run last, offline", () => {
  const prepare = sandboxSrc.slice(sandboxSrc.indexOf("export async function prepareTemplate("), sandboxSrc.indexOf("const DAY_MS"));
  const order = [
    "for (const command of INSTALL_COMMANDS)",
    "for (const command of TEX_INSTALL_COMMANDS)",
    "for (const command of LOCKDOWN_COMMANDS)",
    'setNetworkPolicy("deny-all")',
    "must(sandbox, NETWORK_PROBE)",
    "must(sandbox, unprivileged(SMOKE_COMMAND, SMOKE_SECONDS), { ...EXTRACT_ENV })",
    "must(sandbox, unprivileged(TEX_SMOKE_COMMAND, SMOKE_SECONDS))",
  ].map((s) => prepare.indexOf(s));
  assert.ok(order.every((i) => i >= 0), `prepare is missing a phase: ${order}`);
  assert.deepEqual([...order].sort((a, b) => a - b), order);
  // The TeX route's raster pool sizes itself from this.
  assert.match(sandboxSrc, /resources: \{ vcpus: 4 \},/);
});

test("the TeX smoke run proves the template's machine, programs, packages and file limits on synthetic files", () => {
  const s = TEX_SMOKE_COMMAND;
  assert.ok(s.startsWith("set -euo pipefail\n"));
  assert.ok(s.includes('test "$(uname -m)" = x86_64'));
  assert.ok(s.includes('for x in biber gs latexmk pythontex arara pygmentize; do if command -v $x >/dev/null; then fail "$x is installed"; fi; done'));
  assert.ok(s.includes('if tex lualatex $T lua.tex; then fail "lualatex compiled"; fi'));
  // Every package's main file resolves inside TEXMFLOCAL, not in a distribution or home tree.
  assert.ok(s.includes(`case "$p" in ${TEXMF_LOCAL}/*) ;;`));
  for (const f of ["fontawesome5.sty", "inconsolata.sty", "plex-sans.sty", "plex-mono.sty", "newtxtext.sty", "mweights.sty", "XCharter.sty", "zlmtt.sty", "econ.bst", "NewCMMath-Book.otf"])
    assert.ok(s.includes(` ${f}`), f);
  // TeX runs with empty per-user trees, and every compiled document's fonts are outline fonts.
  assert.match(s, /TEXMFHOME="\$W\/home\/texmf" TEXMFCONFIG="\$W\/home\/config"/);
  assert.ok(s.includes('case "$f" in *"Type 3"*) fail'));
  // Each refusal sits beside a control that shows the check can see a read, in both environments.
  assert.ok(s.includes("for mode in tex route; do"));
  // Each engine reports shell escape off (0), not restricted (2), and the control shows the probe sees restricted mode.
  assert.ok(s.includes("\\typeout{PROBE SE=\\the\\pdfshellescape}") && s.includes("\\typeout{PROBE SE=\\the\\shellescape}"));
  assert.ok(s.includes(`grep -q 'PROBE SE=0' se$e.log || fail "$mode $e: shell escape is not off"`));
  assert.ok(s.includes("tex env shell_escape=p $e -interaction=nonstopmode se$e.tex"));
  assert.ok(s.includes(`grep -q 'PROBE SE=2' se$e.log || fail`));
  assert.ok(s.includes("PROBE inside READ") && s.includes("PROBE absolute refused") && s.includes("PROBE parent refused"));
  assert.ok(s.includes('test -e written-inside.tex || fail "$mode $e: the in-folder control wrote nothing"'));
  assert.ok(s.includes('if test -e "$W/written-parent.tex" || test -e "$W/written-absolute.tex"; then fail'));
  assert.ok(s.includes('grep -qi canarybib bin.bbl || fail "$mode bibtex: the in-folder control read nothing"'));
  assert.ok(s.includes('grep -q CANARY-TEXT open.txt || fail "pandoc control: no read without --sandbox"'));
  assert.ok(s.includes("pandoc --sandbox -f latex"));
  // Synthetic files only: nothing from the workspace or a paper.
  assert.ok(!s.includes("/workspace"));
  assert.ok(!/\d{4}\.\d{4,5}v\d/.test(s), "no arXiv id");
  // String.raw leaves bash's own ${...} to TypeScript; the smoke run is written without it.
  assert.ok(!s.includes("${"), "an unexpanded ${ in the smoke run");
});

test("every TeX install command and the TeX smoke run parse as bash", () => {
  for (const c of [...TEX_INSTALL_COMMANDS, TEX_SMOKE_COMMAND]) {
    const r = spawnSync("bash", ["-n", "-c", c], { encoding: "utf8" });
    assert.equal(r.status, 0, `${c.slice(0, 80)}: ${r.stderr}`);
  }
});
