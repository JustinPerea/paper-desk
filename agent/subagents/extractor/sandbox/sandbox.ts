import { defineSandbox } from "eve/sandbox";
import { VercelSandbox, type VercelSandboxSession } from "eve/sandbox/vercel";
import { NETWORK_PROBE } from "../../../lib/video-config";

/**
 * The extractor's own sandbox. Like the renderer's, it doesn't share the parent's sandbox, so it carries none of the
 * root sandbox's GitHub App git auth, and every session runs with no network: the PDF is fetched on the eve server and
 * copied in, and the bundle is read back out by the server.
 *
 * `prepare` runs once per template at `eve build` (with network) and is captured in the snapshot every session starts
 * from; the files under workspace/ (the vendored harness and its lock files) are in /workspace before it runs.
 *
 * eve's template key hashes this file's own text and the workspace files, not the modules it imports. So everything
 * prepare installs is written here as a literal (a change to it builds a new template), and the uv pin is a copy of the
 * renderer's: editing the renderer's sandbox.ts to export it would rebuild the renderer's template.
 * test/extractor-sandbox.test.ts holds the two pins equal.
 *
 * Every download is pinned: uv by version and SHA-256, the Python packages by the hashes in the two lock files, and
 * the managed Python 3.12.16 by the checksum list built into that uv release. The harness itself installs offline, with
 * no build isolation, from the hashed setuptools. The last phase switches the firewall to deny-all, checks it with the
 * renderer's network probe, and extracts a test PDF with the same command and environment the extractor tool uses, so
 * a broken install or anything left to download fails the build instead of a run.
 */
const UV_VERSION = "0.13.12";
const UV_SHA256 = "0bc2e0afabc7791518b20545e54bc5dec8c401b4063ce4b5060133a73210f8ee";

/** Where prepare installs everything the harness needs. Outside /workspace, so no session file can shadow it. */
export const EXTRACT_HOME = "/opt/paper-extract";
/** The harness's console script. The extractor tool runs exactly `paper-extract run <pdf> --route pdf --out <dir>`. */
export const PAPER_EXTRACT_BIN = `${EXTRACT_HOME}/venv/bin/paper-extract`;
/** The jail's command: the extractor's server runs the harness only through it. Installed read-only by prepare. */
export const PAPER_JAIL = `${EXTRACT_HOME}/jail/paper-jail`;
/**
 * The environment every harness command runs with. views.py counts tokens with tiktoken's o200k_base and catches only
 * ImportError, so with no network it needs the vocabulary prepare downloaded into this cache.
 */
export const EXTRACT_ENV: Readonly<Record<string, string>> = { TIKTOKEN_CACHE_DIR: `${EXTRACT_HOME}/tiktoken` };

const UV = `${EXTRACT_HOME}/bin/uv`;
const VENV = `${EXTRACT_HOME}/venv`;
const UV_ENV = `UV_PYTHON_INSTALL_DIR=${EXTRACT_HOME}/python UV_CACHE_DIR=${EXTRACT_HOME}/uv-cache VIRTUAL_ENV=${VENV}`;

export const INSTALL_COMMANDS = [
  "sudo apt-get update -qq",
  "sudo DEBIAN_FRONTEND=noninteractive apt-get install -y -qq --no-install-recommends poppler-utils tesseract-ocr tesseract-ocr-eng ca-certificates",
  // The PDF route calls pdfinfo, and tesseract for scans and chart labels.
  "command -v pdfinfo >/dev/null && tesseract --version >/dev/null",
  `sudo mkdir -p ${EXTRACT_HOME} && sudo chown "$(id -u):$(id -g)" ${EXTRACT_HOME} && mkdir -p ${EXTRACT_HOME}/bin`,
  `cd /tmp && curl -fsSLo uv.tar.gz https://github.com/astral-sh/uv/releases/download/${UV_VERSION}/uv-x86_64-unknown-linux-gnu.tar.gz` +
    ` && echo "${UV_SHA256}  uv.tar.gz" | sha256sum -c - && tar xzf uv.tar.gz -C ${EXTRACT_HOME}/bin --strip-components=1 && rm uv.tar.gz`,
  // The lock files are compiled for Python 3.12 and eve's base image ships 3.14, so uv installs its own build of
  // 3.12.16, which it checks against the SHA-256 in the download list compiled into this uv release.
  `${UV_ENV} ${UV} venv -q --python 3.12.16 --python-preference only-managed ${VENV}`,
  `${UV_ENV} ${UV} pip install -q --compile-bytecode --require-hashes -r /workspace/extract-requirements.txt -r /workspace/extract-build-requirements.txt`,
  // The harness from a copy, so the build leaves no build/ or egg-info in /workspace. --offline and
  // --no-build-isolation: setuptools comes from the hashed install above, never from the index.
  `rm -rf /tmp/paper_extract && cp -r /workspace/paper_extract /tmp/paper_extract` +
    ` && ${UV_ENV} ${UV} pip install -q --compile-bytecode --offline --no-deps --no-build-isolation /tmp/paper_extract && rm -rf /tmp/paper_extract`,
  // tiktoken checks the file against the hash it ships for o200k_base.
  `TIKTOKEN_CACHE_DIR=${EXTRACT_ENV.TIKTOKEN_CACHE_DIR} ${VENV}/bin/python -I -c 'import tiktoken; tiktoken.get_encoding("o200k_base")'`,
  `rm -rf ${EXTRACT_HOME}/uv-cache`,
];

