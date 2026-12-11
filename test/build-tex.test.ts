import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { hasPython, runPython } from "./support/python";

/**
 * build_tex.py runs biber only on a .bcf it has checked: biblatex's own biber options, and datasources that are plain
 * BibTeX files inside the build folder, named by a relative path with no symbolic link on the way. biber runs with no
 * config file and looks its data files up in the build folder. Anything else fails the TeX stage, so `--route auto`
 * falls back to the PDF route. test/support/bcf-check.py writes the cases.
 */
const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const VENDOR = join(ROOT, "agent/subagents/extractor/sandbox/workspace/paper_extract");

type Main = { code: number; error: string | null; programs: string[]; biber: string[] | null; engines: string[][] };
let cached: Record<string, string | null | Main> | undefined;
const results = () => {
  if (!cached) {
    const r = runPython([join(ROOT, "test/support/bcf-check.py"), VENDOR]);
    assert.equal(r.status, 0, r.stderr);
    cached = JSON.parse(r.stdout) as Record<string, string | null | Main>;
  }
  return cached;
};
const skip = { skip: !hasPython && "no python3 on this machine" };

test("a .bcf shaped like biblatex's, naming BibTeX files in the build folder, passes", skip, () => {
  const o = results();
  for (const name of ["benign", "benign_subfolder", "no_datasource", "comment_outside_name"]) assert.equal(o[name], null, name);
});

test("a .bcf whose datasource leaves the build folder, or isn't a plain BibTeX file there, is refused", skip, () => {
  const o = results();
  const refused = {
    absolute: /not a plain relative path/,
    parent: /not a plain relative path/,
    parent_inside: /not a plain relative path/,
    home: /not a plain relative path/,
    remote: /not a plain relative path/,
    link_out: /symbolic link/,
    folder_link_out: /symbolic link/,
    benign_link_inside: /symbolic link/,
    missing: /not a file in the build folder/,
    glob: /not a plain BibTeX file/,
    biblatexml: /not a plain BibTeX file/,
    not_file_type: /not a plain BibTeX file/,
  };
  for (const [name, re] of Object.entries(refused)) assert.match(String(o[name]), re, name);
});

test("a .bcf that sets another biber option, declares entities, or can't be read is refused", skip, () => {
  const o = results();
  assert.match(String(o.input_directory), /biber option 'input_directory'/);
  assert.match(String(o.glob_option), /biber option 'glob_datasources'/);
  assert.match(String(o.doctype), /document type, entities or XInclude/);
  assert.match(String(o.malformed), /not well-formed/);
  assert.match(String(o.latin1), /UTF-8/);
  assert.match(String(o.linked_bcf), /link or too large/);
  assert.match(String(o.huge), /link or too large/);
});

test("a .bcf in any other shape than the one biblatex writes is refused", skip, () => {
  const o = results();
  const refused = {
    comment_in_name: /not a plain BibTeX file/,
    pi_in_name: /not a plain BibTeX file/,
    child_in_name: /not a plain BibTeX file/,
    extra_attribute: /not a plain BibTeX file/,
    foreign_ns_datasource: /outside the bcf namespace/,
    prefixed_attribute: /outside the bcf namespace/,
    key_with_child: /biber option 'debug'/,
    upper_component: /options for the component 'BIBER'/,
    declared_latin1: /not plain UTF-8/,
    bom: /not plain UTF-8/,
    non_ascii_name: /not a plain relative path/,
  };
  for (const [name, re] of Object.entries(refused)) assert.match(String(o[name]), re, name);
});

test("build_tex.py stops before biber on a refused .bcf, and runs biber with no config file on a checked one", skip, () => {
  const o = results();
  const ok = o.main_benign as Main;
  assert.equal(ok.code, 0, String(ok.error));
  assert.deepEqual(ok.biber, ["biber", "--noconf", "--input-directory=.", "--output-file=main.bbl", "--", "main"]);
  for (const name of ["main_parent", "main_option"]) {
    const m = o[name] as Main;
    assert.equal(m.code, 1, name);
    assert.match(String(m.error), /^biber not run: /, name);
    assert.deepEqual(m.programs, ["pdflatex"], name);
  }
});

