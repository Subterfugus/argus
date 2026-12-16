/**
 * Local model installer: downloads llama.cpp (CUDA build for NVIDIA, Vulkan otherwise) and the GGUF for the
 * chosen tier into %USERPROFILE%\.argus-llm (.jarvis-llm where it was installed before 1.20), with parallel ranged downloads that resume after a restart,
 * SHA-256 verification, and a disk-space check up front. Every URL is pinned (release tag / HF commit).
 *
 *   large: Qwen3.6-35B-A3B UD-IQ4_XS (GPU + experts in RAM) + Qwen3.5-9B as the CPU fallback (gaming mode)
 *   small: Qwen3.5-9B Q4_K_M only (GPU if it fits, else CPU)
 */
import fs from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";
import type { DownloadFile, HardwareInfo, LocalTier } from "@jarvis/protocol";
import type { Logger } from "./util/log.ts";
import { errMsg, sleep } from "./util/misc.ts";
import { run } from "./util/proc.ts";
import { defaultLlamaPaths, type LlamaPaths } from "./providers/llamaserver.ts";
import type { Machine } from "./hardware.ts";

interface Asset {
  id: string;
  label: string;
  url: string;
  bytes: number;
  sha256: string;
  /** gguf → saved as models/<file>; zip → extracted into the llama.cpp folder. */
  kind: "gguf" | "zip";
  file: string;
}

const LLAMA_BUILD = "b12499";
const GH = `https://github.com/ggml-org/llama.cpp/releases/download/${LLAMA_BUILD}`;

const RUNTIME: Record<"cuda" | "vulkan", Asset[]> = {
  cuda: [
    { id: "llama-cuda", label: "llama.cpp (NVIDIA)", kind: "zip", file: `llama-${LLAMA_BUILD}-bin-win-cuda-12.4-x64.zip`, url: `${GH}/llama-${LLAMA_BUILD}-bin-win-cuda-12.4-x64.zip`, bytes: 363_881_254, sha256: "f98cf1852a548912ddc6138b0fc705e1a545d8b952de90004a773bdbdbc1464d" },
    { id: "cudart", label: "CUDA runtime", kind: "zip", file: "cudart-llama-bin-win-cuda-12.4-x64.zip", url: `${GH}/cudart-llama-bin-win-cuda-12.4-x64.zip`, bytes: 391_443_627, sha256: "8c79a9b226de4b3cacfd1f83d24f962d0773be79f1e7b75c6af4ded7e32ae1d6" },
  ],
  vulkan: [
    { id: "llama-vulkan", label: "llama.cpp", kind: "zip", file: `llama-${LLAMA_BUILD}-bin-win-vulkan-x64.zip`, url: `${GH}/llama-${LLAMA_BUILD}-bin-win-vulkan-x64.zip`, bytes: 38_603_682, sha256: "84db9d1816121328c9425fb41f4667209302584cf1016a2c4b5e759096a74f72" },
  ],
};

const LARGE: Asset = {
  id: "qwen36-35b",
  label: "Qwen3.6 35B-A3B",
  kind: "gguf",
  file: "Qwen3.6-35B-A3B-UD-IQ4_XS.gguf",
  url: "https://huggingface.co/unsloth/Qwen3.6-35B-A3B-GGUF/resolve/a483e9e6cbd595906af30beda3187c2663a1118c/Qwen3.6-35B-A3B-UD-IQ4_XS.gguf",
  bytes: 17_730_509_792,
  sha256: "649d7508507b84638732c4f52c24c8b15843c6dca2f3ff793ae07c14a67ebbb3",
};
/** Lets the large model see images (screenshots, photos). Same pinned commit as the model. */
const VISION: Asset = {
  id: "qwen36-35b-vision",
  label: "Qwen3.6 35B-A3B vision",
  kind: "gguf",
  file: "mmproj-Qwen3.6-35B-A3B-F16.gguf",
  url: "https://huggingface.co/unsloth/Qwen3.6-35B-A3B-GGUF/resolve/a483e9e6cbd595906af30beda3187c2663a1118c/mmproj-F16.gguf",
  bytes: 899_283_680,
  sha256: "8971ee4f331ff0a4c609374f32984b3d4e6dc086c0aa35f1d637fad1829e887f",
};
const SMALL: Asset = {
  id: "qwen35-9b",
  label: "Qwen3.5 9B",
  kind: "gguf",
  file: "Qwen3.5-9B-Q4_K_M.gguf",
  url: "https://huggingface.co/unsloth/Qwen3.5-9B-GGUF/resolve/3885219b6810b007914f3a7950a8d1b469d598a5/Qwen3.5-9B-Q4_K_M.gguf",
  bytes: 5_680_522_464,
  sha256: "03b74727a860a56338e042c4420bb3f04b2fec5734175f4cb9fa853daf52b7e8",
};