/**
 * TeX for the TeX route, measured on the six papers and twelve more arXiv sources: every one builds with pdflatex or
 * xelatex and bibtex from these packages. Ubuntu 26.04's TeX Live 2025 sits only in the release pocket, whose versions
 * never change, so each TeX and font package is pinned to its version there. The shared libraries they load come
 * unpinned from the archive's signed indexes, as poppler's do, so security updates still reach a rebuilt template.
 * Left out: luatex (lualatex can't write its font cache under openout_any=p, and none of the measured sources used it),
 * biber (none of the measured papers needs it), bibtex-extra and fonts-extra. Ghostscript is left out, so an EPS
 * figure fails the build. Ask the coordinator before adding it.
 */
const TEXLIVE_VERSION = "2025.20260124-1";
export const TEX_APT_PACKAGES = [
  `texlive-base=${TEXLIVE_VERSION}`,
  `texlive-latex-base=${TEXLIVE_VERSION}`,
  `texlive-latex-recommended=${TEXLIVE_VERSION}`,
  `texlive-latex-extra=${TEXLIVE_VERSION}`,
  `texlive-fonts-recommended=${TEXLIVE_VERSION}`,
  `texlive-pictures=${TEXLIVE_VERSION}`,
  `texlive-science=${TEXLIVE_VERSION}`,
  `texlive-xetex=${TEXLIVE_VERSION}`,
  `texlive-plain-generic=${TEXLIVE_VERSION}`,
  `texlive-publishers=${TEXLIVE_VERSION}`,
  "texlive-binaries=2025.20250727.75242+ds-5build1",
  "tex-common=6.20",
  "lmodern=2.005-1build1",
  "fonts-lmodern=2.005-1build1",
  "cm-super=0.3.4-17build1",
  "cm-super-minimal=0.3.4-17build1",
  "tex-gyre=20180621-7",
  "fonts-texgyre=20180621-7",
  "fonts-texgyre-math=20180621-7",
];

/**
 * Nine packages Ubuntu ships only inside texlive-fonts-extra (1.8 GB) or texlive-bibtex-extra, taken instead from TeX
 * Live 2025's final, frozen repository: each archive is checked against the SHA-512 that repository's package
 * database lists for it, so the mirror it came from doesn't matter. They go into TEXMFLOCAL, never a home tree.
 */
export const TL2025_ARCHIVES = [
  "https://ftp.math.utah.edu/pub/tex/historic/systems/texlive/2025/tlnet-final/archive",
  "https://ftp.tu-chemnitz.de/pub/tug/historic/systems/texlive/2025/tlnet-final/archive",
];
export const TL2025_PACKAGES: ReadonlyArray<readonly [name: string, sha512: string]> = [
  ["fontawesome5", "98fcccc849a02841d798d2ac5326a7e8288f3911492da3e6c407095df40ea5d4f47b25db8cc43f558ba0456a6d62925bb58ff5fc1f7b688d01088b9308238125"],
  ["inconsolata", "be94f1b500430765601a5f2decb8a4e0bbcdcf819c1bc010847fc42bed7b8e5b6d09e6323ec836d3d588dab889a4d80c74f8d3a7b9c535d7cd4377dbf0843191"],
  ["plex", "ace127bab93cbf79348813c4c364783ce086e364fe4226ded6a39f4a5e13f4eab0397bdcfb1642d4cbb08b6102ea6c8ed9619ace08a26c27cf1debb0fe4745e4"],
  ["newtx", "df2f3bec88e32c8aed5c0cf49a960fd3c6b6cedcb5de2866a6a69763fa9d7ce38778a6ad21299d8fa3c64b77bf26e4a6dbabb6adb971f849c653c2d5f6aea975"],
  ["mweights", "f1f07deb886f3b5076fabab677f325f53b88b78840c9cf92f6085ffd5cc40ddc75f8758ba962d8da7b36ef53e7386eb887bdc869f2155c59cbde4cc6531322cb"],
  ["xcharter", "10215b476401e94c1910272dc9873530f519f3389827d3079abed0fe58f264a721b0c96e4144594cbdbf4c96e1837b9cbeafee7ab9198d1bfdb7e04241c66599"],
  ["zlmtt", "0e0b757eb0f73958bf530b6049606a5eb6d3ef16d6eb269e440dec432c79b12de8ae343bef9284cff5ad909c7811666b5be441a48d735d05a9432b968b3a43ba"],
  ["econ-bst", "ffa08ca87f6666e7b184e72fd866b1d1567b17847040e9f593a6f16d51a08932cee68124fc8b278426f07c9327d5dee356af42bf997c7eb94e80d15b2e7c9077"],
  ["newcomputermodern", "897ca5aa04f2517482db7a0c6b7b657b2b3f8bf1592768163d46ab64fbe267b182e55fc301b18ca3f33d160b9bff2df59992cfa1a1417c9aa5ffb8978c59ef64"],
];
/** The font maps those packages bring; pdftex needs each enabled to embed the fonts. */
export const TL2025_MAPS = ["fontawesome5.map", "zi4.map", "plex.map", "newtx.map", "XCharter.map"];
export const TEXMF_LOCAL = "/usr/local/share/texmf";

