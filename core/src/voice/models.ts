/**
 * Voice model catalog + installer.
 *
 * Layout: <dataDir>/models/<id>/...   (one folder per model, only the files we need)
 *         <dataDir>/models/<id>/.installed.json   marker written last (presence == ready)
 * Downloads stream into <dataDir>/models/<id>.partial (resumed with HTTP Range on retry),
 * archives are extracted with Windows' bsdtar (C:\Windows\System32\tar.exe, handles .tar.bz2)
 * into <id>.extract/, pruned to the keep-list, then atomically renamed into place.
 * The voice itself isn't downloaded: it is Google Cloud Text-to-Speech (see google.ts).
 */
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import type { Logger } from "../util/log.ts";
import type { VoiceModelStatus } from "./types.ts";
import { TAR, download, listFiles, rmrf, run } from "./download.ts";

export type ModelId = "kws" | "vad" | "stt";

export interface ModelSpec {
  id: ModelId;
  label: string;
  url: string;
  /** Exact byte size of the download when known (verified). */
  bytes?: number;
  kind: "file" | "tar.bz2";
  /** For kind "file": the name the download is stored under inside <id>/. */
  fileName?: string;
  /** Files (relative to the model folder, forward slashes) to keep after extraction. null = keep all. */
  keep: RegExp[] | null;
  /** Every pattern must match at least one kept file for the install to count. */
  required: RegExp[];
  /** Bump to force re-install when the layout changes. */
  rev: number;
}

export const MODEL_SPECS: ModelSpec[] = [
  {
    id: "vad",
    label: "Voice activity",
    url: "https://github.com/k2-fsa/sherpa-onnx/releases/download/asr-models/silero_vad.onnx",
    bytes: 643_854,
    kind: "file",
    fileName: "silero_vad.onnx",
    keep: null,
    required: [/^silero_vad\.onnx$/],
    rev: 1,
  },
  {
    id: "kws",
    label: "Wake word",
    url: "https://github.com/k2-fsa/sherpa-onnx/releases/download/kws-models/sherpa-onnx-kws-zipformer-gigaspeech-3.3M-2024-01-01.tar.bz2",
    bytes: 17_626_723,
    kind: "tar.bz2",
    keep: [/^(encoder|decoder|joiner)-.*\.int8\.onnx$/, /^tokens\.txt$/, /^bpe\.model$/],
    required: [/^encoder-.*\.int8\.onnx$/, /^decoder-.*\.int8\.onnx$/, /^joiner-.*\.int8\.onnx$/, /^tokens\.txt$/],
    rev: 1,
  },
  {
    id: "stt",
    label: "Speech recognition",
    url: "https://github.com/k2-fsa/sherpa-onnx/releases/download/asr-models/sherpa-onnx-nemo-parakeet-tdt-0.6b-v2-int8.tar.bz2",
    bytes: 482_440_461,
    kind: "tar.bz2",
    keep: [/^(encoder|decoder|joiner)\.int8\.onnx$/, /^tokens\.txt$/],
    required: [/^encoder\.int8\.onnx$/, /^decoder\.int8\.onnx$/, /^joiner\.int8\.onnx$/, /^tokens\.txt$/],
    rev: 1,
  },
];

const MARKER = ".installed.json";

export function modelsRoot(dataDir: string): string {
  return path.join(dataDir, "models");
}

export function modelDir(dataDir: string, id: ModelId): string {
  return path.join(modelsRoot(dataDir), id);
}

export function isInstalled(dataDir: string, spec: ModelSpec): boolean {
  const dir = modelDir(dataDir, spec.id);
  try {
    const m = JSON.parse(fs.readFileSync(path.join(dir, MARKER), "utf8")) as { rev?: number };
    if ((m.rev ?? 0) < spec.rev) return false;
  } catch {
    return false;
  }
  const files = listFiles(dir);
  return spec.required.every((re) => files.some((f) => re.test(f)));
}

/** Find a file in a model folder by pattern, preferring names that match `prefer` (if given). */
export function findModelFile(dataDir: string, id: ModelId, re: RegExp, prefer?: RegExp): string | null {
  const dir = modelDir(dataDir, id);
  const hits = listFiles(dir).filter((f) => re.test(f));
  if (!hits.length) return null;
  const best = (prefer && hits.find((f) => prefer.test(f))) || hits.sort()[0];
  return path.join(dir, best);
}

export interface InstallerOptions {
  dataDir: string;
  log: Logger;
  /** Max downloads in flight (default 2). */
  concurrency?: number;
  signal?: AbortSignal;
}

/** Tracks per-model status and runs installs. */
export class ModelManager {
  private readonly st = new Map<ModelId, VoiceModelStatus>();
  private installing: Promise<void> | null = null;
  private readonly opts: InstallerOptions;
  constructor(opts: InstallerOptions) {
    this.opts = opts;
    this.refresh();
  }

  refresh(): void {
    for (const s of MODEL_SPECS) {
      const cur = this.st.get(s.id);
      if (cur?.state === "downloading") continue;
      this.st.set(s.id, { id: s.id, label: s.label, state: isInstalled(this.opts.dataDir, s) ? "ready" : "missing" });
    }
  }

  status(): VoiceModelStatus[] {
    return MODEL_SPECS.map((s) => ({ ...this.st.get(s.id)! }));
  }

  isReady(id: ModelId): boolean {
    return this.st.get(id)?.state === "ready";
  }

