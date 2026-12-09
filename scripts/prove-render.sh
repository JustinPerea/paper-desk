#!/usr/bin/env bash
# Proves the night video's runtime path: night session -> renderer subagent -> its own Vercel Sandbox (no network)
# -> MP4 read back on the server -> video.mp4 committed in the night PR. Each stage is one command, run by hand, in
# order. Nothing here runs in CI.
#
#   scripts/prove-render.sh build     eve build: runs the renderer's prepare in a real Vercel Sandbox and captures its
#                                     snapshot (Chrome, ffmpeg, Kokoro, plus a one-line narration smoke test). About
#                                     a minute of 4 vCPU, a few cents of the Vercel plan's credit. No model call.
#   scripts/prove-render.sh night     eve dev plus the dev route that fires the night schedule once: a REAL night on
#                                     the model key (up to the $8 cap, usually a few dollars) that opens an issue and a
#                                     night PR on the repo, renders the video in the render sandbox and, when every
#                                     check passes, publishes the night as the nightly run does. Needs --yes.
#   scripts/prove-render.sh check <date>   Read-only: the night PR for <date> (or main once merged) has video.mp4,
#                                     an MP4 whose marker names that night and its script.json's SHA-256.
#   scripts/prove-render.sh cleanup   Lists the project's sandboxes and snapshots so leftovers can be deleted.
#
# Before the first run: Node 24 or later, `npx vercel link` to the paper-desk project and `npx vercel env pull
# .env.local` (eve dev reads the model key, the Vercel OIDC token and the GitHub App connection from it). `night`
# needs the key of the provider agent/lib/models.ts selects: OPENROUTER_API_KEY by default, ANTHROPIC_API_KEY for
# "anthropic". Either have it set in the environment of the run (for example `with-key <name> -- scripts/prove-render.sh
# night --yes`; eve dev lets the process environment win over .env.local) or add it to the project's Development
# environment before the pull.
# What `night` doesn't show: the server runs on this machine, not in a Vercel Function, so the function and step
# time limits are only exercised by a deployed night.
set -euo pipefail
cd "$(dirname "$0")/.."
REPO=JustinPerea/paper-desk
# shellcheck source=scripts/sandbox-template.sh
. scripts/sandbox-template.sh
stage=${1:-}

need_node24() {
  local major
  major=$(node -p 'process.versions.node.split(".")[0]')
  if [ "$major" -lt 24 ]; then echo "eve needs Node 24 or later (this is $(node --version))" >&2; exit 1; fi
}

case $stage in
  build)
    need_node24
    [ -f .env.local ] || { echo "run npx vercel link and npx vercel env pull .env.local first" >&2; exit 1; }
    mkdir -p .eve
    npx eve build 2>&1 | tee .eve/prove-build.log
    # eve logs the template line only when it builds one; a reused template is silent, so also ask Vercel.
    renderer_template_present .eve/prove-build.log || exit 1
    echo "Built. The renderer snapshot is listed below; delete it with: npx vercel sandbox snapshots delete <id>"
    npx vercel sandbox snapshots list
    ;;
  night)
    need_node24
    [ "${2:-}" = "--yes" ] || { echo "night runs a real night on the model key and writes to $REPO; rerun with: $0 night --yes" >&2; exit 1; }
    [ -f .env.local ] || { echo "run npx vercel link and npx vercel env pull .env.local first" >&2; exit 1; }
    provider=$(sed -n 's/^export const PROVIDER: .* = "\(.*\)";$/\1/p' agent/lib/models.ts)
    keyname=$([ "$provider" = anthropic ] && echo ANTHROPIC_API_KEY || echo OPENROUTER_API_KEY)
    # The key may come from the environment (injected by a wrapper) or from .env.local. eve dev lets a variable that is
    # already in the process environment win over .env.local, even an empty one, so an empty value is removed here.
    if [ -z "${!keyname:-}" ]; then
      unset "$keyname"
      grep -q "^$keyname=." .env.local || { echo "$keyname is neither set in the environment nor in .env.local; export it (for example with-key <name> -- $0 night --yes) or add it to the Development environment and pull again" >&2; exit 1; }
    fi
    date=$(TZ=America/New_York date +%F)
    mkdir -p .eve
    log=.eve/prove-dev.log
    # Nightly runs are off in code (agent/lib/nightly.ts); this variable lets the hand-fired night run outside production.
    PAPER_DESK_MANUAL_NIGHT=1 npx eve dev >"$log" 2>&1 &
    dev=$!
    trap 'kill $dev 2>/dev/null || true' EXIT
    for _ in $(seq 1 60); do curl -fsS -o /dev/null http://localhost:2000/eve/v1/info 2>/dev/null && break; sleep 2; done
    curl -fsS -X POST http://localhost:2000/eve/v1/dev/schedules/night
    echo
    echo "Night $date started; waiting for its PR to carry video.mp4 (up to 45 minutes). Server log: $log"
    for _ in $(seq 1 90); do
      sleep 30
      pr=$(gh api "repos/$REPO/pulls?state=all&head=JustinPerea:night/$date" --jq '.[0].number // empty' 2>/dev/null || true)
      [ -n "$pr" ] || continue
      if gh api "repos/$REPO/pulls/$pr/files" --jq '.[].filename' | grep -qx "nights/$date/video.mp4"; then
        echo "PR #$pr has nights/$date/video.mp4"
        exec "$0" check "$date"
      fi
    done
    echo "no video.mp4 after 45 minutes; read $log and the night's issue" >&2
    exit 1
    ;;
  check)
    date=${2:?usage: $0 check <YYYY-MM-DD>}
    ref=$(gh api "repos/$REPO/pulls?state=open&head=JustinPerea:night/$date" --jq '.[0].head.sha // empty')
    ref=${ref:-main}
    out=$(mktemp -d)
    gh api -H "Accept: application/vnd.github.raw" "repos/$REPO/contents/nights/$date/script.json?ref=$ref" >"$out/script.json"
    gh api -H "Accept: application/vnd.github.raw" "repos/$REPO/contents/nights/$date/video.mp4?ref=$ref" >"$out/video.mp4"
    want="paper-desk night $date script-sha256 $(shasum -a 256 "$out/script.json" | cut -d' ' -f1)"
    got=$(ffprobe -v error -show_entries format_tags=comment -of default=nw=1:nk=1 "$out/video.mp4")
    ffprobe -v error -show_entries stream=codec_name,width,height:format=duration -of compact "$out/video.mp4"
    [ "$got" = "$want" ] || { echo "marker mismatch: got '$got', want '$want'" >&2; exit 1; }
    echo "OK: video.mp4 at $ref is bound to its script.json. Copy: $out/video.mp4"
    ;;
  cleanup)
    npx vercel sandbox list --all
    npx vercel sandbox snapshots list
    echo "Delete leftovers with: npx vercel sandbox rm <name>  and  npx vercel sandbox snapshots delete <id>"
    ;;
  *)
    sed -n '2,24p' "$0"
    exit 2
    ;;
esac