/** pandoc from its own release, the static amd64 build, checked by the tarball's SHA-256 and then the binary's. */
const PANDOC_VERSION = "3.7.0.2";
const PANDOC_SHA256 = "8f8f67fdd540b6519326b0ac49d5c55c5d5d15e43920e80a086e02c8aff83268";
const PANDOC_BIN_SHA256 = "02a59bd935b02364e6dee67093874532c096adcb60374a53a0f3ba5310ab1229";

/**
 * Appended to the texmf.cnf that kpathsea reads first, so these are every TeX program's defaults: no shell escape, no
 * options from a `%&` first line, no file read or written outside the working folder and the TeX trees (no absolute
 * path, no `..`, no dotfile), and no font, format or TFM made at run time, so a missing font is an error. An
 * environment variable of the same name overrides texmf.cnf, so the harness runs TeX with a fixed environment.
 */
export const TEXMF_CNF_HARDENING = [
  "% Paper Desk: no shell escape, no first-line options, no reads or writes outside the working folder and the TeX trees, no mktex runs.",
  "shell_escape = f",
  "parse_first_line = f",
  "openin_any = p",
  "openout_any = p",
  "MKTEXTEX = 0",
  "MKTEXPK = 0",
  "MKTEXTFM = 0",
  "MKTEXMF = 0",
  "MKTEXFMT = 0",
];

export const TEX_INSTALL_COMMANDS = [
  `sudo DEBIAN_FRONTEND=noninteractive apt-get install -y -qq --no-install-recommends xz-utils ${TEX_APT_PACKAGES.join(" ")}`,
  "command -v pdflatex >/dev/null && command -v xelatex >/dev/null && command -v bibtex >/dev/null",
  `D=$(mktemp -d) && cd "$D"` +
    ` && for p in ${TL2025_PACKAGES.map(([name]) => name).join(" ")}; do` +
    TL2025_ARCHIVES.map((a) => ` curl -fsSL --retry 3 -o "$p.tar.xz" "${a}/$p.tar.xz"`).join(" ||") +
    " || exit 1; done" +
    ` && printf '%s\\n' ${TL2025_PACKAGES.map(([name, sha]) => `'${sha}  ${name}.tar.xz'`).join(" ")} | sha512sum -c --strict --quiet -` +
    ` && sudo mkdir -p ${TEXMF_LOCAL}` +
    ` && for p in ${TL2025_PACKAGES.map(([name]) => name).join(" ")}; do sudo tar -xJf "$p.tar.xz" -C ${TEXMF_LOCAL} --exclude=tlpkg --no-same-owner --no-same-permissions || exit 1; done` +
    ` && cd / && rm -rf "$D"`,
  `sudo mktexlsr ${TEXMF_LOCAL} >/dev/null`,
  `for m in ${TL2025_MAPS.join(" ")}; do sudo updmap-sys --quiet --nohash --enable Map=$m >/dev/null || exit 1; done && sudo updmap-sys --quiet >/dev/null`,
  `printf '%s\\n' ${TEXMF_CNF_HARDENING.map((l) => `'${l}'`).join(" ")} | sudo tee -a /etc/texmf/web2c/texmf.cnf >/dev/null`,
  `cd /tmp && curl -fsSLo pandoc.tar.gz https://github.com/jgm/pandoc/releases/download/${PANDOC_VERSION}/pandoc-${PANDOC_VERSION}-linux-amd64.tar.gz` +
    ` && echo "${PANDOC_SHA256}  pandoc.tar.gz" | sha256sum -c - && sudo tar xzf pandoc.tar.gz -C /usr/local --strip-components=1 --no-same-owner pandoc-${PANDOC_VERSION}/bin/pandoc && rm pandoc.tar.gz`,
];

/**
 * The jail (workspace/paper_jail): the only way the extractor's server runs the harness. Each stage runs as its own uid
 * (paper-extract-stage for the extraction stages, paper-check-stage for validate) in fresh pid, mount, network and IPC
 * namespaces and its own cgroup, with no capabilities, no_new_privs, a read-only root with only that stage's folders
 * writable, private temp folders of a fixed size, a task limit, and every process it started ended with the stage.
 * tex-view (bubblewrap) limits what a TeX program can see. The jail's files and everything prepare installed are
 * read-only to every stage, so no stage can change the harness, the jail or the checks that run after it.
 * bubblewrap and its one library are pinned to the versions the template was measured with.
 */