  /** Download + install every missing model, except those `skip` names. Concurrent callers share one run. */
  installMissing(onProgress: (s: VoiceModelStatus[]) => void, skip: (id: ModelId) => boolean = () => false): Promise<void> {
    if (this.installing) {
      // Join the running install, but still report progress to this caller.
      const t = setInterval(() => onProgress(this.status()), 500);
      return this.installing.finally(() => {
        clearInterval(t);
        onProgress(this.status());
      });
    }
    this.installing = this.runInstall(onProgress, skip).finally(() => {
      this.installing = null;
    });
    return this.installing;
  }

  private async runInstall(onProgress: (s: VoiceModelStatus[]) => void, skip: (id: ModelId) => boolean): Promise<void> {
    this.refresh();
    const todo = MODEL_SPECS.filter((s) => this.st.get(s.id)!.state !== "ready" && !skip(s.id));
    if (!todo.length) {
      onProgress(this.status());
      return;
    }
    await fsp.mkdir(modelsRoot(this.opts.dataDir), { recursive: true });
    let lastEmit = 0;
    const emit = (force = false) => {
      const now = Date.now();
      if (!force && now - lastEmit < 250) return;
      lastEmit = now;
      try {
        onProgress(this.status());
      } catch {}
    };
    for (const s of todo) this.st.set(s.id, { id: s.id, label: s.label, state: "downloading", progress: 0 });
    emit(true);
    const errors: string[] = [];
    const queue = [...todo];
    const worker = async () => {
      for (let s = queue.shift(); s; s = queue.shift()) {
        const spec = s;
        try {
          await this.installOne(spec, (p) => {
            this.st.set(spec.id, { id: spec.id, label: spec.label, state: "downloading", progress: Math.max(0, Math.min(1, p)) });
            emit();
          });
          this.st.set(spec.id, { id: spec.id, label: spec.label, state: "ready" });
          this.opts.log.info("voice model installed", { id: spec.id });
        } catch (e) {
          const msg = e instanceof Error ? e.message : String(e);
          errors.push(`${spec.id}: ${msg}`);
          this.opts.log.error("voice model install failed", { id: spec.id, err: msg });
          this.st.set(spec.id, { id: spec.id, label: spec.label, state: "missing" });
        }
        emit(true);
      }
    };
    const n = Math.max(1, this.opts.concurrency ?? 2);
    await Promise.all(Array.from({ length: n }, worker));
    if (errors.length) throw new Error(`voice model install failed (${errors.join("; ")})`);
  }

  private async installOne(spec: ModelSpec, onProgress: (p: number) => void): Promise<void> {
    const root = modelsRoot(this.opts.dataDir);
    const finalDir = path.join(root, spec.id);
    const partial = path.join(root, `${spec.id}.partial`);
    const extractDir = path.join(root, `${spec.id}.extract`);
    const dlShare = spec.kind === "file" ? 1 : 0.95;
    const log = this.opts.log;

    let attempt = 0;
    for (;;) {
      try {
        await download(spec.url, partial, spec.bytes, (d, t) => onProgress(t ? (d / t) * dlShare : 0), this.opts.signal);
        break;
      } catch (e) {
        if (this.opts.signal?.aborted) throw e;
        attempt++;
        const msg = e instanceof Error ? e.message : String(e);
        if (/size mismatch/.test(msg)) await rmrf(partial);
        if (attempt > 2) throw e;
        log.warn("voice model download failed, retrying", { id: spec.id, attempt, err: msg });
        await new Promise((r) => setTimeout(r, 1500 * attempt));
      }
    }

    await rmrf(extractDir);
    await fsp.mkdir(extractDir, { recursive: true });
    if (spec.kind === "file") {
      await fsp.rename(partial, path.join(extractDir, spec.fileName!));
    } else {
      onProgress(0.96);
      // bsdtar auto-detects bzip2; -C keeps everything inside extractDir.
      await run(TAR, ["-xf", partial, "-C", extractDir], { signal: this.opts.signal });
    }

    // Archives contain a single top-level folder: hoist it.
    let srcDir = extractDir;
    const top = await fsp.readdir(extractDir, { withFileTypes: true });
    if (top.length === 1 && top[0].isDirectory()) srcDir = path.join(extractDir, top[0].name);

    // Prune to the keep-list.
    if (spec.keep) {
      const keep = spec.keep;
      for (const f of listFiles(srcDir)) if (!keep.some((re) => re.test(f))) await rmrf(path.join(srcDir, f));
      // Remove now-empty subdirectories.
      for (const e of await fsp.readdir(srcDir, { withFileTypes: true })) if (e.isDirectory()) await rmrf(path.join(srcDir, e.name));
    }
    const files = listFiles(srcDir);
    const missing = spec.required.filter((re) => !files.some((f) => re.test(f)));
    if (missing.length) throw new Error(`archive is missing ${missing.map(String).join(", ")}`);

    await fsp.writeFile(path.join(srcDir, MARKER), JSON.stringify({ id: spec.id, rev: spec.rev, url: spec.url, files, installedAt: new Date().toISOString() }));

    // Atomic swap into place.
    const old = path.join(root, `${spec.id}.old`);
    await rmrf(old);
    if (fs.existsSync(finalDir)) await fsp.rename(finalDir, old);
    await fsp.rename(srcDir, finalDir);
    await rmrf(old);
    await rmrf(extractDir);
    await rmrf(partial);
    onProgress(1);
  }
}