export const TIER_LABEL: Record<LocalTier, string> = { large: "Qwen3.6 35B (large)", small: "Qwen3.5 9B (small)" };

/** Model files and llama-server paths for a tier (same folder layout as the hand-installed setup). */
export function tierPaths(tier: LocalTier): LlamaPaths & { tier: LocalTier } {
  const d = defaultLlamaPaths();
  const small = path.join(path.dirname(d.modelPath), SMALL.file);
  return tier === "large"
    ? { serverPath: d.serverPath, modelPath: path.join(path.dirname(d.modelPath), LARGE.file), fallbackModelPath: small, tier }
    : { serverPath: d.serverPath, modelPath: small, fallbackModelPath: small, tier };
}

const MiB = 1024 * 1024;
const CHUNK = 32 * MiB;
const WORKERS = 8;
/** Keep this much free after the download (Windows, the page file, everything else). */
const DISK_MARGIN = 2 * 1024 * MiB;

function modelDone(dest: string, a: Asset): boolean {
  try {
    return fs.statSync(dest).size === a.bytes && fs.readFileSync(dest.replace(/\.gguf$/, ".done"), "utf8").trim() === String(a.bytes);
  } catch {
    return false;
  }
}

export class LlmInstaller {
  private job: Promise<void> | null = null;
  private current: { tier: LocalTier; files: DownloadFile[]; error?: string } | null = null;
  private abort: AbortController | null = null;
  /** Progress callback (throttled by the caller). */
  onChange: () => void = () => {};

  constructor(private log: Logger) {}

  status(): { tier: LocalTier; files: DownloadFile[]; error?: string } | undefined {
    return this.current ?? undefined;
  }

  busy(): boolean {
    return !!this.job;
  }

  private modelsDir(): string {
    return path.dirname(defaultLlamaPaths().modelPath);
  }
  private runtimeDir(): string {
    return path.dirname(defaultLlamaPaths().serverPath);
  }

  /** Everything a tier needs on this machine, minus what's already installed. */
  plan(tier: LocalTier, nvidia: boolean): Asset[] {
    const out: Asset[] = [];
    if (!fs.existsSync(defaultLlamaPaths().serverPath)) out.push(...RUNTIME[nvidia ? "cuda" : "vulkan"]);
    for (const m of tier === "large" ? [LARGE, VISION, SMALL] : [SMALL]) if (!modelDone(path.join(this.modelsDir(), m.file), m)) out.push(m);
    return out;
  }

  /** Installed = it can chat. Vision is extra: an older install without it still counts (and runs without images). */
  installed(tier: LocalTier): boolean {
    return this.plan(tier, true).every((a) => a === VISION);
  }

  /** setup.hardware: tiers with sizes and whether each fits, plus the recommendation. */
  hardwareInfo(m: Machine): HardwareInfo {
    const nvidia = m.gpu?.vendor === "nvidia";
    const vram = m.gpu?.vramMiB ?? 0;
    const disk = m.freeDiskMiB;
    const gpuName = m.gpu?.name.replace(/^NVIDIA\s+/i, "") ?? "";
    const need = (tier: LocalTier) => this.plan(tier, nvidia).reduce((n, a) => n + a.bytes, 0);
    const diskOk = (bytes: number) => disk === null || bytes === 0 || disk * MiB >= bytes * 1.05 + DISK_MARGIN;
    const gb = (b: number) => `${(b / 1024 ** 3).toFixed(b > 10 * 1024 ** 3 ? 0 : 1)} GB`;

    const largeBytes = need("large");
    const largeHw = nvidia && vram >= 11_500 && m.ramMiB >= 30_000;
    const largeFits = largeHw && diskOk(largeBytes);
    const largeNote = !largeHw
      ? "Needs an NVIDIA graphics card with 12 GB or more and 32 GB of RAM."
      : !diskOk(largeBytes)
        ? `Needs ${gb(largeBytes + DISK_MARGIN)} free on this drive.`
        : `Fast on your ${gpuName}, handles everyday tasks well, and works offline.`;

    const smallBytes = need("small");
    const smallGpu = vram >= 6_000 && (nvidia || m.gpu?.vendor === "amd" || m.gpu?.vendor === "intel");
    const smallHw = m.ramMiB >= 12_000;
    const smallFits = smallHw && diskOk(smallBytes);
    const smallNote = !smallHw
      ? "Needs at least 12 GB of RAM."
      : !diskOk(smallBytes)
        ? `Needs ${gb(smallBytes + DISK_MARGIN)} free on this drive.`
        : smallGpu
          ? `Runs on your ${gpuName}. Quick and private, but noticeably less capable than Claude or GPT.`
          : "Runs on the processor (no suitable graphics card), so replies are slow. Best kept as an offline backup.";

    const recommended: LocalTier | null = largeFits ? "large" : smallFits && smallGpu ? "small" : null;
    return {
      gpu: m.gpu,
      ramMiB: m.ramMiB,
      cpu: m.cpu,
      threads: m.threads,
      freeDiskMiB: disk,
      recommended,
      tiers: [
        { id: "large", label: TIER_LABEL.large, downloadBytes: largeBytes, installed: largeBytes === 0, fits: largeFits, note: largeNote },
        { id: "small", label: TIER_LABEL.small, downloadBytes: smallBytes, installed: smallBytes === 0, fits: smallFits, note: smallNote },
      ],
    };
  }