export const JAIL_USERS = ["paper-extract-stage", "paper-check-stage"] as const;
const JAIL_SCRIPTS = ["paper-jail", "jail-enter", "tex-view", "jail-smoke"];
const JAIL_MODULES = ["listing.py", "seal.py", "jailcheck.py"];
export const JAIL_INSTALL_COMMANDS = [
  "sudo DEBIAN_FRONTEND=noninteractive apt-get install -y -qq --no-install-recommends bubblewrap=0.11.1-1ubuntu0.3 libcap2=1:2.75-10ubuntu2",
  ...JAIL_USERS.map((u) => `sudo useradd --system --user-group --no-create-home --home-dir /nonexistent --shell /usr/sbin/nologin ${u}`),
  `sudo install -d -m 755 -o root -g root ${EXTRACT_HOME}/jail`,
  `cd /workspace/paper_jail && sudo install -m 755 -o root -g root ${JAIL_SCRIPTS.join(" ")} ${EXTRACT_HOME}/jail/` +
    ` && sudo install -m 644 -o root -g root ${JAIL_MODULES.join(" ")} ${EXTRACT_HOME}/jail/`,
  `sudo chown -R root:root ${EXTRACT_HOME} /workspace/paper_extract /workspace/paper_jail && sudo chmod -R go-w ${EXTRACT_HOME} /workspace/paper_extract /workspace/paper_jail`,
];

/**
 * The TeX smoke run, offline, on synthetic files only. It proves on the template itself (amd64) what the local proof
 * showed on arm64: the machine, the programs and their versions, texmf.cnf's values, that TeX finds the nine packages
 * in TEXMFLOCAL, that documents using every added font compile and embed outline fonts (no bitmap Type 3) with
 * TEXMFHOME and TEXMFCONFIG empty, that a TeX engine and bibtex read in their folder but not outside it, run no shell
 * and write nothing outside it, in both the plain environment and the TeX route's, that each engine reports shell
 * escape off, that pandoc --sandbox reads no other file, that biber, gs, latexmk, pythontex, arara and pygmentize are
 * absent, and that lualatex fails. A control beside each refusal shows the check can see a read or a mode.
 */
