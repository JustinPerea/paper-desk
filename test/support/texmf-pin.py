"""build_tex._tex_env points the per-user TeX trees at empty folders under build/_texmf, whatever the environment
says (test/build-tex.test.ts). Where kpsewhich is installed, it also asks kpathsea for a package that exists only in a
fake TEXMFHOME and in a fake ~/texmf: found with those settings, not found with _tex_env's. Prints one JSON object.
"""
import json
import os
import pathlib
import shutil
import subprocess
import sys
import tempfile

sys.path.insert(0, os.path.join(sys.argv[1], "harness"))
import build_tex  # noqa: E402

TMP = pathlib.Path(tempfile.mkdtemp(prefix="texmf-pin-"))
fake_tree = TMP / "fake-texmf"
(fake_tree / "tex/latex/zzfake").mkdir(parents=True)
(fake_tree / "tex/latex/zzfake/zzfakehome.sty").write_text("\\ProvidesPackage{zzfakehome}\n")
fake_home = TMP / "home"
fake_home.mkdir()

os.environ.update(HOME=str(fake_home), TEXMFHOME=str(fake_tree), TEXMFVAR=str(fake_tree), TEXMFCONFIG=str(fake_tree),
                  TEXMFCACHE=str(fake_tree), TEXMFCNF=str(fake_tree), TEXINPUTS=str(fake_tree) + "//:")
out = {}
for name, shipped in (("plain", None), ("shipped_folder", "dir"), ("shipped_link", "link")):
    build = TMP / name / "build"
    build.mkdir(parents=True)
    if shipped == "dir":
        (build / "_texmf/home/tex/latex").mkdir(parents=True)
        (build / "_texmf/home/tex/latex/planted.sty").write_text("x")
    elif shipped == "link":
        (build / "_texmf").symlink_to(fake_tree)
    env = build_tex._tex_env(build)
    root = build / "_texmf"
    out[name] = {
        "trees": {k: str(pathlib.Path(env[k]).relative_to(root)) if pathlib.Path(env[k]).is_relative_to(root) else env[k]
                  for k in ("TEXMFHOME", "TEXMFCONFIG", "TEXMFVAR") if k in env},
        "empty": all(not any(pathlib.Path(env[k]).iterdir()) for k in ("TEXMFHOME", "TEXMFCONFIG", "TEXMFVAR")),
        "link_gone": not (build / "_texmf").is_symlink(),
        "fake_tree_intact": (fake_tree / "tex/latex/zzfake/zzfakehome.sty").exists(),
        "passed_through": sorted(k for k in ("TEXMFCACHE", "TEXMFCNF", "TEXINPUTS") if k in env),
    }

kpse = shutil.which("kpsewhich")
if kpse:
    build = TMP / "plain/build"
    def found(name, env):
        r = subprocess.run([kpse, name], capture_output=True, text=True, env=env, cwd=build, timeout=60)
        return bool(r.stdout.strip())
    base = {"PATH": os.environ["PATH"], "HOME": str(fake_home)}
    # the distribution's own default per-user tree under this HOME (~/texmf, or ~/Library/texmf in MacTeX)
    default_home = pathlib.Path(subprocess.run([kpse, "-var-value", "TEXMFHOME"], capture_output=True, text=True,
                                               env=base, timeout=60).stdout.strip())
    if default_home.is_relative_to(fake_home):
        (default_home / "tex/latex/zzfake").mkdir(parents=True)
        (default_home / "tex/latex/zzfake/zzfaketilde.sty").write_text("\\ProvidesPackage{zzfaketilde}\n")
    out["kpsewhich"] = {
        "home_with_setting": found("zzfakehome.sty", {**base, "TEXMFHOME": str(fake_tree)}),
        "tilde_with_default": found("zzfaketilde.sty", base),
        "home_pinned": found("zzfakehome.sty", build_tex._tex_env(build)),
        "tilde_pinned": found("zzfaketilde.sty", build_tex._tex_env(build)),
        "article_pinned": found("article.cls", build_tex._tex_env(build)),
    }
shutil.rmtree(TMP, ignore_errors=True)
print(json.dumps(out))
