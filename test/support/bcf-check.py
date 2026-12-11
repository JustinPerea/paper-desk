"""build_tex.bcf_problem on benign and hostile .bcf files, and what main() does with a refused one (test/build-tex.test.ts).

Each case writes a build folder with a .bcf shaped like the one biblatex writes (its BIBER OPTIONS block and one
bibdata section), changes one thing, and records bcf_problem's answer. main() runs with LaTeX and biber replaced by
stand-ins that record their argv, so no TeX installation is needed. Prints one JSON object.
"""
import contextlib
import io
import json
import os
import pathlib
import shutil
import sys
import tempfile

sys.path.insert(0, os.path.join(sys.argv[1], "harness"))
import build_tex  # noqa: E402

OPTIONS = "".join(
    f'<bcf:option type="singlevalued"><bcf:key>{k}</bcf:key><bcf:value>{v}</bcf:value></bcf:option>\n'
    for k, v in (("output_encoding", "utf8"), ("input_encoding", "utf8"), ("debug", "0"), ("mincrossrefs", "2"),
                 ("minxrefs", "2"), ("sortcase", "1"), ("sortupper", "1")))


def bcf(datasources, extra_options="", prolog=""):
    ds = "".join(f'<bcf:datasource type="{t}" datatype="{d}" glob="{g}">{n}</bcf:datasource>\n'
                 for n, t, d, g in datasources)
    return (f'<?xml version="1.0" encoding="UTF-8"?>\n{prolog}'
            '<bcf:controlfile version="3.10" bltxversion="3.19" xmlns:bcf="https://sourceforge.net/projects/biblatex">\n'
            f'<bcf:options component="biber" type="global">\n{OPTIONS}{extra_options}</bcf:options>\n'
            '<bcf:options component="biblatex" type="global"><bcf:option type="singlevalued"><bcf:key>alphaothers'
            '</bcf:key><bcf:value>+</bcf:value></bcf:option></bcf:options>\n'
            f'<bcf:bibdata section="0">\n{ds}</bcf:bibdata>\n<bcf:section number="0"><bcf:citekey order="1">a'
            '</bcf:citekey></bcf:section>\n</bcf:controlfile>\n')


TMP = pathlib.Path(tempfile.mkdtemp(prefix="bcf-check-"))
OUTSIDE = TMP / "outside"
OUTSIDE.mkdir()
(OUTSIDE / "secret.bib").write_text("@misc{a, note={outside the build}}\n")
plain = lambda name: [(name, "file", "bibtex", "false")]
biber_option = lambda key, value: (f'<bcf:option type="singlevalued"><bcf:key>{key}</bcf:key>'
                                   f'<bcf:value>{value}</bcf:value></bcf:option>\n')

CASES = {
    "benign": dict(text=bcf(plain("refs.bib"))),
    "benign_subfolder": dict(text=bcf(plain("bib/refs.bib"))),
    "benign_link_inside": dict(text=bcf(plain("link.bib")), link=("link.bib", "refs.bib")),
    "absolute": dict(text=bcf(plain(str(OUTSIDE / "secret.bib")))),
    "parent": dict(text=bcf(plain("../outside/secret.bib"))),
    "parent_inside": dict(text=bcf(plain("bib/../refs.bib"))),
    "link_out": dict(text=bcf(plain("evil.bib")), link=("evil.bib", str(OUTSIDE / "secret.bib"))),
    "folder_link_out": dict(text=bcf(plain("lnk/secret.bib")), link=("lnk", str(OUTSIDE))),
    "home": dict(text=bcf(plain("~/refs.bib"))),
    "remote": dict(text=bcf(plain("https://example.invalid/refs.bib"))),
    "missing": dict(text=bcf(plain("nothere.bib"))),
    "glob": dict(text=bcf([("*.bib", "file", "bibtex", "true")])),
    "biblatexml": dict(text=bcf([("refs.bib", "file", "biblatexml", "false")])),
    "not_file_type": dict(text=bcf([("refs.bib", "remote", "bibtex", "false")])),
    "input_directory": dict(text=bcf(plain("refs.bib"), biber_option("input_directory", str(OUTSIDE)))),
    "glob_option": dict(text=bcf(plain("refs.bib"), biber_option("glob_datasources", "1"))),
    "doctype": dict(text=bcf(plain("refs.bib"), prolog='<!DOCTYPE x [<!ENTITY e SYSTEM "file:///etc/passwd">]>\n')),
    "malformed": dict(text=bcf(plain("refs.bib"))[:-40]),
    "latin1": dict(raw=bcf(plain("caf\u00e9.bib")).encode("latin-1")),
    "no_datasource": dict(text=bcf([])),
    # shapes biblatex never writes
    "comment_in_name": dict(text=bcf(plain("refs.bib")).replace(">refs.bib<", ">refs<!-- x -->.bib<")),
    "pi_in_name": dict(text=bcf(plain("refs.bib")).replace(">refs.bib<", ">refs<?x y?>.bib<")),
    "child_in_name": dict(text=bcf(plain("refs.bib")).replace(">refs.bib<", "><bcf:x>refs.bib</bcf:x><")),
    "foreign_ns_datasource": dict(text=bcf(plain("refs.bib")).replace(
        "<bcf:bibdata section=\"0\">\n", '<bcf:bibdata section="0">\n<o:datasource xmlns:o="urn:other" type="file" '
        'datatype="bibtex" glob="false">../outside/secret.bib</o:datasource>\n')),
    "prefixed_attribute": dict(text=bcf(plain("refs.bib")).replace(
        '<bcf:datasource type="file"', '<bcf:datasource xmlns:o="urn:other" o:glob="true" type="file"')),
    "extra_attribute": dict(text=bcf(plain("refs.bib")).replace('<bcf:datasource type="file"',
                                                                '<bcf:datasource where="../outside" type="file"')),
    "key_with_child": dict(text=bcf(plain("refs.bib"), '<bcf:option type="singlevalued"><bcf:key>debug<bcf:x>'
                                    'input_directory</bcf:x></bcf:key><bcf:value>1</bcf:value></bcf:option>\n')),
    "declared_latin1": dict(text=bcf(plain("refs.bib")).replace('encoding="UTF-8"', 'encoding="ISO-8859-1"')),
    "bom": dict(raw=b"\xef\xbb\xbf" + bcf(plain("refs.bib")).encode()),
    "non_ascii_name": dict(text=bcf(plain("r\u0435fs.bib"))),
    "upper_component": dict(text=bcf(plain("refs.bib")).replace(
        '<bcf:options component="biblatex"', '<bcf:options component="BIBER" type="global">'
        + biber_option("input_directory", "/") + '</bcf:options>\n<bcf:options component="biblatex"')),
    "comment_outside_name": dict(text=bcf(plain("refs.bib")).replace("<bcf:bibdata", "<!-- BIBDATA -->\n<bcf:bibdata")),
}