export const TEX_SMOKE_COMMAND = String.raw`set -euo pipefail
T0=$(date +%s%N)
fail() { echo "tex smoke: $*" >&2; exit 1; }
test "$(uname -m)" = x86_64 || fail "machine $(uname -m)"
for t in pdflatex xelatex bibtex kpsewhich pdffonts; do command -v $t >/dev/null || fail "missing $t"; done
v=$(pdflatex --version); case "$v" in "pdfTeX 3.141592653-2.6-1.40.28 (TeX Live 2025/Debian)"$'\n'*) ;; *) fail "pdflatex: $v";; esac
v=$(xelatex --version); case "$v" in "XeTeX 3.141592653-2.6-0.999997 (TeX Live 2025/Debian)"$'\n'*) ;; *) fail "xelatex: $v";; esac
for x in biber gs latexmk pythontex arara pygmentize; do if command -v $x >/dev/null; then fail "$x is installed"; fi; done
test "$(command -v pandoc)" = /usr/local/bin/pandoc || fail "pandoc at $(command -v pandoc)"
v=$(pandoc --version); case "$v" in "pandoc ${PANDOC_VERSION}"$'\n'*) ;; *) fail "pandoc: $v";; esac
echo "${PANDOC_BIN_SHA256}  /usr/local/bin/pandoc" | sha256sum -c --quiet - || fail "pandoc binary hash"
cnf() { for p in pdflatex xelatex bibtex; do v=$(kpsewhich -progname=$p -var-value $1); test "$v" = "$2" || fail "texmf.cnf $1 for $p = $v"; done; }
cnf shell_escape f; cnf parse_first_line f; cnf openin_any p; cnf openout_any p; cnf MKTEXTEX 0; cnf MKTEXPK 0; cnf MKTEXTFM 0; cnf MKTEXMF 0; cnf MKTEXFMT 0
for f in fontawesome5.sty inconsolata.sty plex-sans.sty plex-mono.sty newtxtext.sty newtxmath.sty mweights.sty XCharter.sty zlmtt.sty econ.bst NewCMMath-Book.otf; do
  p=$(kpsewhich $f) || fail "kpsewhich $f found nothing"
  case "$p" in ${TEXMF_LOCAL}/*) ;; *) fail "kpsewhich $f: $p";; esac
done
W=$(mktemp -d); mkdir -p "$W/home/texmf" "$W/home/config" "$W/p"; cd "$W/p"
tex() { env -i PATH="$PATH" HOME="$HOME" TEXMFHOME="$W/home/texmf" TEXMFCONFIG="$W/home/config" timeout 120 "$@" >"$W/out.log" 2>&1; }
route() {
  local e=$1; shift; case $e in pdflatex|xelatex) set -- -no-shell-escape "$@";; esac
  env -i PATH="$PATH" HOME="$HOME" TEXMFHOME="$W/home/texmf" TEXMFCONFIG="$W/home/config" openin_any=p openout_any=p shell_escape=f timeout 120 $e "$@" >"$W/out.log" 2>&1
}
printf '%s\n' '\typeout{CANARY-READ}CANARY-TEXT' > "$W/secret.tex"; cp "$W/secret.tex" inside.tex
printf '%s\n' '@article{leak, author={Ada Smoke}, title={Synthetic CANARYBIB}, journal={J}, year={2020}}' > "$W/secret.bib"; cp "$W/secret.bib" inside.bib
cat > fonts.tex <<'TEX'
\documentclass{article}
\usepackage[T1]{fontenc}
\usepackage{XCharter}
\usepackage[xcharter]{newtxmath}
\usepackage{mweights}
\usepackage[scale=0.9]{plex-sans}
\usepackage{zlmtt}
\usepackage{inconsolata}
\usepackage{fontawesome5}
\usepackage{natbib}
\begin{document}
Charter $x^2+\alpha$ \textsf{Plex} \texttt{Inconsolata} {\fontfamily{zlmtt}\selectfont LM Mono} \faGithub\ \citet{leak}
\bibliographystyle{econ}
\bibliography{inside}
\end{document}
TEX
cat > times.tex <<'TEX'
\documentclass{article}
\usepackage[T1]{fontenc}
\usepackage{newtxtext,newtxmath}
\begin{document}
Times $x^2$ {\fontfamily{cmr}\selectfont EC}
\end{document}
TEX
cat > xe.tex <<'TEX'
\documentclass{article}
\usepackage{fontspec}
\setmainfont{texgyrepagella}[Extension=.otf,UprightFont=*-regular,BoldFont=*-bold,ItalicFont=*-italic,BoldItalicFont=*-bolditalic]
\usepackage[scale=0.93]{plex-mono}
\usepackage{plex-sans}
\usepackage{unicode-math}
\setmathfont{texgyrepagella-math.otf}
\setmathfont{NewCMMath-Book.otf}[range={"29F5}]
\begin{document}
Pagella \textbf{bold} \textsf{Plex Sans} \texttt{Plex Mono} $\alpha+\sum_i x_i \mathbin{\char"29F5} y$
\end{document}
TEX
T="-interaction=nonstopmode -halt-on-error"
# bibtex exits 1 for a warning and 2 or more for an error.
for r in 1 2; do tex pdflatex $T fonts.tex || fail "fonts.tex: $(grep -a -m3 '^!' fonts.log)"; if [ $r = 1 ]; then rc=0; tex bibtex fonts || rc=$?; [ $rc -lt 2 ] || fail "bibtex econ: $(cat fonts.blg)"; fi; done
tex pdflatex $T fonts.tex || fail "fonts.tex: $(grep -a -m3 '^!' fonts.log)"
grep -qi canarybib fonts.bbl || fail "bibtex did not read the folder's own .bib"
tex pdflatex $T times.tex || fail "times.tex: $(grep -a -m3 '^!' times.log)"
tex xelatex $T xe.tex || fail "xe.tex: $(grep -a -m3 '^!' xe.log)"
for d in fonts:XCharter-Roman,XCharterMathMI,txsys,plxSans,Inconsolatazi4,LMMono10,FontAwesome5Brands times:TeXGyreTermesX,NewTXMI,SFRM1000 xe:TeXGyrePagella,TeXGyrePagellaMath,NewCMMath,IBMPlexSans,IBMPlexMono; do
  f=$(pdffonts "$(echo $d | cut -d: -f1).pdf") || fail "pdffonts $d"
  case "$f" in *"Type 3"*) fail "bitmap font in $d: $f";; esac
  for n in $(echo $d | cut -d: -f2 | tr , ' '); do case "$f" in *"$n"*) ;; *) fail "$n not in $d: $f";; esac; done
done
cat > read.tex <<'TEX'
\documentclass{article}
\newread\r
\def\try#1#2{\openin\r=#2 \ifeof\r\typeout{PROBE #1 refused}\else\closein\r\typeout{PROBE #1 READ}\fi}
\try{inside}{inside.tex}
\try{absolute}{@W@/secret.tex}
\try{parent}{../secret.tex}
\immediate\write18{touch shell-ran}
\input{@W@/secret.tex}
TEX
printf '%s\n' '\immediate\openout15=written-inside.tex \immediate\write15{x}\immediate\closeout15 \end' > winside.tex
printf '%s\n' '\immediate\openout15=../written-parent.tex \immediate\write15{x}\immediate\closeout15 \end' > wparent.tex
printf '%s\n' '\immediate\openout15=@W@/written-absolute.tex \immediate\write15{x}\immediate\closeout15 \end' > wabsolute.tex
sed -i "s#@W@#$W#g" read.tex wabsolute.tex
printf '%s\n' '\typeout{PROBE SE=\the\pdfshellescape}\stop' > sepdflatex.tex
printf '%s\n' '\typeout{PROBE SE=\the\shellescape}\stop' > sexelatex.tex
printf '%s\n' '\relax' '\citation{leak}' '\bibstyle{plain}' '\bibdata{inside}' > bin.aux
printf '%s\n' '\relax' '\citation{leak}' '\bibstyle{plain}' "\\bibdata{$W/secret}" > babs.aux
for mode in tex route; do
  for e in pdflatex xelatex; do
    rm -f read.log shell-ran written-inside.tex se$e.log
    $mode $e -interaction=nonstopmode se$e.tex || true
    grep -q 'PROBE SE=0' se$e.log || fail "$mode $e: shell escape is not off"
    $mode $e -interaction=nonstopmode read.tex || true
    grep -q 'PROBE inside READ' read.log || fail "$mode $e: the in-folder control read nothing"
    grep -q 'PROBE absolute refused' read.log && grep -q 'PROBE parent refused' read.log || fail "$mode $e read outside its folder"
    if grep -q CANARY read.log || test -e shell-ran; then fail "$mode $e: input outside its folder or ran a shell"; fi
    $mode $e -interaction=nonstopmode winside.tex || true; test -e written-inside.tex || fail "$mode $e: the in-folder control wrote nothing"
    $mode $e -interaction=nonstopmode wparent.tex || true; $mode $e -interaction=nonstopmode wabsolute.tex || true
    if test -e "$W/written-parent.tex" || test -e "$W/written-absolute.tex"; then fail "$mode $e wrote outside its folder"; fi
  done
  rm -f bin.bbl babs.bbl; $mode bibtex bin || true; $mode bibtex babs || true
  grep -qi canarybib bin.bbl || fail "$mode bibtex: the in-folder control read nothing"
  if grep -qi canarybib babs.bbl 2>/dev/null; then fail "$mode bibtex read a .bib by absolute path"; fi
done
for e in pdflatex xelatex; do
  rm -f se$e.log; tex env shell_escape=p $e -interaction=nonstopmode se$e.tex || true
  grep -q 'PROBE SE=2' se$e.log || fail "$e: the shell-escape control did not see restricted mode"
done
if command -v lualatex >/dev/null; then
  printf '%s\n' '\documentclass{article}' '\begin{document}x\end{document}' > lua.tex
  if tex lualatex $T lua.tex; then fail "lualatex compiled"; fi
  test ! -e lua.pdf || fail "lualatex wrote a PDF"
fi
printf '%s\n' '\documentclass{article}' '\begin{document}' "x \\input{$W/secret.tex}" '\end{document}' > pd.tex
pandoc -f latex -t plain pd.tex -o open.txt 2>/dev/null || true
grep -q CANARY-TEXT open.txt || fail "pandoc control: no read without --sandbox"
pandoc --sandbox -f latex -t plain pd.tex -o sandboxed.txt 2>/dev/null || true
if grep -q CANARY sandboxed.txt; then fail "pandoc --sandbox read a file"; fi
cd / && rm -rf "$W"
echo "tex smoke ok in $(( ($(date +%s%N) - T0) / 1000000 )) ms: pdflatex, xelatex, bibtex, pandoc ${PANDOC_VERSION}, 9 packages, folder-only reads and writes in both environments, shell escape off, no biber or gs, lualatex fails"`;

