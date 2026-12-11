import { createHash } from "node:crypto";
import { defineSandbox } from "eve/sandbox";
import { VercelSandbox, type VercelSandboxSession } from "eve/sandbox/vercel";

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
/** util-linux and mount, Ubuntu 26.04's build: the version the template's base image ships. */
export const UTIL_LINUX_VERSION = "2.41.3-3ubuntu2.2";
const UV_SHA256 = "0bc2e0afabc7791518b20545e54bc5dec8c401b4063ce4b5060133a73210f8ee";

/** Where prepare installs everything the harness needs. Outside /workspace, so no session file can shadow it. */
export const EXTRACT_HOME = "/opt/paper-extract";
/** The harness's console script. The extractor tool runs exactly `paper-extract run <pdf> --route pdf --out <dir>`. */
export const PAPER_EXTRACT_BIN = `${EXTRACT_HOME}/venv/bin/paper-extract`;
/**
 * The environment every harness command runs with. views.py counts tokens with tiktoken's o200k_base and catches only
 * ImportError, so with no network it needs the vocabulary prepare downloaded into this cache.
 */
export const EXTRACT_ENV: Readonly<Record<string, string>> = { TIKTOKEN_CACHE_DIR: `${EXTRACT_HOME}/tiktoken` };

const UV = `${EXTRACT_HOME}/bin/uv`;
const VENV = `${EXTRACT_HOME}/venv`;
/** The one folder the server writes in (extract-core.ts's PDF_INBOX): root's, mode 755, so no command can write it. */
export const PDF_INBOX = `${EXTRACT_HOME}/inbox`;
/** The seccomp filter: written at the build by workspace/seccomp_filter.py, root's, 0644, in a root-owned folder. */
export const SECCOMP_FILTER = `${EXTRACT_HOME}/seccomp/filter.bpf`;
export const SECCOMP_SHA256 = "dcd40d713d7053cfccb7d7a00a49f96e35ab6e6b91102d013c47b47350b18953";
const UV_ENV = `UV_PYTHON_INSTALL_DIR=${EXTRACT_HOME}/python UV_CACHE_DIR=${EXTRACT_HOME}/uv-cache VIRTUAL_ENV=${VENV}`;