  /** Download and install a tier. Resolves when done; progress via status()/onChange. */
  install(tier: LocalTier, machine: Machine): Promise<void> {
    if (this.job) return this.job;
    this.job = this.doInstall(tier, machine).finally(() => {
      this.job = null;
      this.abort = null;
      this.onChange();
    });
    return this.job;
  }

  cancel(): void {
    this.abort?.abort();
  }

  private async doInstall(tier: LocalTier, machine: Machine): Promise<void> {
    const nvidia = machine.gpu?.vendor === "nvidia";
    const assets = this.plan(tier, nvidia);
    const files: DownloadFile[] = assets.map((a) => ({ id: a.id, label: a.label, bytes: a.bytes, done: 0, state: "waiting" }));
    this.current = { tier, files };
    this.onChange();
    if (!assets.length) return;

    const needed = assets.reduce((n, a) => n + a.bytes, 0);
    const free = machine.freeDiskMiB;
    if (free !== null && free * MiB < needed * 1.05 + DISK_MARGIN) {
      this.current.error = `Not enough disk space: this needs ${((needed + DISK_MARGIN) / 1024 ** 3).toFixed(1)} GB free, and the drive has ${(free / 1024).toFixed(1)} GB.`;
      throw new Error(this.current.error);
    }

    const ac = new AbortController();
    this.abort = ac;
    fs.mkdirSync(this.modelsDir(), { recursive: true });
    const staging = path.join(path.dirname(this.runtimeDir()), "downloads");
    fs.mkdirSync(staging, { recursive: true });
    const zips: { asset: Asset; file: string }[] = [];
    let lastEmit = 0;
    const tick = () => {
      if (Date.now() - lastEmit < 300) return;
      lastEmit = Date.now();
      this.onChange();
    };

    // Small files first (runtime), then the models; one at a time, each with parallel ranges.
    for (const [i, a] of assets.entries()) {
      const f = files[i]!;
      const dest = a.kind === "gguf" ? path.join(this.modelsDir(), a.file) : path.join(staging, a.file);
      try {
        f.state = "downloading";
        this.onChange();
        await downloadRanged(a.url, dest + ".part", a.bytes, (done) => {
          f.done = done;
          tick();
        }, ac.signal, this.log);
        f.state = "verifying";
        f.done = 0;
        this.onChange();
        const hash = await sha256File(dest + ".part", (done) => {
          f.done = done;
          tick();
        }, ac.signal);
        if (hash !== a.sha256) {
          fs.rmSync(dest + ".part", { force: true });
          fs.rmSync(dest + ".part.json", { force: true });
          throw new Error("The download was corrupted (checksum mismatch). Try again.");
        }
        fs.renameSync(dest + ".part", dest);
        fs.rmSync(dest + ".part.json", { force: true });
        if (a.kind === "gguf") fs.writeFileSync(dest.replace(/\.gguf$/, ".done"), String(a.bytes));
        else zips.push({ asset: a, file: dest });
        f.done = a.bytes;
        f.state = "ready";
        this.onChange();
        this.log.info("downloaded", { file: a.file });
      } catch (e) {
        f.state = "error";
        f.error = ac.signal.aborted ? "Cancelled" : errMsg(e);
        this.current.error = `${a.label}: ${f.error}`;
        this.log.error("local model download failed", { file: a.file, err: errMsg(e) });
        throw e;
      }
    }

    if (zips.length) await this.installRuntime(zips.map((z) => z.file), staging);
  }