/**
 * The offline smoke run: the harness's own synthetic chart PDF (generated by tests/chart_panels/gen.py, so it carries
 * no paper's licence) through the extractor's commands, every one through paper-jail. It checks the bundle, not the
 * exit status: `run` exits 1 for a FAIL verdict as well as for a crash, and a synthetic page may not pass validation. A
 * bundle with a verdict line and index.json counted by o200k_base means every stage ran and nothing needed the network.
 *
 * The commands are those the extractor's code sends (reset, stage, the page count, the run under its time limit, the
 * two listings), written here as literals equal to extract-core.ts's (test/extractor-sandbox.test.ts holds them
 * equal), since a change to them must rebuild the template. The listings and the validate stage's hashes are checked
 * the way uploadBundle checks them: the same files, the same sizes, and each file's SHA-256.
 *
 * Then a second run on the same paper, with SMOKE_SENTINEL in the agent files that are never published (claims.json,
 * measure_disputes.json, ocr_misreads.json, the excuse files under the paper's one figure id): it must pass, its
 * report must show that section 4 read the claim and section 5 counted each excuse file's entry, and it must leave the
 * sentinel in no file under out/, and once extract/ is reset, in no file written since the second run began, so no
 * session starts with one. test/agent-text-route.test.ts checks the same on this machine.
 */
