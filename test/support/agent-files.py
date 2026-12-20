"""agent_files.checked and agent_files.copy_sidecars on agent/ folders holding links and other non-files, and
assemble.py stopping on one (test/build-tex.test.ts). Prints one JSON object."""
import json
import os
import pathlib
import shutil
import subprocess
import sys
import tempfile

HARNESS = pathlib.Path(sys.argv[1]) / "harness"
sys.path.insert(0, str(HARNESS))
import agent_files  # noqa: E402

TMP = pathlib.Path(tempfile.mkdtemp(prefix="agent-files-"))
OUTSIDE = TMP / "outside"
(OUTSIDE / "dir").mkdir(parents=True)
(OUTSIDE / "secret.json").write_text('{"outside": true}')
(OUTSIDE / "dir/secret.json").write_text('{"outside": true}')


def paper(name, setup):
    P = TMP / name
    for d in ("agent/data", "agent/code", "agent/figures", "out"):
        (P / d).mkdir(parents=True)
    (P / "agent/data/fig1.json").write_text('{"ok": true}')
    (P / "agent/code/run.py").write_text("print(1)\n")
    (P / "agent/figures/fig1.md").write_text("A figure.\n")
    setup(P)
    return P


def attempt(fn):
    try:
        return {"result": fn(), "stopped": None}
    except SystemExit as e:
        return {"result": None, "stopped": str(e)}


def outside_copied(P):
    return any('"outside"' in f.read_text() for f in (P / "out").rglob("*.json") if f.is_file())


SETUPS = {
    "regular": lambda P: None,
    "file_link": lambda P: (P / "agent/data/zz_evil.json").symlink_to(OUTSIDE / "secret.json"),
    "dangling_link": lambda P: (P / "agent/data/gone.json").symlink_to(OUTSIDE / "nothing.json"),
    "folder_in_data": lambda P: (P / "agent/data/sub").mkdir(),
    "data_link": lambda P: (shutil.rmtree(P / "agent/data"), (P / "agent/data").symlink_to(OUTSIDE / "dir")),
}
out = {}
for name, setup in SETUPS.items():
    P = paper("copy_" + name, setup)
    r = attempt(lambda: agent_files.copy_sidecars(P / "agent", P / "out") or sorted(
        f.relative_to(P / "out").as_posix() for f in (P / "out").rglob("*") if f.is_file()))
    out["copy_" + name] = {**r, "outside_copied": outside_copied(P),
                           "copied_anything": any(f.is_file() for f in (P / "out").rglob("*"))}

P = paper("agent_link", lambda P: None)
shutil.move(str(P / "agent"), str(OUTSIDE / "agent"))
(P / "agent").symlink_to(OUTSIDE / "agent")
out["copy_agent_link"] = attempt(lambda: agent_files.copy_sidecars(P / "agent", P / "out"))

READS = {
    "regular": lambda P: None,
    "missing": lambda P: (P / "agent/figures/fig1.md").unlink(),
    "file_link": lambda P: ((P / "agent/figures/fig1.md").unlink(),
                            (P / "agent/figures/fig1.md").symlink_to(OUTSIDE / "secret.json")),
    "folder_link": lambda P: (shutil.rmtree(P / "agent/figures"), (P / "agent/figures").symlink_to(OUTSIDE / "dir")),
    "a_folder": lambda P: ((P / "agent/figures/fig1.md").unlink(), (P / "agent/figures/fig1.md").mkdir()),
}
for name, setup in READS.items():
    P = paper("read_" + name, setup)
    r = attempt(lambda: agent_files.checked(P / "agent", "figures/fig1.md"))
    out["read_" + name] = {"found": r["result"] is not None, "stopped": r["stopped"]}

# assemble.py itself, on a paper whose agent/data holds a link to a file outside
P = paper("assemble", SETUPS["file_link"])
r = subprocess.run([sys.executable, "-B", str(HARNESS / "assemble.py"), str(P)], capture_output=True, text=True, timeout=120,
                   env={k: v for k, v in os.environ.items() if k in ("PATH", "HOME", "TMPDIR", "LANG", "PYTHONPATH", "PYTHONDONTWRITEBYTECODE",
                                                                         "TIKTOKEN_CACHE_DIR")})
out["assemble"] = {"rc": r.returncode, "err": r.stderr.strip().splitlines()[-1:], "outside_copied": outside_copied(P)}
shutil.rmtree(TMP, ignore_errors=True)
print(json.dumps(out))
