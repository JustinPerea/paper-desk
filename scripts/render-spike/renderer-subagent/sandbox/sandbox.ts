import { defineSandbox } from "eve/sandbox";
import { VercelSandbox } from "eve/sandbox/vercel";

/**
 * Render spike draft: the render sandbox. prepare runs once per template at eve build and is captured in the snapshot
 * every render session starts from; sessions run with no network.
 */
const CHROME_VERSION = "158.0.8127.107";
const CHROME_ZIP_SHA256 = "a471489f6d63a8bf235009d2a74f4465e9adff3c79eb8620602775a284b999af";

const PREPARE = [
  "sudo apt-get update -qq",
  "sudo DEBIAN_FRONTEND=noninteractive apt-get install -y -qq --no-install-recommends ffmpeg fonts-inter fontconfig unzip ca-certificates " +
    "libnss3 libnspr4 libatk1.0-0t64 libatk-bridge2.0-0t64 libcups2t64 libdrm2 libxkbcommon0 libxcomposite1 libxdamage1 libxfixes3 " +
    "libxrandr2 libgbm1 libpango-1.0-0 libcairo2 libasound2t64 libdbus-1-3 libexpat1",
  `mkdir -p "$HOME/render" && cd "$HOME/render" && curl -fsSLo chs.zip https://storage.googleapis.com/chrome-for-testing-public/${CHROME_VERSION}/linux64/chrome-headless-shell-linux64.zip` +
    ` && echo "${CHROME_ZIP_SHA256}  chs.zip" | sha256sum -c - && unzip -q -o chs.zip && rm chs.zip`,
  '! ldd "$HOME/render/chrome-headless-shell-linux64/chrome-headless-shell" | grep "not found"',
];

export const environment = VercelSandbox.environment({
  prepare: async (sandbox) => {
    for (const command of PREPARE) {
      const result = await sandbox.run({ command });
      if (result.exitCode !== 0) throw new Error(`render sandbox prepare failed: ${(result.stderr || result.stdout).slice(-2000)}`);
    }
  },
});

export default defineSandbox(() => environment.open({ networkPolicy: "deny-all", resources: { vcpus: 2 } }));
