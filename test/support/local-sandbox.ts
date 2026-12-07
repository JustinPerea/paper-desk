import { spawn } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { NETWORK_PROBE } from "../../agent/lib/video-config";

/** The renderer's workspace seeds, which eve bakes into the render sandbox's snapshot. */
export const SEED_DIR = resolve(dirname(fileURLToPath(import.meta.url)), "../../agent/subagents/renderer/sandbox/workspace");

/**
 * A stand-in for the render sandbox on this machine: a temp directory seeded like /workspace, and the methods of
 * eve's sandbox handle that render_video uses. Commands run with bash in that directory, with the caller's env.
 */
export class LocalSandbox {
  readonly root: string;
  commands: string[] = [];
  /** Simulates a sandbox that can reach the internet: the network probe then fails the way the real one would. */
  networkOpen = false;
  /** How many times the network probe ran. It is not in `commands`. */
  probes = 0;

  constructor(readonly env: Record<string, string> = {}) {
    this.root = mkdtempSync(join(tmpdir(), "paper-desk-render-"));
    cpSync(SEED_DIR, this.root, { recursive: true });
  }

  resolvePath(path: string): string {
    return isAbsolute(path) ? path : join(this.root, path);
  }

  async writeFiles({ files }: { files: readonly { path: string; content: Uint8Array }[] }): Promise<void> {
    for (const f of files) {
      mkdirSync(dirname(this.resolvePath(f.path)), { recursive: true });
      writeFileSync(this.resolvePath(f.path), f.content);
    }
  }

  async readBinaryFile({ path }: { path: string }): Promise<Uint8Array | null> {
    try {
      return readFileSync(this.resolvePath(path));
    } catch {
      return null;
    }
  }

  run({ command, env }: { command: string; env?: Record<string, string> }): Promise<{ exitCode: number; stdout: string; stderr: string }> {
    // The probe never runs for real here: this machine has a network, the render sandbox does not.
    if (command === NETWORK_PROBE) {
      this.probes++;
      return Promise.resolve({ exitCode: this.networkOpen ? 3 : 0, stdout: "", stderr: "" });
    }
    this.commands.push(command);
    return new Promise((done) => {
      const child = spawn("bash", ["-c", command], { cwd: this.root, env: { ...process.env, ...this.env, ...env } });
      let stdout = "";
      let stderr = "";
      child.stdout.on("data", (d) => (stdout += d));
      child.stderr.on("data", (d) => (stderr += d));
      child.on("close", (code) => done({ exitCode: code ?? 1, stdout, stderr }));
    });
  }

  dispose(): void {
    rmSync(this.root, { recursive: true, force: true });
  }
}

/** A minimal MP4: an ftyp box, then a moov box with a version-0 movie header and a metadata comment. */
export function syntheticMp4(seconds: number, comment: string): Uint8Array {
  const box = (type: string, body: Buffer) => {
    const head = Buffer.alloc(8);
    head.writeUInt32BE(8 + body.length);
    head.write(type, 4, "latin1");
    return Buffer.concat([head, body]);
  };
  const mvhd = Buffer.alloc(100);
  mvhd.writeUInt32BE(1000, 12);
  mvhd.writeUInt32BE(Math.round(seconds * 1000), 16);
  const ftyp = box("ftyp", Buffer.from("isom\0\0\x02\0isomiso2avc1mp41", "latin1"));
  const moov = box("moov", Buffer.concat([box("mvhd", mvhd), box("udta", box("cmt ", Buffer.from(comment)))]));
  return Buffer.concat([ftyp, moov, box("mdat", Buffer.alloc(64))]);
}

/**
 * A render sandbox that doesn't run Chrome, ffmpeg or Kokoro: `render-night.sh narrate` writes placeholder audio
 * files and `render-night.sh video` writes a synthetic MP4 carrying the marker the command passes. For tests.
 */
export class FakeRenderSandbox extends LocalSandbox {
  override async run({ command, env }: { command: string; env?: Record<string, string> }) {
    if (command === NETWORK_PROBE) return super.run({ command, env });
    this.commands.push(command);
    const narrate = /^bash render-night\.sh narrate (nights\/[\d-]+)$/.exec(command);
    if (narrate) {
      writeFileSync(this.resolvePath(`${narrate[1]}/narration.wav`), "RIFF");
      writeFileSync(this.resolvePath(`${narrate[1]}/timings.json`), "[]");
      return { exitCode: 0, stdout: "", stderr: "" };
    }
    const video = /^bash render-night\.sh video (nights\/[\d-]+) (vertical|horizontal) '([a-z0-9 -]+)' ([01])$/.exec(command);
    if (video) {
      writeFileSync(this.resolvePath(`${video[1]}/video.mp4`), syntheticMp4(95, video[3]!));
      return { exitCode: 0, stdout: "", stderr: "" };
    }
    return { exitCode: 127, stdout: "", stderr: `unexpected command: ${command}` };
  }
}
