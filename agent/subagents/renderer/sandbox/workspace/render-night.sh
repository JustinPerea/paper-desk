#!/usr/bin/env bash
# One night's render inside the render sandbox (no network). render_video runs each stage as its own workflow step.
#
#   bash render-night.sh narrate <night dir>                       -> narration.wav, timings.json
#   bash render-night.sh video <night dir> <format> <comment> <0|1> -> video.mp4 (1: with the narration track)
#
# The paths default to what the sandbox's prepare installed; a local run overrides them with RENDER_CHROME,
# RENDER_FONTS, TTS_PYTHON and TTS_HOME.
set -euo pipefail
stage=$1
dir=$2
here=$(cd "$(dirname "$0")" && pwd)
CHROME=${RENDER_CHROME:-$HOME/render/chrome-headless-shell-linux64/chrome-headless-shell}
TTS_HOME=${TTS_HOME:-$HOME/tts}
TTS_PYTHON=${TTS_PYTHON:-$TTS_HOME/venv/bin/python}
VOICE=${TTS_VOICE:-af_heart}
limit() { if command -v timeout >/dev/null; then timeout "$@"; else shift; "$@"; fi; }

case $stage in
  narrate)
    rm -f "$dir/narration.wav" "$dir/timings.json"
    limit 600 "$TTS_PYTHON" -I "$here/tts.py" "$dir/script.json" "$TTS_HOME/kokoro-v1.0.int8.onnx" "$TTS_HOME/voices-v1.0.bin" \
      "$VOICE" "$dir/narration.wav" "$dir/timings.json"
    ;;
  video)
    format=$3
    comment=$4
    audio=()
    if [ "$5" = 1 ]; then audio=(--audio "$dir/narration.wav" --timings "$dir/timings.json"); fi
    fonts=()
    if [ -n "${RENDER_FONTS:-}" ]; then fonts=(--fonts "$RENDER_FONTS"); fi
    rm -f "$dir/video.mp4"
    limit 600 node "$here/render-video.ts" --script "$dir/script.json" --record "$dir/record.json" --out "$dir/video.mp4" \
      --work "$dir/frames" --chrome "$CHROME" --format "$format" --comment "$comment" "${audio[@]}" "${fonts[@]}"
    rm -rf "$dir/frames"
    ;;
  *)
    echo "unknown stage $stage" >&2
    exit 2
    ;;
esac