export const SMOKE_SENTINEL = "smokesentinel4e1b";
const SENTINEL_FILES = [
  ["claims.json", [{ claim: `${SMOKE_SENTINEL} claim`, where: `${SMOKE_SENTINEL} where`, expr: "7.31337", stated: 7.31337 }]],
  ["measure_disputes.json", { unnumbered1: [`${SMOKE_SENTINEL} bar`] }],
  ["ocr_misreads.json", { unnumbered1: [SMOKE_SENTINEL] }],
] as const;
/** The smoke run's paper id: a versioned arXiv id no real paper has. */
export const SMOKE_ID = "0000.00001v1";
const SMOKE_DIR = `extract/out/${SMOKE_ID}`;
/** The bundle check uploadBundle makes, in Python: the two listings, the hashes, and each listed file's bytes. */
const BUNDLE_CHECK = `${VENV}/bin/python -I -c '
import hashlib, json, os, sys
out, check, paper = json.loads(sys.argv[1]), json.loads(sys.argv[2]), sys.argv[3]
m = json.load(open(os.path.join(paper, "check", "bundle-hashes.json")))
assert out["ok"] and check["ok"] and m["ok"], "a listing or the hashes refused the bundle"
files = {e["path"]: e["bytes"] for e in out["entries"] if e["type"] == "f"}
assert files.keys() == m["out"].keys(), "the listing and the hashes name different files"
for folder, listed, hashed in (("out", files, m["out"]), ("check", {e["path"]: e["bytes"] for e in check["entries"]}, m["check"])):
    for name, h in hashed.items():
        data = open(os.path.join(paper, folder, name), "rb").read()
        assert listed[name] == h["bytes"] == len(data) and hashlib.sha256(data).hexdigest() == h["sha256"], folder + "/" + name
assert {"paper.md", "index.json"} <= files.keys() and "validation_report.md" not in files, "out/ files"
assert {"validation_report.md", "verdict.json", "bundle-hashes.json"} <= {e["path"] for e in check["entries"]}, "check/ files"
' "$LO" "$LC" "${SMOKE_DIR}"`;
export const SMOKE_COMMAND = [
  "set -euo pipefail",
  // runExtraction reads exit 124 (or 137 after KILL) as the time limit stopping the harness.
  'rc=0; timeout -k 1 1 sleep 5 || rc=$?; test "$rc" = 124 || { echo "timeout exit $rc"; exit 1; }',
  // stagePaper: a clean extract/, the PDF written where the server writes it, the paper's folder, its page count
  `${PAPER_JAIL} reset`,
  `cp /workspace/paper_extract/harness/tests/chart_panels/synth.pdf extract/${SMOKE_ID}.pdf`,
  `${PAPER_JAIL} stage ${SMOKE_ID}`,
  `P=$(set -o pipefail; timeout -k 5 60 ${PAPER_JAIL} pages ${SMOKE_ID} 2>/dev/null | grep '^Pages:' | head -c 256) || { echo "page count failed"; exit 1; }`,
  'printf "%s\\n" "$P" | grep -Eq "^Pages:[[:space:]]+[1-9][0-9]*$" || { echo "page count: $P"; exit 1; }',
  // runExtraction and uploadBundle
  `timeout -k 30 600 ${PAPER_JAIL} run ${SMOKE_ID} pdf > extract/run.log 2>&1 || true`,
  `LC=$(set -o pipefail; ${PAPER_JAIL} list ${SMOKE_ID} check | head -c 262145) || { echo "check listing: $LC"; tail -c 3000 extract/run.log; exit 1; }`,
  `LO=$(set -o pipefail; ${PAPER_JAIL} list ${SMOKE_ID} out | head -c 262145) || { echo "out listing: $LO"; exit 1; }`,
  BUNDLE_CHECK,
  `${VENV}/bin/python -I -c 'import json, sys; t = json.load(open(sys.argv[1]))["tokenizer"]; sys.exit(0 if t == "o200k_base" else "tokenizer: " + t)' "${SMOKE_DIR}/out/index.json"`,
  `grep -Eo "\\*\\*Verdict: (PASS|FAIL)\\*\\*" "${SMOKE_DIR}/check/validation_report.md"`,
  // the stages' output goes to the paper folder's log/; the run log on the root filesystem holds paper-jail's own lines
  `test -s "${SMOKE_DIR}/log/extract.log" && test -s "${SMOKE_DIR}/log/validate.log" || { echo "no stage logs in the paper folder"; exit 1; }`,
  'test "$(stat -c %s extract/run.log)" -le 65536 || { echo "the run log holds more than paper-jail\'s own lines"; exit 1; }',
  // the harness's other subcommands, on the bundle, and a removed one refused
  `${PAPER_EXTRACT_BIN} worklist "${SMOKE_DIR}" --json >/dev/null`,
  `ST=$(mktemp) && ${PAPER_EXTRACT_BIN} read "${SMOKE_DIR}" --status --json >"$ST"`,
  `${VENV}/bin/python -I -c 'import json, sys; i = json.load(open(sys.argv[1]))["id"]; sys.exit(0 if i == "${SMOKE_ID}" else "read --status id: " + str(i))' "$ST" && rm -f "$ST"`,
  `if ${PAPER_EXTRACT_BIN} decompose x >/dev/null 2>&1; then echo "decompose is still a subcommand"; exit 1; fi`,
  // Every program the harness starts goes through safe_exec: an unlisted program, a listed name at another path
  // and a shell are refused, and a listed tool runs.
  `${VENV}/bin/python -I -c '
import sys
from harness import safe_exec
def refused(cmd, **kw):
    try:
        safe_exec.run(cmd, capture_output=True, **kw)
    except PermissionError:
        return True
    return False
if not (refused(["sh", "-c", "true"]) and refused(["/tmp/tesseract", "--version"]) and refused(["pdfinfo", "-v"], shell=True)):
    sys.exit("safe_exec allowed a program outside its list")
if not (refused(["pdfinfo", "-v"], executable="/bin/sh") and refused(["pdfinfo", "-v"], preexec_fn=print)):
    sys.exit("safe_exec allowed executable= or preexec_fn=")
r = safe_exec.run(["tesseract", "--version"], capture_output=True, text=True)
sys.exit(0 if r.returncode == 0 else "tesseract did not run through safe_exec")
'`,
  // OCR as the figure checks run it: meaning.OCR_SETTINGS (--oem 1, one thread) reads words with this image's Tesseract
  // and language data, and a second call gets the same words from the OCR cache.
  `${VENV}/bin/python -I -c '
import sys, tempfile
from pathlib import Path
import harness, pymupdf
sys.path.insert(0, str(Path(harness.__file__).parent))
import meaning
d = Path(tempfile.mkdtemp())
img = d / "page.png"
pymupdf.open(sys.argv[1])[0].get_pixmap(dpi=300).save(img)
words = meaning._ocr_words(img, d / "cache")
if not words or meaning.WARNINGS:
    sys.exit("OCR with meaning.OCR_SETTINGS read no word: " + "; ".join(meaning.WARNINGS))
again = meaning._ocr_words(img, d / "cache")
sys.exit(0 if again == words and len(list((d / "cache").glob("*.json"))) == 1 else "the OCR cache did not give the words back")
' "extract/${SMOKE_ID}.pdf"`,
  // the sentinel run, on the same paper staged again, its agent files written where the server's agent-files step puts them
  'M=$(mktemp) && L=$(mktemp)',
  `${PAPER_JAIL} reset`,
  `cp /workspace/paper_extract/harness/tests/chart_panels/synth.pdf extract/${SMOKE_ID}.pdf`,
  `${PAPER_JAIL} stage ${SMOKE_ID}`,
  ...SENTINEL_FILES.map(([name, body]) => `printf '%s\\n' '${JSON.stringify(body)}' >"${SMOKE_DIR}/agent/${name}"`),
  `timeout -k 30 600 ${PAPER_JAIL} run ${SMOKE_ID} pdf > extract/run.log 2>&1 || { tail -c 3000 extract/run.log; exit 1; }`,
  `grep -q "^\\*\\*Verdict: PASS\\*\\*" "${SMOKE_DIR}/check/validation_report.md" || { echo "sentinel run: the report is not PASS"; exit 1; }`,
  // the run read every sentinel file: section 4's claim line, and section 5's count of each excuse file
  `grep -qx -e "- OK claim 1" "${SMOKE_DIR}/check/validation_report.md" || { echo "sentinel run: section 4 did not check the claim"; exit 1; }`,
  ...["measure_disputes.json", "ocr_misreads.json"].map(
    (name) => `grep -Fqx -e '- \`agent/${name}\`: 1 entry, 1 under a figure of this paper' "${SMOKE_DIR}/check/validation_report.md" || { echo "sentinel run: section 5 did not count agent/${name}"; exit 1; }`,
  ),
  // the file names only, never the line that held the sentinel
  `H=$(cd "${SMOKE_DIR}/out" && grep -rlF -e ${SMOKE_SENTINEL} -e 7.31337 .) || test $? = 1`,
  'if test -n "$H"; then echo "sentinel under out/ in:" $H; exit 1; fi',
  'echo "reset, stage, page count, time limit, both listings and the hashes, stage logs, worklist, read --status, safe_exec, OCR and the sentinel run ok, all through paper-jail"',
  `${PAPER_JAIL} reset`,
  `find / \\( -path /proc -o -path /sys -o -path /dev -o -path /run \\) -prune -o -type f -newer "$M" -print >"$L" 2>/dev/null || true`,
  `H=$(while IFS= read -r f; do if grep -qF -e ${SMOKE_SENTINEL} -e 7.31337 -- "$f" 2>/dev/null; then echo "$f"; fi; done <"$L")`,
  'rm -f "$M" "$L"',
  'if test -n "$H"; then echo "sentinel left after the smoke run in:" $H; exit 1; fi',
].join("\n");

