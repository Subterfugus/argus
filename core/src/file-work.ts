/** One on-demand file worker. In development this module is its entry point.
 * The bundled core.mjs loads it too, without starting the application. */
import { isMainThread, parentPort, Worker, workerData } from "node:worker_threads";
import type { Extracted } from "./docs/extract.ts";

type DocumentJob = { kind: "document"; name: string; mime: string; bytes: Uint8Array };
type CheckJob = { kind: "check"; file: string };
type Job = DocumentJob | CheckJob;
type Result = Extracted | string | null;
type Reply = { result: Result } | { error: string };
const tag = "argus-file-worker";
let worker: Worker | undefined;
let idle: NodeJS.Timeout | undefined;
let tail = Promise.resolve();

if (!isMainThread && workerData === tag) {
  parentPort!.on("message", async (job: Job) => {
    try {
      const result = job.kind === "check"
        ? (await import("./backup.ts")).quickCheck(job.file)
        : await (await import("./docs/extract.ts")).extractFile(job.name, job.mime, Buffer.from(job.bytes.buffer, job.bytes.byteOffset, job.bytes.byteLength));
      parentPort!.postMessage({ result });
    } catch (e) {
      parentPort!.postMessage({ error: e instanceof Error ? e.message : String(e) });
    }
  });
}

function dispatch(job: Job): Promise<Reply> {
  clearTimeout(idle);
  return new Promise((resolve, reject) => {
    const current = worker ??= new Worker(new URL(import.meta.url), { workerData: tag });
    current.ref();
    const clear = () => {
      current.off("message", done);
      current.off("error", fail);
      current.off("exit", exit);
    };
    const fail = (error: Error) => {
      clear();
      worker = undefined;
      void current.terminate();
      reject(error);
    };
    const exit = () => fail(new Error("File worker exited"));
    const done = (reply: Reply) => {
      clear();
      current.unref();
      idle = setTimeout(() => {
        worker = undefined;
        void current.terminate();
      }, 10_000).unref();
      resolve(reply);
    };
    current.once("message", done).once("error", fail).once("exit", exit);
    try {
      current.postMessage(job);
    } catch (e) {
      fail(e as Error);
    }
  });
}

// Keep decompression bounded to one file at a time. If the runtime cannot
// create a worker use the original path. A parse error is returned exactly once.
export function fileWork(job: DocumentJob, fallback: () => Promise<Extracted>): Promise<Extracted>;
export function fileWork(job: CheckJob, fallback: () => string | null): Promise<string | null>;
export function fileWork(job: Job, fallback: () => Result | Promise<Result>): Promise<Result> {
  const run = tail.then(() => dispatch(job));
  tail = run.then(() => {}, () => {});
  return run.then(reply => {
    if ("error" in reply) throw new Error(reply.error);
    return reply.result;
  }, fallback);
}