  /** Extract the runtime zip(s) into a fresh folder, then swap it in (never a half-extracted llama.cpp). */
  private async installRuntime(zipFiles: string[], staging: string): Promise<void> {
    const dir = this.runtimeDir();
    const tmp = dir + ".new";
    fs.rmSync(tmp, { recursive: true, force: true });
    fs.mkdirSync(tmp, { recursive: true });
    const tar = path.join(process.env.SystemRoot ?? "C:\\Windows", "System32", "tar.exe");
    for (const z of zipFiles) {
      const r = await run(tar, ["-xf", z, "-C", tmp], { timeoutMs: 10 * 60_000 });
      if (r.code !== 0) throw new Error(`Couldn't unpack ${path.basename(z)}: ${r.stderr.slice(-200)}`);
    }
    // Some builds nest everything in one folder: flatten it.
    if (!fs.existsSync(path.join(tmp, "llama-server.exe"))) {
      const sub = fs.readdirSync(tmp).map((n) => path.join(tmp, n)).find((p) => fs.existsSync(path.join(p, "llama-server.exe")));
      if (!sub) throw new Error("llama-server.exe wasn't in the download.");
      for (const n of fs.readdirSync(sub)) fs.renameSync(path.join(sub, n), path.join(tmp, n));
    }
    fs.writeFileSync(path.join(tmp, ".jarvis-runtime"), LLAMA_BUILD);
    if (fs.existsSync(dir)) fs.rmSync(dir, { recursive: true, force: true });
    fs.renameSync(tmp, dir);
    for (const z of zipFiles) fs.rmSync(z, { force: true });
    try {
      fs.rmdirSync(staging);
    } catch {}
  }
}

/**
 * Download `url` into `part` (preallocated to `size`) with WORKERS parallel 32 MiB ranges. Finished chunks
 * are recorded in `part`.json, so a restart resumes where it stopped.
 */
export async function downloadRanged(url: string, part: string, size: number, onBytes: (done: number) => void, signal: AbortSignal, log: Logger): Promise<void> {
  const n = Math.ceil(size / CHUNK);
  const stateFile = part + ".json";
  let doneSet = new Set<number>();
  if (fs.existsSync(part) && fs.statSync(part).size === size) {
    try {
      const s = JSON.parse(fs.readFileSync(stateFile, "utf8")) as { size: number; chunks: number[] };
      if (s.size === size) doneSet = new Set(s.chunks);
    } catch {}
  } else {
    fs.rmSync(part, { force: true });
  }
  const fh = await fs.promises.open(part, fs.existsSync(part) ? "r+" : "w+");
  try {
    if ((await fh.stat()).size !== size) await fh.truncate(size);
    const chunkLen = (i: number) => Math.min(CHUNK, size - i * CHUNK);
    let total = [...doneSet].reduce((s, i) => s + chunkLen(i), 0);
    const inflight = new Map<number, number>();
    const report = () => onBytes(total + [...inflight.values()].reduce((a, b) => a + b, 0));
    report();
    let lastSave = 0;
    const save = (force = false) => {
      if (!force && Date.now() - lastSave < 2000) return;
      lastSave = Date.now();
      try {
        fs.writeFileSync(stateFile, JSON.stringify({ size, chunks: [...doneSet] }));
      } catch {}
    };
    const queue = Array.from({ length: n }, (_, i) => i).filter((i) => !doneSet.has(i));

    const fetchChunk = async (i: number) => {
      const start = i * CHUNK;
      const end = start + chunkLen(i) - 1;
      for (let attempt = 1; ; attempt++) {
        inflight.set(i, 0);
        try {
          const res = await fetch(url, { headers: { Range: `bytes=${start}-${end}` }, redirect: "follow", signal: AbortSignal.any([signal, AbortSignal.timeout(5 * 60_000)]) });
          if (res.status !== 206 || !res.body) throw new Error(`HTTP ${res.status}`);
          let pos = start;
          for await (const buf of res.body as unknown as AsyncIterable<Uint8Array>) {
            if (pos + buf.length > end + 1) throw new Error("server sent too much");
            await fh.write(buf, 0, buf.length, pos);
            pos += buf.length;
            inflight.set(i, pos - start);
            report();
          }
          if (pos !== end + 1) throw new Error("connection closed early");
          inflight.delete(i);
          doneSet.add(i);
          total += chunkLen(i);
          save();
          return;
        } catch (e) {
          inflight.delete(i);
          if (signal.aborted || attempt >= 6) throw e;
          log.debug("chunk retry", { i, attempt, err: errMsg(e) });
          await sleep(1000 * attempt);
        }
      }
    };
    const worker = async () => {
      for (let i = queue.shift(); i !== undefined; i = queue.shift()) await fetchChunk(i);
    };
    try {
      await Promise.all(Array.from({ length: Math.min(WORKERS, queue.length) }, worker));
    } finally {
      save(true);
    }
    report();
  } finally {
    await fh.close();
  }
}

export async function sha256File(file: string, onBytes: (done: number) => void, signal: AbortSignal): Promise<string> {
  const h = createHash("sha256");
  let done = 0;
  for await (const buf of fs.createReadStream(file, { highWaterMark: 4 * MiB, signal }) as AsyncIterable<Buffer>) {
    h.update(buf);
    done += buf.length;
    onBytes(done);
  }
  return h.digest("hex");
}

