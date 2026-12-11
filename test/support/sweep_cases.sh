#!/bin/bash
# usage, as root: sweep_cases.sh <file holding a sweep's text, with @INBOX@ for the inbox path> <scratch folder> [case...]
#
# Runs a sweep (extract-core.ts SWEEP_COMMAND) against real processes in PID namespaces of their own, for
# test/sweep.test.ts. Each case runs in PID, mount and network namespaces of its own with its own /proc, so the sweep
# sees only that case's processes, never the machine's, and everything a case starts ends with it. Prints one line
# per case: <case> key=value ...
set -u
CASES="running stopped threads zombie respawn unreadable"
if [ "${1:-}" != --case ]; then
  [ "$(id -u)" = 0 ] || { echo "sweep_cases.sh: run as root" >&2; exit 2; }
  [ $# -ge 2 ] && [ -f "$1" ] && [ -d "$2" ] || { echo "usage: sweep_cases.sh <sweep text> <scratch folder> [case...]" >&2; exit 2; }
  t=$1 w=$2; shift 2
  [ $# -gt 0 ] || set -- $CASES
  for c in "$@"; do
    case " $CASES " in *" $c "*) ;; *) echo "sweep_cases.sh: no case $c" >&2; exit 2 ;; esac
  done
  for c in "$@"; do
    /usr/bin/unshare --pid --fork --mount-proc --net /bin/bash "$0" --case "$c" "$t" "$w" || echo "$c harness-exit=$?"
  done
  exit 0
fi
name=$2 T=$3 W=$4
# the running case's inbox is in the scratch folder; the others name one in a folder that doesn't exist, which rm -f
# passes over whoever runs it
inbox=/nonexistent/paper.pdf; [ "$name" = running ] && inbox=$W/paper.pdf
me=$(/usr/bin/readlink /proc/$$/ns/pid)

# the sweep's text with this case's inbox path
sweep() { /usr/bin/sed "s|@INBOX@|$inbox|" "$T"; }
# for each task of a process outside this case's PID namespace, its process's id and the task's state letter
tasks() {
  local p q n s
  for p in /proc/[0-9]*; do
    n=$(/usr/bin/readlink "$p/ns/pid" 2>/dev/null) || continue
    [ "$n" = "$me" ] && continue
    for q in "$p"/task/[0-9]*; do
      s=; read -r s 2>/dev/null < "$q/stat" || continue
      s=${s##*) }
      echo "${p#/proc/} ${s%% *}"
    done
  done
}
# how many tasks outside this case's namespace are in a state other than Z (live), in Z, or stopped (T)
live() { tasks | /usr/bin/grep -c -v ' Z$'; }
zombies() { tasks | /usr/bin/grep -c ' Z$'; }
stopped() { tasks | /usr/bin/grep -c ' T$'; }
# waits up to 5 s for a condition
until_() { local i; for i in $(/usr/bin/seq 100); do eval "$1" && return 0; /usr/bin/sleep 0.05; done; echo "$name setup=failed"; exit 1; }
now() { /usr/bin/date +%s%N; }
says() { case "$1" in *"$2"*) echo yes ;; *) echo no ;; esac; }
run() { rc=0; out=$(/bin/bash -c "$(sweep)" 2>&1) || rc=$?; }

case "$name" in
  running)
    # a process in a PID namespace of its own, one in this case's own, and the inbox's PDF
    : > "$inbox"
    /usr/bin/unshare --pid --fork /usr/bin/sleep 600 &
    /usr/bin/sleep 600 & mine=$!
    until_ '[ "$(live)" -ge 1 ]'
    run
    echo "running exit=$rc inbox=$([ -e "$inbox" ] && echo present || echo gone) own=$(kill -0 "$mine" 2>/dev/null && echo alive || echo gone) left=$(live)"
    ;;
  stopped)
    # every process of another namespace stopped before the sweep
    /usr/bin/unshare --pid --fork /bin/sh -c '/usr/bin/sleep 600 & wait' &
    until_ '[ "$(live)" -ge 2 ]'
    for p in $(tasks | /usr/bin/cut -d' ' -f1 | /usr/bin/sort -u); do kill -STOP "$p"; done
    until_ '[ "$(stopped)" -ge 2 ]'
    n=$(stopped)
    run
    echo "stopped exit=$rc stopped=$n left=$(live)"
    ;;
  threads)
    # a thread group of another namespace whose first thread has exited while another runs: the process shows Z
    a=$(/usr/bin/uname -m); case "$a" in x86_64) nr=60 ;; aarch64) nr=93 ;; *) echo "threads setup=no-exit-number-for-$a"; exit 1 ;; esac
    /usr/bin/unshare --pid --fork /usr/bin/perl -Mthreads -e "threads->create(sub { sleep 600 }); sleep 1; syscall($nr, 0)" &
    until_ '[ "$(zombies)" -ge 1 ] && [ "$(live)" -ge 1 ]'
    n=$(live)
    run
    echo "threads exit=$rc live=$n left=$(live)"
    ;;
  zombie)
    # a process of another namespace that has exited and that its parent, stopped, can't reap
    /usr/bin/unshare --pid --fork /usr/bin/sleep 0.5 & parent=$!
    /usr/bin/sleep 0.1; kill -STOP "$parent"
    until_ '[ "$(zombies)" -ge 1 ]'
    t=$(now)
    run
    echo "zombie exit=$rc ms=$(( ($(now) - t) / 1000000 )) zombies=$(zombies)"
    kill -CONT "$parent"
    ;;
  respawn)
    # a process of this namespace that keeps starting processes in namespaces of their own
    ( while :; do /usr/bin/unshare --pid --fork /usr/bin/sleep 600 & /usr/bin/sleep 0.02; done ) &
    until_ '[ "$(live)" -ge 1 ]'
    run
    echo "respawn exit=$rc remain=$(says "$out" "processes outside the sandbox's PID namespace remain:")"
    ;;
  unreadable)
    # the sweep run as a user who can read no namespace link of root's, with a process of another namespace there
    /usr/bin/unshare --pid --fork /usr/bin/sleep 600 &
    until_ '[ "$(live)" -ge 1 ]'
    rc=0; out=$(/usr/bin/setpriv --reuid=65534 --regid=65534 --clear-groups -- /bin/bash -c "$(sweep)" 2>&1) || rc=$?
    echo "unreadable exit=$rc marked=$(says "$out" "?") left=$(live)"
    ;;
esac
