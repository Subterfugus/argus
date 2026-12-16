/**
 * The speech recogniser in a child process of its own (node, the same executable as core).
 *
 * Why not in core's process: sherpa-onnx can't be made to forget a recogniser cleanly. Measured on the main PC
 * (2026-12-08, Parakeet TDT 0.6B int8, 4 threads, 2.3 s of speech): the first recogniser a process creates decodes in
 * ~135 ms; every recogniser created after it in the same process (a worker thread included, and even while the
 * first is still alive) decodes in ~285 ms, and the first one slows to that too. Loading it on demand and dropping it
 * when idle would have doubled the time of every request after the first reload. A fresh process each time keeps
 * the first-recogniser speed, and ending it gives all ~700 MB back to Windows at once (no wait for a GC).
 *
 * Audio goes over the IPC channel with structured clone (serialization "advanced"): 1.5 s of speech is 96 KB.
 */
import { spawn, type ChildProcess } from "node:child_process";
import path from "node:path";
import { sherpaEntryPath } from "./sherpa.ts";

/** A loaded recogniser. */
export interface Recognizer {
  /** 16 kHz mono float samples (already padded) → text. */
  decode(samples: Float32Array): Promise<string>;
  /** Free it (ends the child process). */
  close(): void;
}

// CommonJS, run with `node -e`. Exits when core goes away (the IPC channel closes).
const CHILD_SRC = String.raw`
const path = require("node:path");
let rec = null;
const sherpa = require(process.env.JARVIS_SHERPA_PATH);
process.on("disconnect", () => process.exit(0));
process.on("message", async (m) => {
  try {
    if (m.t === "load") {
      const d = m.dir;
      const t0 = Date.now();
      rec = await sherpa.OfflineRecognizer.createAsync({
        featConfig: { sampleRate: 16000, featureDim: 80 },
        modelConfig: {
          transducer: { encoder: path.join(d, "encoder.int8.onnx"), decoder: path.join(d, "decoder.int8.onnx"), joiner: path.join(d, "joiner.int8.onnx") },
          tokens: path.join(d, "tokens.txt"),
          modelType: "nemo_transducer",
          provider: "cpu",
          numThreads: m.threads,
          debug: 0,
        },
        decodingMethod: "greedy_search",
      });
      process.send({ t: "loaded", ms: Date.now() - t0 });
    } else if (m.t === "decode") {
      const st = rec.createStream();
      st.acceptWaveform({ sampleRate: 16000, samples: m.samples });
      const r = await rec.decodeAsync(st);
      process.send({ t: "text", id: m.id, text: (r && r.text) || "" });
    }
  } catch (e) {
    process.send({ t: "error", id: m.id, msg: String((e && e.message) || e) });
  }
});
`;

type Msg = { t: "loaded"; ms: number } | { t: "text"; id: number; text: string } | { t: "error"; id?: number; msg: string };

/** Start a child process and load the model in it. Rejects (and ends the child) if it can't. */
export function loadRecognizerProcess(dir: string, threads: number): Promise<Recognizer> {
  let child: ChildProcess;
  try {
    child = spawn(process.execPath, ["-e", CHILD_SRC], {
      stdio: ["ignore", "ignore", "pipe", "ipc"],
      serialization: "advanced",
      windowsHide: true,
      // Core's own NODE_OPTIONS (a --require, a heap size) aren't for this process.
      env: { ...process.env, NODE_OPTIONS: "", JARVIS_SHERPA_PATH: sherpaEntryPath() },
      cwd: path.dirname(sherpaEntryPath()),
    });
  } catch (e) {
    return Promise.reject(e instanceof Error ? e : new Error(String(e)));
  }
  // The channel keeps core's event loop alive only while something waits on the child.
  const hold = (on: boolean) => {
    const ch = (child as unknown as { channel?: { ref?(): void; unref?(): void } }).channel;
    if (on) ch?.ref?.();
    else ch?.unref?.();
  };
  child.unref();
  let stderr = "";
  child.stderr?.setEncoding("utf8").on("data", (d: string) => {
    if (stderr.length < 4000) stderr += d;
  });
  const pending = new Map<number, { resolve: (s: string) => void; reject: (e: Error) => void }>();
  let seq = 0;
  let closed = false;
  let onLoaded: ((m: Msg) => void) | null = null;
  const failAll = (why: string) => {
    for (const p of pending.values()) p.reject(new Error(why));
    pending.clear();
  };
  child.on("message", (m: Msg) => {
    if (m.t === "loaded" || (m.t === "error" && m.id === undefined)) return onLoaded?.(m);
    const p = pending.get(m.id!);
    if (!p) return;
    pending.delete(m.id!);
    if (!pending.size) hold(false);
    if (m.t === "text") p.resolve(m.text);
    else p.reject(new Error(m.msg));
  });
  const exited = new Promise<string>((resolve) => {
    child.once("error", (e) => resolve(`speech recognition couldn't start: ${e.message}`));
    child.once("exit", (code, sig) => resolve(`speech recognition stopped (${sig ?? `exit ${code}`})${stderr.trim() ? `: ${stderr.trim().slice(-300)}` : ""}`));
  });
  void exited.then((why) => {
    closed = true;
    failAll(why);
    onLoaded?.({ t: "error", msg: why });
  });
  const close = () => {
    if (closed) return;
    closed = true;
    failAll("speech recognition was unloaded");
    try {
      child.kill();
    } catch {}
  };
  const rec: Recognizer = {
    decode(samples) {
      if (closed) return Promise.reject(new Error("speech recognition was unloaded"));
      const id = ++seq;
      return new Promise<string>((resolve, reject) => {
        pending.set(id, { resolve, reject });
        hold(true);
        try {
          child.send({ t: "decode", id, samples });
        } catch (e) {
          pending.delete(id);
          reject(e instanceof Error ? e : new Error(String(e)));
        }
      });
    },
    close,
  };
  return new Promise<Recognizer>((resolve, reject) => {
    onLoaded = (m) => {
      onLoaded = null;
      hold(false);
      if (m.t === "loaded") resolve(rec);
      else {
        close();
        reject(new Error(m.t === "error" ? m.msg : "speech recognition didn't load"));
      }
    };
    try {
      child.send({ t: "load", dir, threads });
    } catch (e) {
      close();
      reject(e instanceof Error ? e : new Error(String(e)));
    }
  });
}
