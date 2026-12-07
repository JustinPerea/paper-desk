"""Kokoro narration for one night, run inside the render sandbox with no network.

python tts.py <script.json> <kokoro model> <voices> <voice> <out.wav> <out timings.json>

Each beat's narration is spoken in turn with a 0.4 s pause after it. timings.json lists each beat's length in
seconds, so render-video.ts can hold each beat's slides exactly as long as its audio.
"""
import json
import sys

import numpy as np
import soundfile as sf
from kokoro_onnx import Kokoro

script_path, model, voices, voice, out_wav, out_timings = sys.argv[1:7]
with open(script_path, encoding="utf-8") as f:
    script = json.load(f)
kokoro = Kokoro(model, voices)
parts, seconds, rate = [], [], 24000
for beat in script["beats"]:
    samples, rate = kokoro.create(beat["narration"], voice=voice, speed=1.0, lang="en-us")
    segment = np.concatenate([samples, np.zeros(int(0.4 * rate), dtype=samples.dtype)])
    parts.append(segment)
    seconds.append(round(len(segment) / rate, 3))
sf.write(out_wav, np.concatenate(parts), rate)
with open(out_timings, "w", encoding="utf-8") as f:
    json.dump(seconds, f)
print(json.dumps({"beats": len(seconds), "seconds": round(sum(seconds), 1)}))