test("every TeX engine pass runs with -no-shell-escape, -no-parse-first-line, its own format, nonstopmode and -halt-on-error", skip, () => {
  const ok = results().main_benign as Main;
  assert.equal(ok.engines.length, 3);
  for (const argv of ok.engines) {
    assert.deepEqual(argv, ["pdflatex", "-no-shell-escape", "-no-parse-first-line", "-interaction=nonstopmode",
      "-halt-on-error", "-fmt=pdflatex", "--", "main.tex"]);
  }
  const src = readFileSync(join(VENDOR, "harness/build_tex.py"), "utf8");
  // engines start only through compile_cmd, in every pass and retry
  assert.equal([...src.matchAll(/run\(compile_cmd\(engine\), "l[123]\.log"\)/g)].length, 4);
  assert.doesNotMatch(src, /\[\s*"(?:pdf|xe|lua)latex"/, "no argv list names an engine directly");
  assert.match(src, /def compile_cmd\(eng\):\n\s+return safe_exec\.engine_argv\(eng, main_name\)/);
});

test("a paper that needs lualatex stops at stage 1b with the reason, before any engine runs it", skip, () => {
  const o = results();
  for (const name of ["main_lualatex", "main_lualatex_retry"]) {
    const m = o[name] as Main;
    assert.equal(m.code, 1, name);
    assert.match(String(m.error), /^lualatex is not run: under openout_any=p luaotfload cannot write its font cache/, name);
    assert.ok(!m.programs.includes("lualatex"), name);
  }
  assert.deepEqual((o.main_lualatex as Main).programs, []);
});

test("build_tex.py starts biber in one place, after bcf_problem", () => {
  const src = readFileSync(join(VENDOR, "harness/build_tex.py"), "utf8");
  assert.equal([...src.matchAll(/\["biber"/g)].length, 1, "one argv starts with biber");
  assert.match(src, /why = bcf_problem\(bcf, build_root\)\n\s+if why:\n\s+sys\.exit\(f"biber not run: \{why\}"\)\n\s+brc = run\(\["biber", \*BIBER_ARGS, f"--output-file=\{stem\}\.bbl", "--", stem\], "b\.log"\)/);
});

type Entry = { id: string; number: string; page: string | null };
type Stage = { rc: number; err: string[]; outside: string[] };
type Ids = {
  prepare_rc: number;
  prepare_err: string;
  figures: Entry[];
  tables: Entry[];
  tables_bad_id: Stage;
  assemble_bad_id: Stage;
  assemble_bad_page: Stage;
};
let ids: Ids | undefined;
const hostile = () => {
  if (!ids) {
    const r = runPython([join(ROOT, "test/support/hostile-ids.py"), VENDOR]);
    assert.equal(r.status, 0, r.stderr);
    ids = JSON.parse(r.stdout) as Ids;
  }
  return ids;
};

test("a float number from the .aux names a file only when it is 1 to 4 ASCII digits; a page is kept only as digits", skip, () => {
  const o = hostile();
  assert.equal(o.prepare_rc, 0, o.prepare_err);
  assert.deepEqual(o.figures, [
    { id: "figU1", number: "../../x", page: null },
    { id: "figU2", number: "\u00b2", page: null },
    { id: "figU3", number: "999999999999", page: "3" },
    { id: "fig4", number: "4", page: "5" },
  ]);
  assert.deepEqual(o.tables, [
    { id: "tableU1", number: "1/../../z", page: null },
    { id: "table02", number: "2", page: "6" },
  ]);
});

type Run = { rc: number | null; seconds: number; err: string; equation_number: string; tikzset_left: boolean; author_text: string };
const RUNS = ["plain", "drawing_setup", "author_block", "aux_number", "aux_number_digits", "footnote_mark", "box_arguments", "image_page"] as const;

test("prepare_tex and texmath read a long run of spaces, digits or commands once: a TikZ setup, the author block, an .aux number, a cell or display; a run of digits too long for a number stops nothing", skip, () => {
  const r = runPython([join(ROOT, "test/support/long-runs.py"), VENDOR]);
  assert.equal(r.status, 0, r.stderr);
  const o = JSON.parse(r.stdout) as Record<(typeof RUNS)[number], Run> & {
    texmath: { rc: number | null; seconds: number; err: string; calls: Record<string, [number, number]> };
  };
  // A run of 1,000,000 characters (4,000,000 for texmath) takes about a second when it is read once, and many minutes
  // when a pattern reads it again from each position; the helper stops a case at 120 s.
  for (const name of RUNS) {
    const run = o[name];
    assert.equal(run.rc, 0, `${name}: ${run.err}`);
    assert.ok(run.seconds < 60, `${name}: ${run.seconds} s`);
    assert.match(run.author_text, /"author": \["Ann Bo"\]/, name);
  }
  assert.equal(o.drawing_setup.tikzset_left, false);
  assert.equal(o.aux_number.equation_number, "77777777…(1000001)");
  // a run of digits converted to a number: a run too long for a number LaTeX prints is left as it is, not converted
  assert.equal(o.aux_number_digits.equation_number, "77777777…(1000000)");
  assert.equal(o.plain.equation_number, "1…(1)");
  assert.equal(o.texmath.rc, 0, o.texmath.err);
  assert.deepEqual(Object.keys(o.texmath.calls).sort(), ["cell_to_text commands", "cell_to_text opens", "cell_to_text spaces",
    "tex_to_text commands", "tex_to_text opens", "tex_to_text spaces"]);
});

test("latex_tables.py and assemble.py refuse a manifest id or page that could name a path, and write nothing outside the paper", skip, () => {
  const o = hostile();
  assert.deepEqual(o.tables_bad_id, { rc: 1, err: ["table id '../../escaped' cannot name a file"], outside: [] });
  assert.deepEqual(o.assemble_bad_id, { rc: 1, err: ["figure '../escaped' (page '5') cannot name a file"], outside: [] });
  assert.deepEqual(o.assemble_bad_page, { rc: 1, err: ["figure 'fig4' (page '1/../../escaped') cannot name a file"], outside: [] });
});

type Pin = { trees: Record<string, string>; empty: boolean; link_gone: boolean; fake_tree_intact: boolean; passed_through: string[] };
type PinOut = Record<"plain" | "shipped_folder" | "shipped_link", Pin> & {
  kpsewhich?: Record<"home_with_setting" | "tilde_with_default" | "home_pinned" | "tilde_pinned" | "article_pinned", boolean>;
};
let pin: PinOut | undefined;
const pinned = () => {
  if (!pin) {
    const r = runPython([join(ROOT, "test/support/texmf-pin.py"), VENDOR]);
    assert.equal(r.status, 0, r.stderr);
    pin = JSON.parse(r.stdout) as PinOut;
  }
  return pin;
};

test("TeX, BibTeX and biber get empty per-user TeX trees under build/_texmf, whatever the environment says", skip, () => {
  const o = pinned();
  for (const name of ["plain", "shipped_folder", "shipped_link"] as const) {
    assert.deepEqual(o[name], {
      trees: { TEXMFHOME: "home", TEXMFCONFIG: "config", TEXMFVAR: "var" },
      empty: true,
      link_gone: true,
      fake_tree_intact: true,
      passed_through: [],
    }, name);
  }
});

test("a package that exists only in a TEXMFHOME or ~/texmf outside the build is never found (where kpsewhich is installed)", skip, (t) => {
  const k = pinned().kpsewhich;
  if (!k) return t.skip("no kpsewhich on this machine");
  // with those settings kpathsea finds both, so the test can tell
  assert.equal(k.home_with_setting, true);
  assert.equal(k.tilde_with_default, true);
  assert.equal(k.home_pinned, false);
  assert.equal(k.tilde_pinned, false);
  assert.equal(k.article_pinned, true, "the distribution's own files are still found");
});

type Attempt = { result: string[] | null; stopped: string | null; outside_copied?: boolean; copied_anything?: boolean };
type Read = { found: boolean; stopped: string | null };
type AgentOut = Record<string, Attempt> & {
  assemble: { rc: number; err: string[]; outside_copied: boolean };
  read_regular: Read;
  read_missing: Read;
  read_file_link: Read;
  read_folder_link: Read;
  read_a_folder: Read;
};
let agentOut: AgentOut | undefined;
const agent = () => {
  if (!agentOut) {
    const r = runPython([join(ROOT, "test/support/agent-files.py"), VENDOR]);
    assert.equal(r.status, 0, r.stderr);
    agentOut = JSON.parse(r.stdout) as AgentOut;
  }
  return agentOut;
};

test("agent/data and agent/code are copied into out/ only as regular files; a link or a folder there stops the run first", skip, () => {
  const o = agent();
  assert.deepEqual(o.copy_regular!.result, ["code/run.py", "figures/fig1.json"]);
  const stops = {
    copy_file_link: "agent/data/zz_evil.json goes through a symbolic link",
    copy_dangling_link: "agent/data/gone.json goes through a symbolic link",
    copy_folder_in_data: "agent/data/sub is not a regular file",
    copy_data_link: "agent/data goes through a symbolic link",
  };
  for (const [name, why] of Object.entries(stops)) {
    assert.equal(o[name]!.stopped, why, name);
    assert.equal(o[name]!.copied_anything, false, name);
  }
  assert.match(String(o.copy_agent_link!.stopped), /symbolic link/);
  assert.deepEqual(o.assemble, { rc: 1, err: ["agent/data/zz_evil.json goes through a symbolic link"], outside_copied: false });
});

test("an agent file is read only as a regular file with no link on the way", skip, () => {
  const o = agent();
  assert.deepEqual(o.read_regular, { found: true, stopped: null });
  assert.deepEqual(o.read_missing, { found: false, stopped: null });
  assert.match(String(o.read_file_link.stopped), /goes through a symbolic link/);
  assert.match(String(o.read_folder_link.stopped), /goes through a symbolic link/);
  assert.match(String(o.read_a_folder.stopped), /is not a regular file/);
});

test("both assemblers copy agent sidecars only through agent_files.copy_sidecars", () => {
  for (const name of ["assemble.py", "assemble_pdf.py"]) {
    const src = readFileSync(join(VENDOR, "harness", name), "utf8");
    assert.match(src, /^agent_files\.copy_sidecars\(A, O\)/m, name);
    assert.doesNotMatch(src, /copy2\(f, dest/, name);
  }
  for (const name of ["assemble.py", "assemble_pdf.py"]) {
    const src = readFileSync(join(VENDOR, "harness", name), "utf8");
    assert.match(src, /def agent_file\(rel\):\n\s+f = agent_files\.checked\(A, rel\)/, name);
  }
});

/**
 * The TeX route's run rules, checked in safe_exec with hostile sources and settings: stand-in programs record the
 * argv, the whole environment and the limits each TeX program starts with (test/support/tex-run-rules.py).
 */
type Started = { error: string | null; ran: string[] };
type Built = { code: number; error: string | null; programs: string[]; engine?: string | null };
let rules: { status: number | null; stderr: string; stdout: string } | undefined;
const runRules = (): Record<string, any> => {
  rules ??= runPython([join(ROOT, "test/support/tex-run-rules.py"), VENDOR], { timeout: 300_000 });  // once, pass or fail
  assert.equal(rules.status, 0, rules.stderr);
  return JSON.parse(rules.stdout) as Record<string, any>;
};

test("safe_exec starts a TeX program only with the route's argv and an environment of the allowed keys and settings", skip, () => {
  const d = runRules().direct as Record<string, Started>;
  for (const name of ["good", "biber_good", "pandoc_good"]) assert.equal(d[name]!.error, null, name);
  const refused: Record<string, RegExp> = {
    no_env: /explicit env=/, until_no_env: /explicit env=/, openin_any_a: /lacks the TeX route's settings/,
    texformats_dot: /lacks the TeX route's settings/, no_home_tree: /lacks the TeX route's settings/,
    extra_key: /environment keys not allowed: \['TEXINPUTS'\]/,
    no_parse_first_line_missing: /not the argv/, shell_escape_added: /not the argv/, other_format: /not the argv/,
    file_like_flag: /not the argv/, biber_conf: /not the argv/, bibtex_flag: /not the argv/,
    biber_out_elsewhere: /not the argv/, biber_other_stem: /not the argv/, biber_folder: /not the argv/,
    bibtex_folder: /not the argv/,
    ...Object.fromEntries(["tree_tilde", "tree_outside", "home_outside", "no_home", "tree_relative", "tree_dotdot",
      "tree_double_slash", "tree_leading_slashes", "tree_list", "tree_braces", "tree_variable", "tree_bangs", "no_cwd",
      "other_cwd"].map((n) => [n, /must be folders under the working folder's _texmf/])),
    lualatex: /not an allowed tool: 'lualatex'/, latexmk: /not an allowed tool: 'latexmk'/,
    pandoc_no_rts: /\+RTS -M2g -RTS --sandbox/, pandoc_second_rts: /\+RTS -M2g -RTS --sandbox/,
    pandoc_no_sandbox: /\+RTS -M2g -RTS --sandbox/, pandoc_inherits: /explicit env=/, pandoc_data_dir: /explicit env=/,
    ...Object.fromEntries(["pandoc_sandbox_off", "pandoc_sandbox_prefix", "pandoc_dash_rts", "pandoc_defaults", "pandoc_filter",
      "pandoc_option_first", "pandoc_src_rts", "pandoc_dest_option"].map((n) => [n, /\+RTS -M2g -RTS --sandbox <in>/])),
  };
  for (const [name, re] of Object.entries(refused)) {
    assert.match(String(d[name]!.error), re, name);
    assert.deepEqual(d[name]!.ran, [], name);
  }
});

test("a TeX program starts under the file-size and address-space limits, and not at all when one cannot be set", skip, () => {
  const o = runRules();
  // 2 GiB per file and 4 GiB of address space (macOS cannot lower the address space, so there it is left as it was)
  const want = JSON.parse(o.expected_limits) as Record<string, string>;
  assert.equal(want.RLIMIT_FSIZE, String(2 ** 31));
  if (o.platform !== "darwin") assert.equal(want.RLIMIT_AS, String(2 ** 32));
  assert.deepEqual(o.benign.limits.map((l: string) => JSON.parse(l)), [want]);
  assert.match(o.direct.limit_not_set.error, /^SubprocessError/);
  assert.deepEqual(o.direct.limit_not_set.ran, []);
});

test("every TeX program in a build gets only the allowed keys, whatever this process's environment holds", skip, () => {
  const o = runRules();
  assert.equal(o.benign.code, 0, String(o.benign.error));
  assert.deepEqual(o.benign.programs, ["pdflatex", "bibtex", "pdflatex", "pdflatex", "pdfinfo"]);
  // the parent environment held openin_any=a, TEXINPUTS, TEXFORMATS=., TEXMFCNF, LD_PRELOAD, PERL5OPT, HOME and more
  const keys = (o.benign.env_keys as string[]).filter((k) => !(o.platform === "darwin" && k === "__CF_USER_TEXT_ENCODING"));
  assert.deepEqual(keys, [...o.parent_locale_keys, "HOME", "PATH", "TEXFORMATS", "TEXMFCONFIG", "TEXMFHOME", "TEXMFVAR",
    "openin_any", "openout_any", "shell_escape", "shell_escape_commands"].sort());
  assert.deepEqual(o.benign.env_fixed, [{ openin_any: "p", openout_any: "p", shell_escape: "f",
    shell_escape_commands: "", TEXFORMATS: "{!!$TEXMFLOCAL,!!$TEXMFSYSCONFIG,!!$TEXMFSYSVAR,!!$TEXMFDIST}/web2c{/$engine,}" }]);
  assert.equal(o.benign.home_in_build, true);
  assert.equal(o.benign.trees_in_build, true);
});

test("a source or build with a link, a special file or a format file stops the TeX stage before the next program", skip, () => {
  const o = runRules();
  for (const name of ["link_inside", "link_outside", "folder_link", "fifo", "fmt", "pool", "base", "mem", "src_is_link", "raw_is_link"]) {
    const m = o["tree_" + name] as Built;
    assert.equal(m.code, 1, name);
    assert.match(String(m.error), /^TeX not run: raw\/ is not plain files and folders/, name);
    assert.deepEqual(m.programs, [], name);
  }
  for (const name of ["planted_link", "planted_fmt", "planted_log_link"]) {
    const m = o[name] as Built;
    assert.match(String(m.error), /^TeX output not read: build\/ is not plain files and folders/, name);
    assert.deepEqual(m.programs, ["pdflatex"], name);  // the pass that left it, and nothing after
  }
  assert.equal(o.planted_log_link.victim, "victim\n");
  // with the paper folder read-only and an earlier build in build/, as in the extraction jail
  if (o.build_in_place) {
    assert.deepEqual(o.build_in_place, { code: 0, error: null, programs: ["pdflatex", "bibtex", "pdflatex", "pdflatex", "pdfinfo"], stale: [] });
  }  // the pass's log is not written through the link
  // a link the last pass leaves where the PDF was: pdfinfo does not run on it
  assert.match(String(o.planted_pdf_link.error), /^TeX output not read: build\/ is not plain files and folders/);
  assert.deepEqual(o.planted_pdf_link.programs, ["pdflatex", "bibtex", "pdflatex", "pdflatex"]);
  assert.match(String(o.prepare_link), /^prepare_tex: build\/ is not plain files and folders \(it holds 1 symbolic link/);
  assert.equal(o.prepare_link_work, false);
});

test("a TeX pass past its timeout stops with everything it started, and stage 1b stopped mid-pass stops the pass first", skip, () => {
  const o = runRules();
  // the pass starts a child that ignores SIGTERM and holds the pass's output pipes; both go, and the build goes on
  const p = o.pass_timeout;
  assert.deepEqual(p.stopped, { pass: true, child: true });
  assert.equal(p.timeout_logged, true);
  assert.notEqual(p.code, "hung", String(p.error));
  assert.ok(p.seconds < 20, String(p.seconds));
  // build_tex run as cli.py runs a stage, stopped 5 s in during that pass: the pass's group gets SIGKILL at half the
  // stage's grace, before the stage's own SIGKILL reaches build_tex
  const s = o.stage_stopped;
  assert.equal(s.error, "TimeoutExpired");
  assert.deepEqual(s.stopped, { pass: true, child: true });
  assert.ok(s.seconds < 5 + 2 * 5 + 2, String(s.seconds));
});

test("the engine is 00README.json's compiler when it is exactly pdflatex or xelatex, else chosen from the packages", skip, () => {
  const o = runRules();
  const want: Record<string, string> = {
    magic_lualatex: "pdflatex", magic_xelatex: "pdflatex", latexmkrc_arara: "pdflatex", readme_xelatex: "xelatex",
    readme_lualatex: "pdflatex", readme_list: "pdflatex", readme_flags: "pdflatex", readme_case: "pdflatex",
    readme_garbage: "pdflatex", readme_array: "pdflatex", readme_huge: "pdflatex", fontspec: "xelatex",
  };
  for (const [name, engine] of Object.entries(want)) {
    const m = o["engine_" + name] as Built;
    assert.equal(m.code, 0, `${name}: ${m.error}`);
    assert.equal(m.engine, engine, name);
    assert.deepEqual(m.programs, [engine, "bibtex", engine, engine, "pdfinfo"], name);
  }
});

test("after kill_children_on_exit, a TeX program starts with its limits and then the parent-death signal; another tool with the signal alone", skip, () => {
  const o = runRules();
  const a = o.after_kill_children as Record<string, any>;
  const want = JSON.parse(o.expected_limits) as Record<string, string>;
  const linux = o.platform === "linux";
  // the signal exists on Linux only; elsewhere kill_children_on_exit changes nothing and the limits still apply
  assert.equal(a.set, linux);
  const signal = linux ? 9 : null;
  for (const k of ["tex", "tex_until"]) {
    assert.deepEqual(a[k], [{ name: "pdflatex", limits: want, pdeathsig: signal }], k);
  }
  // a tool that is not TeX keeps this process's own limits, with the signal
  assert.deepEqual(a.tool, [{ name: "pdfinfo", limits: a.parent_limits, pdeathsig: signal }]);
  assert.notDeepEqual(a.parent_limits, want);
});

test("TeX finds formats only in the distribution's trees, never one the build holds (where TeX is installed)", skip, (t) => {
  const real = runRules().real as Record<string, any>;
  if (!real.fmt_path_pdflatex) return t.skip("no kpsewhich on this machine");
  for (const prog of ["pdflatex", "xelatex"]) {
    const f = real[`fmt_path_${prog}`];
    assert.ok(f.entries > 0, prog);
    assert.deepEqual(f.dot_or_relative, [], prog);
    assert.deepEqual(f.in_build, [], prog);
    assert.equal(f.found_outside_build, true, prog);
  }
  if (real.planted_format) {
    // a pdflatex.fmt in the folder and a first line naming evil.fmt (both junk): the engine loads its own and compiles
    assert.deepEqual(real.planted_format, { code: 0, pdf: true, format_error: false });
  }
});

test("a biber.conf or .biber.conf in the source cannot send biber's output out of the build (where biber is installed)", skip, (t) => {
  const real = runRules().real as Record<string, any>;
  if (!real.biber_conf) return t.skip("no pdflatex, biber or biblatex on this machine");
  assert.deepEqual(real.biber_conf, { code: 0, bibliography: "biber", stdout: [], bbl_in_build: true, away_files: [] });
});

test("only build_tex (its page count) and prepare_tex (label pages) read the PDF the TeX route compiles", () => {
  // the build folder is what the paper's TeX wrote; of what is in it, only these two stages read anything
  const harness = join(VENDOR, "harness");
  const BUILD_RE = /\bBUILD\b|["'/]build["'/]|\bbuild\//;
  const lines = (f: string) => readFileSync(join(harness, f), "utf8").split("\n").map((l) => l.trim());
  const others = readdirSync(harness).filter((f) => f.endsWith(".py") && f !== "build_tex.py" && f !== "prepare_tex.py");
  assert.ok(others.includes("cli.py") && others.includes("assemble.py") && others.length > 20, others.join(" "));
  const elsewhere = others.flatMap((f) => lines(f).filter((l) => BUILD_RE.test(l)).map((l) => `${f}: ${l}`));
  // cli.py empties the folder (one of OUTPUTS) and does nothing else with it: no run keeps anything of the TeX build.
  // Every line of cli.py that names the folder is listed, so a new one is read before it lands.
  assert.deepEqual(elsewhere.map((l) => l.split(":")[0]).filter((f, i, a) => a.indexOf(f) === i).sort(), ["cli.py"]);
  assert.deepEqual(elsewhere.filter((l) => l.startsWith("cli.py: ")), ['cli.py: OUTPUTS = ("out", "work", "build")']);
  assert.deepEqual(elsewhere.filter((l) => !l.startsWith("cli.py: ") && /\.pdf\b|pymupdf|pdfinfo|pdftoppm|open\(|read_|glob|iterdir|walk|copy|move/.test(l)), []);
  // in build_tex and prepare_tex, the only PDF read from the build is {stem}.pdf: by pdfinfo for its page count, and by
  // pymupdf for the pages of named destinations. Nothing lists the folder except to empty it and for .bbl files, and
  // the contents lists read only .toc, .lof and .lot.
  const inStages = ["build_tex.py", "prepare_tex.py"].flatMap((f) => lines(f).filter((l) => BUILD_RE.test(l)).map((l) => `${f}: ${l}`));
  // the folder named in text (docstrings, messages, the BUILD = ... line) opens nothing; the code goes through BUILD
  assert.deepEqual(inStages.filter((l) => !/\bBUILD\b/.test(l) && /open\(|read_|glob|iterdir|walk|copy|pymupdf|pdfinfo/.test(l)), []);
  assert.deepEqual(inStages.filter((l) => /\bBUILD\b/.test(l) && /pdf/i.test(l)), [
    'build_tex.py: pdf = BUILD / f"{stem}.pdf"',
    'prepare_tex.py: _dests = pymupdf.open(BUILD / f"{stem}.pdf").resolve_names()',
  ]);
  // build_tex lists the folder twice: to empty it before copying the source in (the jail lets it write only inside
  // build/), and for the .bbl files
  assert.deepEqual(inStages.filter((l) => /glob|iterdir|walk|listdir|scandir/.test(l)), [
    "build_tex.py: for entry in list(BUILD.iterdir()):",
    'build_tex.py: shipped = sorted(BUILD.glob("*.bbl"), key=lambda f: -_bbl_entries(f))',
  ]);
  const pt = lines("prepare_tex.py");
  assert.deepEqual(pt.filter((l) => /\{stem\}\.\{/.test(l)), ['f = BUILD / f"{stem}.{ext}"']);
  assert.deepEqual(pt.flatMap((l) => [...l.matchAll(/contents_list\("(\w+)"/g)].map((m) => m[1])), ["toc", "lof", "lot"]);
  assert.ok(pt.includes("def contents_list(ext, title):"));
  // of the PDF's named destinations, only the page number is used
  assert.deepEqual(pt.filter((l) => /_dests/.test(l)), [
    '_dests = pymupdf.open(BUILD / f"{stem}.pdf").resolve_names()', "_dests = {}", "if m.group(2) in _dests:",
    'lab["page"] = str(_dests[m.group(2)]["page"] + 1)',
  ]);
  // build_tex only checks that the built PDF exists and counts its pages
  const bt = lines("build_tex.py");
  assert.deepEqual(bt.filter((l) => /(?<![.\w])pdf\b/.test(l)), [
    'pdf = BUILD / f"{stem}.pdf"', "if not pdf.exists():", 'ours, theirs = pages(pdf), pages(P / "raw/paper.pdf")',
  ]);
});