async function must(sandbox: VercelSandboxSession, command: string, env?: Record<string, string>) {
  const result = await sandbox.run(env ? { command, env } : { command });
  if (result.exitCode !== 0) throw new Error(`extract sandbox prepare failed: ${command.slice(0, 200)}\n${(result.stderr || result.stdout).slice(-2000)}`);
  return result;
}

export const environment = VercelSandbox.environment({
  prepare: async (sandbox) => {
    for (const command of INSTALL_COMMANDS) await must(sandbox, command);
    for (const command of TEX_INSTALL_COMMANDS) await must(sandbox, command);
    for (const command of JAIL_INSTALL_COMMANDS) await must(sandbox, command);
    // From here on the template has the firewall every session gets, so the smoke run proves the offline path.
    await sandbox.setNetworkPolicy("deny-all");
    await must(sandbox, NETWORK_PROBE);
    const smoke = await must(sandbox, SMOKE_COMMAND, { ...EXTRACT_ENV });
    console.log(`extract sandbox smoke run: ${smoke.stdout.trim()}`);
    const texSmoke = await must(sandbox, TEX_SMOKE_COMMAND);
    console.log(`extract sandbox ${texSmoke.stdout.trim()}`);
    const jailSmoke = await must(sandbox, `${EXTRACT_HOME}/jail/jail-smoke`);
    console.log(`extract sandbox ${jailSmoke.stdout.trim().split("\n").at(-1)}`);
  },
});

const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * Sessions get 4 vCPUs (the size the five-paper run was measured on) and no network. eve makes session sandboxes
 * persistent, and Vercel snapshots a persistent sandbox each time it stops, so each session keeps at most one
 * snapshot and lets it expire a day after its last use, the shortest expiry Vercel allows.
 */
export default defineSandbox(() =>
  environment.open({
    networkPolicy: "deny-all",
    resources: { vcpus: 4 },
    snapshotExpiration: DAY_MS,
    keepLastSnapshots: { count: 1, expiration: DAY_MS, deleteEvicted: true },
  }),
);