out = {}
for name, case in CASES.items():
    b = TMP / name / "build"
    (b / "bib").mkdir(parents=True)
    (b / "refs.bib").write_text("@misc{a, note={inside}}\n")
    (b / "bib/refs.bib").write_text("@misc{a, note={inside}}\n")
    if "link" in case:
        (b / case["link"][0]).symlink_to(case["link"][1])
    f = b / "main.bcf"
    if "raw" in case:
        f.write_bytes(case["raw"])
    else:
        f.write_text(case["text"])
    out[name] = build_tex.bcf_problem(f, b.resolve())

# a linked .bcf, and one over the size cap
b = TMP / "linked_bcf/build"
b.mkdir(parents=True)
(b / "refs.bib").write_text("@misc{a}\n")
(OUTSIDE / "main.bcf").write_text(bcf(plain("refs.bib")))
(b / "main.bcf").symlink_to(OUTSIDE / "main.bcf")
out["linked_bcf"] = build_tex.bcf_problem(b / "main.bcf", b.resolve())
b = TMP / "huge/build"
b.mkdir(parents=True)
(b / "refs.bib").write_text("@misc{a}\n")
(b / "main.bcf").write_text(bcf(plain("refs.bib")) + "<!-- " + "x" * build_tex.BCF_MAX_BYTES + " -->\n")
out["huge"] = build_tex.bcf_problem(b / "main.bcf", b.resolve())


def run_main(name, bcf_text, package="biblatex", log1=""):
    """main() with LaTeX and biber replaced: the first compile writes the .bcf a paper's TeX could write."""
    P = TMP / ("main_" + name)
    (P / "raw/src").mkdir(parents=True)
    (P / "raw/src/main.tex").write_text("\\documentclass{article}\n\\usepackage{" + package + "}\n\\addbibresource{refs.bib}\n"
                                        "\\begin{document}\n\\printbibliography\n\\end{document}\n")
    (P / "raw/src/refs.bib").write_text("@misc{a}\n")
    calls = []

    class Done:
        returncode, stdout, stderr = 0, "", ""

    def fake_run(cmd, cwd=None, **kw):
        calls.append(list(cmd))
        if cmd[0] == "pdflatex" and log1:  # the first compile fails, saying which engine the paper needs
            (pathlib.Path(cwd) / "l1.log").write_text(log1)
            r = Done()
            r.returncode, r.stdout = 1, log1
            return r
        if cmd[0] == "pdflatex":
            (pathlib.Path(cwd) / "main.bcf").write_text(bcf_text)
            (pathlib.Path(cwd) / "main.pdf").write_bytes(b"%PDF-1.7\n")
            (pathlib.Path(cwd) / "main.log").write_text("")
        return Done()

    build_tex.safe_exec.run = fake_run
    # an engine pass and biber run with a deadline, through run_until
    build_tex.safe_exec.run_until = lambda cmd, deadline, grace=None, **kw: fake_run(cmd, **kw)
    build_tex.safe_exec.which = lambda name: True
    try:
        with contextlib.redirect_stdout(io.StringIO()):  # main() prints its build summary
            code, error = build_tex.main(str(P)), None
    except SystemExit as e:
        code, error = 1, str(e)
    return {"code": code, "error": error, "programs": [c[0] for c in calls],
            "biber": next((c for c in calls if c[0] == "biber"), None),
            "engines": [c for c in calls if c[0] in ("pdflatex", "xelatex", "lualatex")]}


out["main_benign"] = run_main("benign", bcf(plain("refs.bib")))
out["main_parent"] = run_main("parent", bcf(plain("../../outside/secret.bib")))
out["main_option"] = run_main("option", bcf(plain("refs.bib"), biber_option("input_directory", "/")))
out["main_lualatex"] = run_main("lualatex", bcf(plain("refs.bib")), package="luacode")
out["main_lualatex_retry"] = run_main("lualatex_retry", bcf(plain("refs.bib")), package="mypkg",
                                      log1="! Package mypkg Error: LuaTeX is required to compile this document.")
shutil.rmtree(TMP, ignore_errors=True)
print(json.dumps(out))
