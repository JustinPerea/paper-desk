import { defineSandbox } from "eve/sandbox";
import { VercelSandbox } from "eve/sandbox/vercel";
import { VIDEO } from "../../../lib/video-config";

/**
 * The renderer's own sandbox. It doesn't share the parent's sandbox, so it carries none of the root sandbox's GitHub App
 * git auth, and it runs with no network: render_video copies a night's script.json and record.json in and reads the
 * MP4 back out from the eve server. `prepare` runs once per template at `eve build` (with network) and is captured in
 * the snapshot every render session starts from; the files under workspace/ are baked into the same snapshot.
 *
 * Every download is pinned: Chrome for Testing and uv by version and SHA-256, the Kokoro model files by SHA-256, and
 * the Python packages by the hashes in workspace/tts-requirements.txt.
 */
const CHROME_VERSION = "158.0.8127.107";
const CHROME_ZIP_SHA256 = "a471489f6d63a8bf235009d2a74f4465e9adff3c79eb8620602775a284b999af";
const UV_VERSION = "0.13.12";
const UV_SHA256 = "0bc2e0afabc7791518b20545e54bc5dec8c401b4063ce4b5060133a73210f8ee";
const KOKORO_FILES = "https://github.com/thewh1teagle/kokoro-onnx/releases/download/model-files-v1.0";
const KOKORO_MODEL_SHA256 = "6e742170d309016e5891a994e1ce1559c702a2ccd0075e67ef7157974f6406cb";
const KOKORO_VOICES_SHA256 = "bca610b8308e8d99f32e6fe4197e7ec01679264efed0cac9140fe9c29f1fbf7d";

const RENDER = [
  "sudo apt-get update -qq",
  "sudo DEBIAN_FRONTEND=noninteractive apt-get install -y -qq --no-install-recommends ffmpeg fonts-inter fontconfig unzip ca-certificates " +
    "libnss3 libnspr4 libatk1.0-0t64 libatk-bridge2.0-0t64 libcups2t64 libdrm2 libxkbcommon0 libxcomposite1 libxdamage1 libxfixes3 " +
    "libxrandr2 libgbm1 libpango-1.0-0 libcairo2 libasound2t64 libdbus-1-3 libexpat1",
  `mkdir -p "$HOME/render" && cd "$HOME/render" && curl -fsSLo chs.zip https://storage.googleapis.com/chrome-for-testing-public/${CHROME_VERSION}/linux64/chrome-headless-shell-linux64.zip` +
    ` && echo "${CHROME_ZIP_SHA256}  chs.zip" | sha256sum -c - && unzip -q -o chs.zip && rm chs.zip`,
  '! ldd "$HOME/render/chrome-headless-shell-linux64/chrome-headless-shell" | grep "not found"',
];

const NARRATION = [
  `mkdir -p "$HOME/tts" && cd "$HOME/tts" && curl -fsSLo uv.tar.gz https://github.com/astral-sh/uv/releases/download/${UV_VERSION}/uv-x86_64-unknown-linux-gnu.tar.gz` +
    ` && echo "${UV_SHA256}  uv.tar.gz" | sha256sum -c - && tar xzf uv.tar.gz --strip-components=1 && rm uv.tar.gz`,
  'cd "$HOME/tts" && ./uv venv -q --python 3.13 venv && VIRTUAL_ENV="$HOME/tts/venv" ./uv pip install -q --require-hashes -r /workspace/tts-requirements.txt',
  `cd "$HOME/tts" && curl -fsSLO ${KOKORO_FILES}/kokoro-v1.0.int8.onnx && curl -fsSLO ${KOKORO_FILES}/voices-v1.0.bin` +
    ` && printf '%s  %s\n' ${KOKORO_MODEL_SHA256} kokoro-v1.0.int8.onnx ${KOKORO_VOICES_SHA256} voices-v1.0.bin | sha256sum -c -`,
  // One short line at build time, so a broken install fails the build instead of a night, and nothing lazy is left
  // to fetch once the network is off.
  `cd /tmp && printf '{"beats":[{"narration":"Paper Desk is ready."}]}' > tts-smoke.json` +
    ` && "$HOME/tts/venv/bin/python" -I /workspace/tts.py tts-smoke.json "$HOME/tts/kokoro-v1.0.int8.onnx" "$HOME/tts/voices-v1.0.bin" af_heart tts-smoke.wav tts-smoke-timings.json` +
    " && rm tts-smoke.*",
];

export const environment = VercelSandbox.environment({
  prepare: async (sandbox) => {
    for (const command of [...RENDER, ...(VIDEO.narration === "kokoro" ? NARRATION : [])]) {
      const result = await sandbox.run({ command });
      if (result.exitCode !== 0) throw new Error(`render sandbox prepare failed: ${(result.stderr || result.stdout).slice(-2000)}`);
    }
  },
});

export default defineSandbox(() => environment.open({ networkPolicy: "deny-all", resources: { vcpus: VIDEO.vcpus } }));