export const INSTALL_COMMANDS = [
  "sudo apt-get update -qq",
  "sudo DEBIAN_FRONTEND=noninteractive apt-get install -y -qq --no-install-recommends poppler-utils tesseract-ocr tesseract-ocr-eng ca-certificates",
  // setpriv (util-linux) loads the seccomp filter every command runs under, and mount (its own package) sets up each
  // command's view; both pinned, so a different build fails here rather than changing what the wrapper does.
  `sudo DEBIAN_FRONTEND=noninteractive apt-get install -y -qq --no-install-recommends util-linux=${UTIL_LINUX_VERSION} mount=${UTIL_LINUX_VERSION}`,
  // The PDF route calls pdfinfo, and tesseract for scans and chart labels.
  "command -v pdfinfo >/dev/null && tesseract --version >/dev/null",
  `sudo mkdir -p ${EXTRACT_HOME} && sudo chown "$(id -u):$(id -g)" ${EXTRACT_HOME} && mkdir -p ${EXTRACT_HOME}/bin`,
  `cd /tmp && curl -fsSLo uv.tar.gz https://github.com/astral-sh/uv/releases/download/${UV_VERSION}/uv-x86_64-unknown-linux-gnu.tar.gz` +
    ` && echo "${UV_SHA256}  uv.tar.gz" | sha256sum -c - && tar xzf uv.tar.gz -C ${EXTRACT_HOME}/bin --strip-components=1 && rm uv.tar.gz`,
  // The lock files are compiled for Python 3.12 and eve's base image ships 3.14, so uv installs its own build of
  // 3.12.16, which it checks against the SHA-256 in the download list compiled into this uv release.
  `${UV_ENV} ${UV} venv -q --python 3.12.16 --python-preference only-managed ${VENV}`,
  `${UV_ENV} ${UV} pip install -q --require-hashes -r /workspace/extract-requirements.txt -r /workspace/extract-build-requirements.txt`,
  // The harness from a copy, so the build leaves no build/ or egg-info in /workspace. --offline and
  // --no-build-isolation: setuptools comes from the hashed install above, never from the index.
  `rm -rf /tmp/paper_extract && cp -r /workspace/paper_extract /tmp/paper_extract` +
    ` && ${UV_ENV} ${UV} pip install -q --offline --no-deps --no-build-isolation /tmp/paper_extract && rm -rf /tmp/paper_extract`,
  // tiktoken checks the file against the hash it ships for o200k_base.
  `TIKTOKEN_CACHE_DIR=${EXTRACT_ENV.TIKTOKEN_CACHE_DIR} ${VENV}/bin/python -I -c 'import tiktoken; tiktoken.get_encoding("o200k_base")'`,
  `rm -rf ${EXTRACT_HOME}/uv-cache`,
  // The seccomp filter, written from source and checked against its pinned SHA-256 before it is installed root's.
  `sudo install -d -o root -g root -m 0755 ${EXTRACT_HOME}/seccomp && ${VENV}/bin/python -I /workspace/seccomp_filter.py x86_64 > /tmp/filter.bpf` +
    ` && echo "${SECCOMP_SHA256}  /tmp/filter.bpf" | sha256sum -c --quiet - && sudo install -o root -g root -m 0644 /tmp/filter.bpf ${SECCOMP_FILTER} && rm /tmp/filter.bpf`,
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
 * The template's last build step, once everything is installed: the bytecode is compiled in place, since nothing may
 * write it later, then the inbox is made, and the harness home (the inbox in it) and the sandbox user's home become
 * root's, with no group or other write (the home stays readable). No command after the build can change either: every one runs without capabilities
 * (unprivileged() below).
 */
export const LOCKDOWN_COMMANDS = [
  `${VENV}/bin/python -I -m compileall -q -j 4 ${VENV}/lib ${EXTRACT_HOME}/python >/dev/null`,
  `sudo install -d -o root -g root -m 0755 ${PDF_INBOX} && sudo chown -R root:root ${EXTRACT_HOME} "$HOME" && sudo chmod -R go-w ${EXTRACT_HOME} "$HOME" && sudo chmod 755 "$HOME"`,
  // so that nothing outside the working folders is writable to the commands (the smoke run checks it)
  "sudo chmod o-w /var/lib/pebble/default",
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
 * no paper's licence) through the extractor's command. It checks the bundle, not the exit status: `run` exits 1 for a
 * FAIL verdict as well as for a crash, and a synthetic page may not pass validation. A bundle with a verdict line and
 * index.json counted by o200k_base means every stage ran and nothing needed the network.
 *
 * It also runs, on the image's own tools, the other commands the extractor's code sends: the page count, the harness
 * under its time limit, and the bundle listing. Those are written here as literals equal to extract-core.ts's
 * (test/extractor-sandbox.test.ts holds them equal), since a change to them must rebuild the template.
 *
 * Then a second run on the same paper, with SMOKE_SENTINEL in the agent files that are never published (claims.json,
 * measure_disputes.json, ocr_misreads.json, the excuse files under the paper's one figure id): it must pass, its
 * report must show that section 4 read the claim and section 5 counted each excuse file's entry, and it must leave the
 * sentinel in no file under out/, and once the scratch folder is gone, in no file written since the second run began,
 * so no session starts with one.
 * test/agent-text-route.test.ts checks the same on this machine.
 */
export const SMOKE_SENTINEL = "smokesentinel4e1b";
const SENTINEL_FILES = [
  ["claims.json", [{ claim: `${SMOKE_SENTINEL} claim`, where: `${SMOKE_SENTINEL} where`, expr: "7.31337", stated: 7.31337 }]],
  ["measure_disputes.json", { unnumbered1: [`${SMOKE_SENTINEL} bar`] }],
  ["ocr_misreads.json", { unnumbered1: [SMOKE_SENTINEL] }],
] as const;
/**
 * How the extractor's server sends every command (extract-core.ts's unprivileged(), held equal by
 * test/extractor-sandbox.test.ts): user namespaces turned off for the whole sandbox first (the command does not run
 * if that write fails), every file descriptor above 2 closed, then, under a time limit, PID, mount, network and IPC
 * namespaces of its own. Their first process keeps the sandbox's capabilities and sets up the view: a fresh /proc, an
 * empty read-only /run, a fresh read-only /sys and a read-only /dev of six devices, the fd links and its own /dev/shm
 * (exit 121 if it can't), and it checks the seccomp filter's owner, mode and SHA-256 (exit 122). Then it runs the
 * whole shell text, its one argument, as its child: a bash that setpriv starts with no capability in any set,
 * no_new_privs and the seccomp filter, in a session of its own. The smoke runs are sent the same way.
 */
export const USERNS_OFF = "printf 0 > /proc/sys/user/max_user_namespaces || exit 120";
export const CLOSE_FDS = 'for f in /proc/$$/fd/*; do fd=${f##*/}; if [ "$fd" -gt 2 ]; then { exec {fd}>&-; } 2>/dev/null; fi; done';
export const NAMESPACE_SETUP =
  'R="/usr/bin/setpriv --reuid=0 --regid=0 --clear-groups -- /usr/bin/env -i"; ' +
  "$R /usr/bin/umount -n -l /proc && $R /usr/bin/mount -n -t proc -o nosuid,nodev,noexec proc /proc" +
  " && $R /usr/bin/mount -n -t tmpfs -o ro,nosuid,nodev,noexec,mode=0755,size=4k paper-extract-run /run" +
  " && $R /usr/bin/umount -n -l /sys && $R /usr/bin/mount -n -t sysfs -o ro,nosuid,nodev,noexec sysfs /sys" +
  " && $R /usr/bin/umount -n -l /dev && $R /usr/bin/mount -n -t tmpfs -o nosuid,noexec,mode=0755,size=4k paper-extract-dev /dev" +
  ' && $R /bin/sh -c "cd /dev && /usr/bin/mknod -m 666 null c 1 3 && /usr/bin/mknod -m 666 zero c 1 5 && /usr/bin/mknod -m 666 full c 1 7' +
  " && /usr/bin/mknod -m 666 random c 1 8 && /usr/bin/mknod -m 666 urandom c 1 9 && /usr/bin/ln -s /proc/self/fd fd" +
  " && /usr/bin/ln -s /proc/self/fd/0 stdin && /usr/bin/ln -s /proc/self/fd/1 stdout && /usr/bin/ln -s /proc/self/fd/2 stderr" +
  ' && /usr/bin/mkdir -m 755 shm"' +
  " && $R /usr/bin/mount -n -t tmpfs -o nosuid,nodev,noexec,mode=1777 paper-extract-shm /dev/shm" +
  " && $R /usr/bin/mount -n -o remount,ro,bind /dev || exit 121; " +
  `test "$(/usr/bin/stat -c %u:%g:%a:%F -- ${SECCOMP_FILTER})" = "0:0:644:regular file" && test "$(/usr/bin/sha256sum < ${SECCOMP_FILTER})" = "${SECCOMP_SHA256}  -" || exit 122`;
const namespaced = (flags: string) =>
  `/usr/bin/unshare ${flags} -- /bin/bash -c '${NAMESPACE_SETUP}; ` +
  `/usr/bin/setpriv --no-new-privs --inh-caps=-all --ambient-caps=-all --bounding-set=-all --seccomp-filter ${SECCOMP_FILTER} -- /usr/bin/setsid -w /bin/bash -c "$1"; exit' unprivileged`;
export const UNPRIVILEGED = namespaced("--pid --fork --mount --kill-child --net --ipc");
/** The smoke runs' time limit, in seconds. */
export const SMOKE_SECONDS = 600;

/**
 * A process one command leaves running, even in a session of its own, ends with that command. The first is sent as
 * the server sends commands; the second runs outside any namespace, so it sees every process in the sandbox. It fails
 * on the marked process, on any stopped process, and on any process of the sandbox user but the check's own and its
 * parents (the sandbox's init among them).
 */
export const LEFTOVER_START = "setsid /bin/bash -c 'exec -a paper-extract-leftover sleep 600' </dev/null >/dev/null 2>&1 &";
export const LEFTOVER_CHECK = [
  "if /usr/bin/grep -lsa 'paper-extract-lefto[v]er' /proc/[0-9]*/cmdline; then echo 'a process outlived its command'; exit 1; fi",
  "if /usr/bin/grep -ls '^State:[[:space:]]*[Tt]' /proc/[0-9]*/status; then echo 'a process is stopped'; exit 1; fi",
  `${VENV}/bin/python -I -c '
import os, sys
def field(pid, key):
    try:
        with open("/proc/%s/status" % pid) as f:
            for line in f:
                if line.startswith(key + ":"):
                    return line.split()[1]
    except OSError:
        pass
    return None
chain, p = set(), os.getpid()
while p > 0 and p not in chain:
    chain.add(p)
    p = int(field(p, "PPid") or 0)
uid = str(os.getuid())
left = [d for d in os.listdir("/proc") if d.isdigit() and int(d) not in chain and field(d, "Uid") == uid]
sys.exit("a process of this user outlived its command: " + " ".join(left[:5]) if left else 0)
'`,
].join("; ");
/**
 * Sent under a 3 s limit: a command that stops every process it may signal, then its own process group, still ends
 * at its limit (137, 5 s after it), and what it started ends with it. The namespace's first process, which holds the
 * capabilities, is not among them: the kernel delivers no signal to it from inside its namespace that it has no
 * handler for. The check first requires that its process group and session have their leaders inside its namespace
 * (exit 9 if not), so a wrapper without its own session fails here quickly.
 */
export const SIGNAL_CHECK =
  "read -r l < /proc/self/stat; set -- ${l##*) }; test \"$3\" != 0 && test \"$4\" != 0 || exit 9; setsid /bin/bash -c 'exec -a paper-extract-leftover sleep 600' </dev/null >/dev/null 2>&1 & sleep 0.2; kill -STOP -1; kill -STOP 0; sleep 600";
export const SIGNAL_CHECK_SECONDS = 3;
/** The signal check must end within this: its 3 s limit, timeout's 5 s grace, and room for the transport. */
export const SIGNAL_CHECK_MAX_MS = 30_000;
export const unprivileged = (command: string, seconds: number) =>
  `${USERNS_OFF}; ${CLOSE_FDS}; exec /usr/bin/timeout -k 5 ${seconds} ${UNPRIVILEGED} '${command.replaceAll("'", "'\\''")}'`;

/** node on the template's image, by absolute path. The smoke run checks it and every folder above it (see SMOKE_COMMAND). */
export const NODE = "/usr/local/bin/node";
/** The network check's own text: node fetches https://api.github.com with a 3 s limit and exits 0 only if the fetch fails. */
export const NETWORK_PROBE_TEXT =
  `${NODE} -e 'fetch("https://api.github.com",{signal:AbortSignal.timeout(3000)}).then(()=>process.exit(3),()=>process.exit(0))' >/dev/null 2>&1`;
export const NETWORK_PROBE_SECONDS = 30;
/**
 * Python run by the smoke run on NODE: the path and every folder above it are owned by root, none is a symlink, none is
 * writable by any other user (no group or other write bit, and the smoke run's own user can't write it), and the path
 * is a plain executable file. Exits with the reasons when any fails.
 */
export const NODE_PATH_CHECK = `
import os, stat, sys
path, bad, cur = sys.argv[1], [], "/"
for part in [""] + path.strip("/").split("/"):
    cur = os.path.join(cur, part) if part else "/"
    st = os.lstat(cur)
    if stat.S_ISLNK(st.st_mode): bad.append(cur + " is a symlink")
    if st.st_uid != 0: bad.append(cur + " is not owned by root")
    if st.st_mode & 0o022 or os.access(cur, os.W_OK): bad.append(cur + " is writable by another user")
st = os.lstat(path)
if not stat.S_ISREG(st.st_mode) or not os.access(path, os.X_OK): bad.append(path + " is not an executable file")
if bad: sys.exit("node: " + "; ".join(bad))
print("node path ok: " + path + " and every folder above it are owned by root, not symlinks, and writable by no other user")
`;
/**
 * The network check as the extractor's server sends it before a paper goes in (extract-core.ts holds the same text):
 * like every other command, with no capabilities, no_new_privs and the seccomp filter, in PID, mount and IPC
 * namespaces of its own and under a time limit, but in the sandbox's own network namespace, so the session's network
 * policy decides what it reaches. prepare sends it while the network is still open (it must exit 3) and again after
 * deny-all (it must exit 0).
 */
export const NETWORK_PROBE =
  `${USERNS_OFF}; ${CLOSE_FDS}; exec /usr/bin/timeout -k 5 ${NETWORK_PROBE_SECONDS} ${namespaced("--pid --fork --mount --kill-child --ipc")} '${NETWORK_PROBE_TEXT.replaceAll("'", "'\\''")}'`;

export const SMOKE_COMMAND = [
  "set -euo pipefail",
  // This run, like every command the server sends, has no capabilities and no_new_privs: a program the harness starts
  // holds no capability and can gain none, and the harness home and HOME are read-only to it.
  `${VENV}/bin/python -I -c '
import sys
from harness import safe_exec
r = safe_exec.run([sys.executable, "-I", "-c", "import sys; print(open(sys.argv[1]).read())", "/proc/self/status"], capture_output=True, text=True)
st = dict(line.split(":", 1) for line in r.stdout.splitlines() if ":" in line)
got = {k: st.get(k, "").strip() for k in ("CapInh", "CapPrm", "CapEff", "CapBnd", "CapAmb", "NoNewPrivs")}
want = dict.fromkeys(("CapInh", "CapPrm", "CapEff", "CapBnd", "CapAmb"), "0000000000000000") | {"NoNewPrivs": "1"}
sys.exit(0 if got == want else "a program the harness starts: " + repr(got))
'`,
  // Its /proc is its PID namespace's own (the pid there is the one bash has), and its process group and session have
  // their leaders inside that namespace.
  'read -r l < /proc/self/stat; test "${l%% *}" = "$$" || { echo "/proc belongs to another PID namespace"; exit 1; }; set -- ${l##*) }; test "$3" != 0 && test "$4" != 0 || { echo "the command shares a process group or session with what started it"; exit 1; }',
  // It is not its namespace's first process: that one holds the sandbox's capabilities, sits in another session, and
  // can't be read by the command.
  'test "$$" != 1 || { echo "the command is its namespace first process"; exit 1; }; read -r l < /proc/1/stat; set -- ${l##*) }; s1=$4; read -r l < /proc/self/stat; set -- ${l##*) }; test "$s1" != "$4" || { echo "the namespace first process shares the command session"; exit 1; }; grep -q "^CapPrm:[[:space:]]*0*[1-9a-f]" /proc/1/status || { echo "the namespace first process holds no capability"; exit 1; }; if cat /proc/1/environ >/dev/null 2>&1; then echo "the namespace first process is readable"; exit 1; fi; cat /proc/self/environ >/dev/null',
  // nor traced, nor its memory opened
  `${VENV}/bin/python -I -c '
import ctypes, errno, os, sys
libc = ctypes.CDLL(None, use_errno=True)
libc.ptrace.restype = ctypes.c_long
if libc.ptrace(16, 1, None, None) != -1:
    sys.exit("the command can trace its namespace first process")
try:
    os.close(os.open("/proc/1/mem", os.O_RDONLY))
    sys.exit("the command can open its namespace first process memory")
except PermissionError:
    pass
'`,
  // Its stdin, stdout and stderr are not sockets: /proc/$$ is the command's own bash, where /proc/self in $(...) would
  // be readlink's, with the substitution's pipe on 1.
  'for f in 0 1 2; do case "$(readlink /proc/$$/fd/$f)" in socket:*) echo "descriptor $f is a socket"; exit 1 ;; esac; done',
  // The wrapper's own tools are the pinned build.
  `test "$(setpriv --version)" = "setpriv from util-linux 2.41.3" && test "$(dpkg-query -W -f='\${Version}' util-linux mount)" = "${UTIL_LINUX_VERSION}${UTIL_LINUX_VERSION}" || { echo "setpriv or mount is not util-linux ${UTIL_LINUX_VERSION}"; exit 1; }`,
  // Its seccomp filter: in force in it and in what it starts; no socket outside AF_UNIX, AF_INET and AF_INET6, no
  // socketpair but AF_UNIX's, no io_uring or pidfd_getfd, and an x32 call kills the process. The controls: AF_UNIX and
  // AF_INET sockets and an AF_UNIX pair still work (prepare shows the refused calls work outside the filter).
  `${VENV}/bin/python -I -c '
import ctypes, errno, socket, subprocess, sys
bad = []
def mode(text):
    st = dict(line.split(":", 1) for line in text.splitlines() if ":" in line)
    return st.get("Seccomp", "").strip(), st.get("Seccomp_filters", "").strip()
for who, text in (("command", open("/proc/self/status").read()), ("grandchild", subprocess.run(["/bin/bash", "-c", "/bin/cat /proc/self/status"], capture_output=True, text=True).stdout)):
    m, n = mode(text)
    if m != "2" or not n.isdigit() or int(n) < 1:
        bad.append("%s Seccomp %s, filters %s" % (who, m, n))
for fam in (socket.AF_VSOCK, socket.AF_NETLINK, socket.AF_PACKET):
    for kind in (socket.SOCK_STREAM, socket.SOCK_DGRAM, socket.SOCK_SEQPACKET, socket.SOCK_RAW):
        try:
            socket.socket(fam, kind).close()
            bad.append("socket(%d, %d) works" % (fam, kind))
        except OSError as e:
            if e.errno != errno.EAFNOSUPPORT:
                bad.append("socket(%d, %d): %s" % (fam, kind, errno.errorcode.get(e.errno)))
try:
    socket.socketpair(socket.AF_INET)
    bad.append("socketpair(AF_INET) works")
except OSError as e:
    if e.errno != errno.EAFNOSUPPORT:
        bad.append("socketpair(AF_INET): %s" % errno.errorcode.get(e.errno))
for fam in (socket.AF_UNIX, socket.AF_INET):
    socket.socket(fam, socket.SOCK_STREAM).close()
for s in socket.socketpair(socket.AF_UNIX):
    s.close()
libc = ctypes.CDLL(None, use_errno=True)
for nr in (425, 426, 427, 438):
    if libc.syscall(nr, 0, 0, 0, 0, 0) != -1 or ctypes.get_errno() != errno.ENOSYS:
        bad.append("syscall %d: %s" % (nr, errno.errorcode.get(ctypes.get_errno())))
x32 = subprocess.run([sys.executable, "-I", "-c", "import ctypes; ctypes.CDLL(None).syscall(0x40000027)"])
if x32.returncode != -31:
    bad.append("an x32 call ended with %d, not SIGSYS" % x32.returncode)
sys.exit("seccomp: " + "; ".join(bad) if bad else 0)
'`,
  // /dev holds the five devices, the fd links and an empty /dev/shm of its own, read-only but for /dev/shm; /sys is a
  // fresh read-only sysfs with nothing mounted under it.
  `${VENV}/bin/python -I -c '
import os, stat, sys
bad = []
devices = {"null": (1, 3), "zero": (1, 5), "full": (1, 7), "random": (1, 8), "urandom": (1, 9)}
links = {"fd": "/proc/self/fd", "stdin": "/proc/self/fd/0", "stdout": "/proc/self/fd/1", "stderr": "/proc/self/fd/2"}
names = sorted(os.listdir("/dev"))
if names != sorted([*devices, *links, "shm"]):
    bad.append("/dev holds " + repr(names))
for n, (major, minor) in devices.items():
    st = os.lstat("/dev/" + n)
    if not stat.S_ISCHR(st.st_mode) or (os.major(st.st_rdev), os.minor(st.st_rdev)) != (major, minor) or stat.S_IMODE(st.st_mode) != 0o666 or st.st_uid != 0:
        bad.append("/dev/" + n)
for n, target in links.items():
    if not os.path.islink("/dev/" + n) or os.readlink("/dev/" + n) != target:
        bad.append("/dev/" + n)
st = os.lstat("/dev/shm")
if not stat.S_ISDIR(st.st_mode) or stat.S_IMODE(st.st_mode) != 0o1777 or os.listdir("/dev/shm"):
    bad.append("/dev/shm")
mounts = []
for line in open("/proc/self/mountinfo"):
    head, tail = line.split(" - ", 1)
    f = head.split()
    mounts.append((f[4], tail.split()[0], f[5].split(",")))
def top(at):
    m = [r for r in mounts if r[0] == at]
    return m[-1] if m else None
for at, fs, ro in (("/dev", "tmpfs", True), ("/dev/shm", "tmpfs", False), ("/sys", "sysfs", True)):
    r = top(at)
    if r is None or r[1] != fs or ("ro" in r[2]) != ro:
        bad.append("mount at %s: %r" % (at, r))
under = [r[0] for r in mounts if r[0].startswith(("/sys/", "/dev/")) and r[0] != "/dev/shm"]
if under:
    bad.append("mounts under /sys or /dev: " + repr(under))
sys.exit("dev and sys: " + "; ".join(bad) if bad else 0)
'`,
  // Every folder on PATH and every file a login shell reads (those its trace names, the profile, rc and logout files
  // whether or not they exist, and all of /etc/profile.d, where an empty file leaves no trace), and each folder above
  // them, is root's and not writable, and no BASH_ENV or ENV names another. The sweep's `exit` runs the logout files in
  // its full-capability login shell.
  'below() { case $1 in /*) ;; *) echo "$2 $1 is not an absolute path"; exit 1 ;; esac; local p=$1; while [ ! -e "$p" ]; do p=${p%/*}; p=${p:-/}; done; while :; do if [ -w "$p" ] || [ "$(stat -L -c %u "$p")" != 0 ]; then echo "$2 $1: $p is writable or not root"; exit 1; fi; [ "$p" = / ] && break; p=${p%/*}; p=${p:-/}; done; }',
  // An empty PATH entry means the current folder, which every command, eve's own full-capability ones included, would
  // then search; this PATH is the one those commands get too, since the wrapper passes the environment through.
  'case ":$PATH:" in *::*) echo "PATH has an empty entry"; exit 1 ;; esac',
  'for d in ${PATH//:/ }; do below "$d" "PATH folder"; done',
  `T=$(PS4='+ \${BASH_SOURCE[0]:-?} ' bash -lxc true 2>&1 || true); F=$(printf '%s\\n' "$T" | grep -o -E '^\\++ /[^ ]+' | awk '{print $2}' | sort -u || true); printf '%s\\n' "$F" | grep -qx /etc/profile || { echo "the login trace names no file"; exit 1; }`,
  'for f in $F "$HOME"/.bash_profile "$HOME"/.bash_login "$HOME"/.profile "$HOME"/.bashrc /etc/profile /etc/bash.bashrc /etc/profile.d /etc/profile.d/* "$HOME"/.bash_logout /etc/bash.bash_logout; do below "$f" "login file"; done',
  'test -z "${BASH_ENV-}" && test -z "${ENV-}" || { echo "BASH_ENV or ENV is set"; exit 1; }',
  // Outside the working folders and the five devices nothing of any type, /sys and /dev included, is writable to it and
  // nothing is its own, core dumps go to no program, it holds no file descriptor but 0, 1 and 2, and it can make no
  // user namespace.
  `W=$(find / -path /proc -prune -o \\( \\( ! -type l -writable \\) -o -user "$(id -u)" \\) -print 2>/dev/null | grep -v -E '^/(workspace|tmp|var/tmp|dev/shm)(/|$)|^/dev/(null|zero|full|random|urandom)$' | head -n 5 || true); if test -n "$W"; then echo "writable or owned after the build:" $W; exit 1; fi`,
  'case "$(cat /proc/sys/kernel/core_pattern)" in "|"*) echo "core dumps go to a program"; exit 1;; esac',
  // Yama's ptrace setting, printed for the build log ("absent" when the kernel has no Yama). Tracing within the
  // command's own PID namespace depends on it; the namespace keeps every process outside it out of reach.
  'printf "yama ptrace_scope: %s\\n" "$(cat /proc/sys/kernel/yama/ptrace_scope 2>/dev/null || echo absent)"',
  // The network probe's node, which the server names by path (NODE_PATH_CHECK).
  `${VENV}/bin/python -I -c '${NODE_PATH_CHECK}' ${NODE}`,
  'for f in /proc/$$/fd/*; do n=${f##*/}; if [ "$n" -gt 2 ] && readlink "$f" >/dev/null 2>&1; then echo "file descriptor $n is open: $(readlink "$f")"; exit 1; fi; done',
  'test "$(cat /proc/sys/user/max_user_namespaces)" = 0 || { echo "user namespaces are on"; exit 1; }',
  'if unshare -Ur true 2>/dev/null; then echo "a user namespace was made"; exit 1; fi',
  // It connects to no socket file anywhere, and its network namespace has no socket but its own.
  `{ find / \\( -path /proc -o -path /sys \\) -prune -o -type s -print0 2>/dev/null || true; } | ${VENV}/bin/python -I -c '
import socket, sys
reached = []
for p in sys.stdin.buffer.read().split(b"\\0"):
    for kind in (socket.SOCK_STREAM, socket.SOCK_SEQPACKET, socket.SOCK_DGRAM):
        if not p:
            break
        s = socket.socket(socket.AF_UNIX, kind)
        s.settimeout(2)
        try:
            s.connect(p)
            reached.append(p.decode(errors="replace"))
            break
        except OSError:
            pass
        finally:
            s.close()
sys.exit("a socket is reachable: " + repr(reached[:3]) if reached else 0)
'`,
  'for f in tcp tcp6 udp udp6; do test "$(tail -n +2 /proc/net/$f | wc -l)" = 0 || { echo "a socket in /proc/net/$f"; exit 1; }; done',
  `test "$(awk 'NR > 1 && NF >= 8' /proc/net/unix | wc -l)" = 0 || { echo "a named unix socket in this network namespace"; exit 1; }`,
  // Its mounts: one proc (its own), an empty read-only /run on top of everything that was under /run, no other mount
  // that reaches what /run covers, and none shared with another namespace.
  'test -z "$(ls -A /run)" || { echo "/run is not empty"; exit 1; }',
  `${VENV}/bin/python -I -c '
import sys
rows = []
for line in open("/proc/self/mountinfo"):
    head, tail = line.split(" - ", 1)
    f = head.split()
    rows.append({"dev": f[2], "root": f[3], "at": f[4], "opts": f[5].split(","), "tags": f[6:], "fs": tail.split()[0]})
bad = []
procs = [r["at"] for r in rows if r["fs"] == "proc"]
if procs != ["/proc"]:
    bad.append("proc mounts " + repr(procs))
top = [r for r in rows if r["at"] == "/run"][-1:]
if not top or top[0]["fs"] != "tmpfs" or "ro" not in top[0]["opts"]:
    bad.append("/run " + repr(top))
if any(t.startswith("shared:") for r in rows for t in r["tags"]):
    bad.append("a shared mount")
def under(a, b):
    return a == b or a.startswith(b.rstrip("/") + "/")
for h in [r for r in rows if r["at"].startswith("/run/")]:
    for r in rows:
        if r is not h and r["dev"] == h["dev"] and not under(r["at"], "/run") and (under(r["root"], h["root"]) or under(h["root"], r["root"])):
            bad.append(r["at"] + " reaches " + h["at"])
sys.exit("mounts: " + "; ".join(bad) if bad else 0)
'`,
  // runExtraction reads exit 124 (or 137 after KILL) as the time limit stopping the harness.
  'rc=0; timeout -k 1 1 sleep 5 || rc=$?; test "$rc" = 124 || { echo "timeout exit $rc"; exit 1; }',
  'S=$(mktemp -d) && cp /workspace/paper_extract/harness/tests/chart_panels/synth.pdf "$S/smoke.pdf"',
  // stagePaper's page count: one "Pages: <n>" line.
  `P=$(set -o pipefail; timeout -k 5 60 pdfinfo "$S/smoke.pdf" 2>/dev/null | grep '^Pages:' | head -c 256) || { echo "page count failed"; exit 1; }`,
  'printf "%s\\n" "$P" | grep -Eq "^Pages:[[:space:]]+[1-9][0-9]*$" || { echo "page count: $P"; exit 1; }',
  // The harness's run as the server sends it: PAPER_PDF_SHA256 is the PDF's SHA-256, taken here as the server takes it
  // from the bytes it fetched. A run without one refuses to start and writes nothing.
  'H0=$(set -o pipefail; sha256sum < "$S/smoke.pdf" | cut -c1-64) && test "${#H0}" = 64 || { echo "smoke.pdf: no SHA-256"; exit 1; }',
  `if env -u PAPER_PDF_SHA256 timeout -k 30 600 ${PAPER_EXTRACT_BIN} run "$S/smoke.pdf" --route pdf --out "$S/nohash" >"$S/log0" 2>&1; then echo "a run with no expected SHA-256 exited 0"; exit 1; fi`,
  'grep -q "no expected SHA-256 of the paper" "$S/log0" || { tail -c 1000 "$S/log0"; exit 1; }',
  'if test -e "$S/nohash"; then echo "a run with no expected SHA-256 wrote $S/nohash"; exit 1; fi',
  `PAPER_PDF_SHA256="$H0" timeout -k 30 600 ${PAPER_EXTRACT_BIN} run "$S/smoke.pdf" --route pdf --out "$S/out" >"$S/log" 2>&1 || true`,
  'B="$S/out/smoke/out"',
  'if ! test -s "$B/paper.md" || ! test -s "$B/index.json"; then tail -c 3000 "$S/log"; exit 1; fi',
  // uploadBundle's listing on this bundle: GNU find's -printf, every entry a folder or a plain file, sizes as stat gives them.
  `L=$(set -o pipefail; find "$B" -mindepth 1 \\( -type d -uid "$(id -u)" -printf 'd\\t0\\t%P\\n' \\) -o \\( -type f -links 1 -uid "$(id -u)" -printf 'f\\t%s\\t%P\\n' \\) -o -printf 'x\\t0\\t%P\\n' | head -c 262145) || { echo "bundle listing failed"; exit 1; }`,
  `printf "%s\\n" "$L" | ${VENV}/bin/python -I -c '
import os, sys
rows = [line.split("\\t") for line in sys.stdin.read().splitlines() if line]
bad = [r for r in rows if len(r) != 3 or r[0] not in ("d", "f") or (r[0] == "f" and int(r[1]) != os.path.getsize(os.path.join(sys.argv[1], r[2])))]
names = {r[2] for r in rows if len(r) == 3 and r[0] == "f"}
sys.exit("bundle listing: " + repr(bad[:3]) if bad or not {"paper.md", "index.json", "validation_report.md"} <= names else 0)
' "$B"`,
  `${VENV}/bin/python -I -c 'import json, sys; t = json.load(open(sys.argv[1]))["tokenizer"]; sys.exit(0 if t == "o200k_base" else "tokenizer: " + t)' "$B/index.json"`,
  'grep -Eo "\\*\\*Verdict: (PASS|FAIL)\\*\\*" "$B/validation_report.md"',
  // The other two subcommands Paper Desk uses; the bundle's id comes from the PDF's file name.
  `${PAPER_EXTRACT_BIN} worklist "$S/out/smoke" --json >/dev/null`,
  `${PAPER_EXTRACT_BIN} read "$S/out/smoke" --status --json >"$S/status.json"`,
  `${VENV}/bin/python -I -c 'import json, sys; i = json.load(open(sys.argv[1]))["id"]; sys.exit(0 if i == "smoke" else "read --status id: " + str(i))' "$S/status.json"`,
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
' "$S/smoke.pdf"`,
  // the sentinel run: its own scratch paper folder under $S, never a folder the snapshot keeps
  'M=$(mktemp) && L=$(mktemp) && W="$S/out/smoke" && mkdir -p "$W/agent"',
  ...SENTINEL_FILES.map(([name, body]) => `printf '%s\\n' '${JSON.stringify(body)}' >"$W/agent/${name}"`),
  `PAPER_PDF_SHA256="$H0" timeout -k 30 600 ${PAPER_EXTRACT_BIN} run "$W" --route pdf --out "$S/out" >"$S/log2" 2>&1 || { tail -c 3000 "$S/log2"; exit 1; }`,
  'grep -q "^\\*\\*Verdict: PASS\\*\\*" "$B/validation_report.md" || { echo "sentinel run: the report is not PASS"; exit 1; }',
  // the run read every sentinel file: section 4's claim line, and section 5's count of each excuse file
  'grep -qx -e "- OK claim 1" "$B/validation_report.md" || { echo "sentinel run: section 4 did not check the claim"; exit 1; }',
  ...["measure_disputes.json", "ocr_misreads.json"].map(
    (name) => `grep -Fqx -e '- \`agent/${name}\`: 1 entry, 1 under a figure of this paper' "$B/validation_report.md" || { echo "sentinel run: section 5 did not count agent/${name}"; exit 1; }`,
  ),
  // the file names only, never the line that held the sentinel
  `H=$(cd "$B" && grep -rlF -e ${SMOKE_SENTINEL} -e 7.31337 .) || test $? = 1`,
  'if test -n "$H"; then echo "sentinel under out/ in:" $H; exit 1; fi',
  'echo "page count, time limit, bundle listing, worklist, read --status, safe_exec, OCR and the sentinel run ok"',
  'rm -rf "$S"',
  `find / \\( -path /proc -o -path /sys -o -path /dev -o -path /run \\) -prune -o -type f -newer "$M" -print >"$L" 2>/dev/null || true`,
  `H=$(while IFS= read -r f; do if grep -qF -e ${SMOKE_SENTINEL} -e 7.31337 -- "$f" 2>/dev/null; then echo "$f"; fi; done <"$L")`,
  'rm -f "$M" "$L"',
  'if test -n "$H"; then echo "sentinel left after the smoke run in:" $H; exit 1; fi',
].join("\n");

/**
 * The server reads a bundle back as base64 lines on a command's stdout (extract-core.ts's readCommand, which this
 * equals; test/extractor-sandbox.test.ts holds them equal). The template build reads, the way the server does, a
 * 5 MiB file alone (MAX_FILE_BYTES) and 64 files of 64 KiB in one command (a full batch), and checks every byte arrives.
 */
export const readCheckCommand = (files: readonly { path: string; max: number }[]) => {
  const q = (t: string) => `'${t.replaceAll("'", "'\\''")}'`;
  return (
    "set -o pipefail; " +
    files
      .map(
        ({ path, max }) =>
          `test "$(realpath -e -- ${q(path)})" = "$(pwd -P)/"${q(path)} && test "$(find ${q(path)} -maxdepth 0 -type f -links 1 -uid "$(id -u)")" = ${q(path)} || exit 3; printf 'b '; head -c ${max + 1} -- ${q(path)} | base64 -w0 || exit 4; echo`,
      )
      .join("; ")
  );
};
export const READ_CHECK_DIR = "extract/read-check";
export const READ_CHECK_BATCHES: readonly (readonly { name: string; bytes: number }[])[] = [
  [{ name: "big", bytes: 5 * 1024 * 1024 }],
  Array.from({ length: 64 }, (_, i) => ({ name: `p${String(i + 1).padStart(2, "0")}`, bytes: 64 * 1024 })),
];
/** Makes the read check's files from /dev/urandom and prints `sha256  name` for each. */
export const READ_CHECK_SETUP =
  `rm -rf ${READ_CHECK_DIR} && mkdir -p ${READ_CHECK_DIR} && cd ${READ_CHECK_DIR} && ` +
  READ_CHECK_BATCHES.flat().map((f) => `head -c ${f.bytes} /dev/urandom > ${f.name}`).join(" && ") +
  ` && sha256sum ${READ_CHECK_BATCHES.flat().map((f) => f.name).join(" ")}`;

async function readCheck(sandbox: VercelSandboxSession): Promise<string> {
  const setup = await must(sandbox, unprivileged(READ_CHECK_SETUP, SMOKE_SECONDS));
  const sums = new Map(setup.stdout.trim().split("\n").map((l) => [l.slice(66), l.slice(0, 64)] as const));
  for (const batch of READ_CHECK_BATCHES) {
    const read = await must(sandbox, unprivileged(readCheckCommand(batch.map((f) => ({ path: `${READ_CHECK_DIR}/${f.name}`, max: f.bytes }))), SMOKE_SECONDS));
    const lines = read.stdout.split("\n").filter((l) => l !== "");
    const ok =
      lines.length === batch.length &&
      batch.every((f, i) => {
        const b64 = lines[i]!.startsWith("b ") ? lines[i]!.slice(2) : "";
        const bytes = Buffer.from(b64, "base64");
        return bytes.toString("base64") === b64 && bytes.length === f.bytes && createHash("sha256").update(bytes).digest("hex") === sums.get(f.name);
      });
    if (!ok) throw new Error(`extract sandbox prepare failed: the read check got ${lines.length} of ${batch.length} files back whole (${read.stdout.length} bytes of stdout)`);
  }
  await must(sandbox, unprivileged(`rm -rf ${READ_CHECK_DIR}`, SMOKE_SECONDS));
  return `read check ok: ${READ_CHECK_BATCHES.map((b) => `${b.length} file(s), ${b.reduce((n, f) => n + f.bytes, 0)} bytes`).join("; ")}`;
}

/**
 * The server's way in, as it sends it (extract-steps.ts's stagePaper, held equal by test/extractor-sandbox.test.ts):
 * eve's writeFiles to the inbox, then a wrapped command that copies the file to extract/ and checks its SHA-256. The
 * build fails if either fails, then removes extract/. The inbox keeps the check's file, which is root's to write.
 */
export const INBOX_CHECK_BYTES = Buffer.from("%PDF-1.4\n% paper-extract inbox check\n");
export const INBOX_CHECK_STAGE =
  'rm -rf extract && mkdir -p extract && cp -- /opt/paper-extract/inbox/paper.pdf extract/inbox-check.pdf && h=$(sha256sum < extract/inbox-check.pdf) && test "$h" = "d5b3b44b3e23050241beb8934fdf6c8576406160c1cf990d728d7718a4c04744  -" || exit 4';

/** extract-core.ts's INBOX_SEAL and SWEEP_COMMAND, run with full capabilities (held equal by the tests). */
export const INBOX_SEAL = `test -f ${PDF_INBOX}/paper.pdf && test ! -L ${PDF_INBOX}/paper.pdf && /usr/bin/chown 0:0 ${PDF_INBOX}/paper.pdf && /usr/bin/chmod 0444 ${PDF_INBOX}/paper.pdf`;
export const SWEEP_COMMAND = [
  `/usr/bin/rm -f -- ${PDF_INBOX}/paper.pdf || exit 1`,
  'r=$(/usr/bin/readlink /proc/$$/ns/pid) && test -n "$r" || exit 1',
  "for t in 1 2 3 4 5 6 7 8 9 10; do",
  "  left=",
  "  for p in /proc/[0-9]*; do",
  '    s=; read -r s 2>/dev/null < "$p/stat"; s=${s##*) }; set -- "$p"/task/[0-9]*',
  '    if [ "${s%% *}" = Z ] && [ $# -le 1 ]; then continue; fi',
  '    n=$(/usr/bin/readlink "$p/ns/pid" 2>/dev/null) || n=',
  '    if [ -z "$n" ]; then',
  '      if [ -e "$p" ]; then left="$left ${p#/proc/}?"; fi',
  "      continue",
  "    fi",
  '    test "$n" = "$r" && continue',
  '    kill -KILL "${p#/proc/}" 2>/dev/null',
  '    left="$left ${p#/proc/}"',
  "  done",
  '  test -z "$left" && exit 0',
  "  /usr/bin/sleep 0.2",
  "done",
  `echo "processes outside the sandbox's PID namespace remain:$left"; exit 1`,
].join("\n");

async function inboxCheck(sandbox: VercelSandboxSession): Promise<string> {
  await sandbox.writeFiles({ files: [{ path: `${PDF_INBOX}/paper.pdf`, content: INBOX_CHECK_BYTES }] });
  await must(sandbox, INBOX_SEAL);
  await must(sandbox, unprivileged(INBOX_CHECK_STAGE, SMOKE_SECONDS));
  await must(sandbox, unprivileged("rm -rf extract", SMOKE_SECONDS));
  return `inbox check ok: ${INBOX_CHECK_BYTES.length} bytes through ${PDF_INBOX}`;
}

/**
 * The filter's control, run with full capabilities outside the filter: a socket of each family whose refusal in the
 * smoke run has to come from the filter opens here, so those refusals are the filter's. It prints what the two refused
 * calls return here, for the log.
 */
export const FILTER_CONTROL = `${VENV}/bin/python -I -c '
import ctypes, errno, socket, sys
bad = []
for fam, kind in ((socket.AF_VSOCK, socket.SOCK_STREAM), (socket.AF_NETLINK, socket.SOCK_DGRAM)):
    try:
        socket.socket(fam, kind).close()
    except OSError as e:
        bad.append("socket(%d, %d): %s" % (fam, kind, errno.errorcode.get(e.errno)))
libc = ctypes.CDLL(None, use_errno=True)
seen = []
for nr, name in ((425, "io_uring_setup"), (438, "pidfd_getfd")):
    libc.syscall(nr, 0, 0, 0)
    seen.append("%s %s" % (name, errno.errorcode.get(ctypes.get_errno())))
if bad:
    sys.exit("filter control: " + "; ".join(bad))
print("filter control ok: the families the filter refuses open outside it; " + ", ".join(seen))
'`;

/** Every namespace a wrapped command sees (IPC, mount, network, PID) differs from the sandbox's own. */
export const NAMESPACE_LIST = "for n in ipc mnt net pid; do /usr/bin/readlink /proc/self/ns/$n; done";
async function namespaceCheck(sandbox: VercelSandboxSession): Promise<string> {
  const inside = (await must(sandbox, unprivileged(NAMESPACE_LIST, SMOKE_SECONDS))).stdout.trim().split("\n");
  const outside = (await must(sandbox, NAMESPACE_LIST)).stdout.trim().split("\n");
  const ok = inside.length === 4 && outside.length === 4 && inside.every((n, i) => /^[a-z]+:\[\d+\]$/.test(n) && /^[a-z]+:\[\d+\]$/.test(outside[i]!) && n !== outside[i]);
  if (!ok) throw new Error(`extract sandbox prepare failed: the namespace check got ${JSON.stringify(inside)} inside, ${JSON.stringify(outside)} outside`);
  return "namespace check ok: IPC, mount, network and PID namespaces of its own";
}

/**
 * The sweep's case: a process in a PID namespace of its own that outlives the command that started it (only a
 * full-capability command can make one) is gone after the sweep.
 */
export const SWEEP_PLANT = "/usr/bin/setsid /usr/bin/unshare --pid --fork /bin/bash -c 'exec -a paper-extract-swept /usr/bin/sleep 600' </dev/null >/dev/null 2>&1 &";
const sweptCount = "$(/usr/bin/grep -lsa 'paper-extract-swep[t]' /proc/[0-9]*/cmdline | /usr/bin/wc -l)";
export const SWEEP_PLANTED = `for i in $(/usr/bin/seq 50); do test ${sweptCount} != 0 && exit 0; /usr/bin/sleep 0.1; done; echo 'the planted process never started'; exit 1`;
export const SWEEP_GONE = `for i in $(/usr/bin/seq 50); do test ${sweptCount} = 0 && exit 0; /usr/bin/sleep 0.1; done; echo 'the planted process outlived the sweep'; exit 1`;
async function sweepCheck(sandbox: VercelSandboxSession): Promise<string> {
  await must(sandbox, SWEEP_PLANT);
  await must(sandbox, SWEEP_PLANTED);
  await must(sandbox, SWEEP_COMMAND);
  await must(sandbox, SWEEP_GONE);
  return "sweep check ok: a process in another PID namespace is gone";
}

async function must(sandbox: VercelSandboxSession, command: string, env?: Record<string, string>) {
  const result = await sandbox.run(env ? { command, env } : { command });
  if (result.exitCode !== 0) throw new Error(`extract sandbox prepare failed: ${command.slice(0, 200)}\n${(result.stderr || result.stdout).slice(-2000)}`);
  return result;
}

/**
 * The template's build: the installs, the lock-down, then the firewall and the smoke runs. After the lock-down every
 * command goes through unprivileged() but the network probe and the leftover check (test/extractor-sandbox.test.ts runs
 * this against a recording stand-in to hold that).
 */
export async function prepareTemplate(sandbox: VercelSandboxSession): Promise<void> {
  for (const command of INSTALL_COMMANDS) await must(sandbox, command);
  for (const command of TEX_INSTALL_COMMANDS) await must(sandbox, command);
  for (const command of LOCKDOWN_COMMANDS) await must(sandbox, command);
  // The network probe as the server sends it reaches the network while it is still open, so its pass after deny-all
  // is the firewall's doing.
  const open = await sandbox.run({ command: NETWORK_PROBE });
  if (open.exitCode !== 3) throw new Error(`extract sandbox prepare failed: the network probe did not reach the open network (exit ${open.exitCode})`);
  // From here on the template has the firewall every session gets, so the smoke run proves the offline path.
  await sandbox.setNetworkPolicy("deny-all");
  const closed = await must(sandbox, NETWORK_PROBE);
  console.log(`extract sandbox network probe ok: exit ${open.exitCode} with the network open, exit ${closed.exitCode} under deny-all`);
  console.log(`extract sandbox ${(await must(sandbox, FILTER_CONTROL)).stdout.trim()}`);
  console.log(`extract sandbox ${await inboxCheck(sandbox)}`);
  console.log(`extract sandbox ${await namespaceCheck(sandbox)}`);
  // Both smoke runs are sent as the server sends every command: with no capabilities and no_new_privs.
  const smoke = await must(sandbox, unprivileged(SMOKE_COMMAND, SMOKE_SECONDS), { ...EXTRACT_ENV });
  for (const line of smoke.stdout.trim().split("\n")) console.log(`extract sandbox smoke run: ${line}`);
  const texSmoke = await must(sandbox, unprivileged(TEX_SMOKE_COMMAND, SMOKE_SECONDS));
  console.log(`extract sandbox ${texSmoke.stdout.trim()}`);
  console.log(`extract sandbox ${await readCheck(sandbox)}`);
  const started = Date.now();
  const stopped = await sandbox.run({ command: unprivileged(SIGNAL_CHECK, SIGNAL_CHECK_SECONDS) });
  const took = Date.now() - started;
  if (stopped.exitCode !== 137 || took > SIGNAL_CHECK_MAX_MS) {
    throw new Error(`extract sandbox prepare failed: the signal check ended with ${stopped.exitCode} after ${took} ms`);
  }
  console.log(`extract sandbox signal check ok: exit 137 after ${took} ms`);
  console.log(`extract sandbox ${await sweepCheck(sandbox)}`);
  await must(sandbox, unprivileged(LEFTOVER_START, SMOKE_SECONDS));
  await must(sandbox, LEFTOVER_CHECK);
}

export const environment = VercelSandbox.environment({ prepare: prepareTemplate });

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
