/** A prefetch, preview and reply can all be waiting on the same sentence. Abort the underlying
 * request only once nobody wants it, and let a mid-stream joiner hear the prefix exactly once. */
type Piece = (pcm: Float32Array) => void;

interface Request {
  controller: AbortController;
  audio: Promise<Float32Array>;
  pieces: Float32Array[];
  readers: Set<Piece>;
}

export class SentenceRequests {
  private readonly pending = new Map<string, Request>();

  run(
    key: string,
    start: (signal: AbortSignal, emit: Piece) => Promise<Float32Array>,
    signal?: AbortSignal,
    isCancelled?: () => boolean,
    onPiece?: Piece,
  ): Promise<Float32Array | null> {
    if (signal?.aborted || isCancelled?.()) return Promise.resolve(null);
    let request = this.pending.get(key);
    if (!request) {
      const controller = new AbortController();
      const pieces: Float32Array[] = [];
      const readers = new Set<Piece>();
      const audio = start(controller.signal, (pcm) => {
        pieces.push(pcm);
        // A new reader started by a callback replays this piece from the prefix below.
        for (const read of [...readers]) read(pcm);
      }).finally(() => {
        if (this.pending.get(key)?.controller === controller) this.pending.delete(key);
      });
      request = { controller, audio, pieces, readers };
      this.pending.set(key, request);
    }
    const job = request;
    return new Promise((resolve, reject) => {
      let sent = 0;
      const read = (pcm: Float32Array) => {
        if (!onPiece || !job.readers.has(read)) return;
        if (isCancelled?.()) return cancel();
        sent += pcm.length;
        try {
          onPiece(pcm);
        } catch (e) {
          release();
          reject(e);
        }
      };
      const release = () => {
        clearInterval(poll);
        signal?.removeEventListener("abort", cancel);
        job.readers.delete(read);
        if (!job.readers.size && this.pending.get(key) === job) {
          this.pending.delete(key);
          job.controller.abort();
        }
      };
      const cancel = () => {
        release();
        resolve(null);
      };
      // Phone calls still expose a cancellation predicate. Desktop streams abort synchronously.
      const poll = !signal && isCancelled ? setInterval(() => isCancelled() && cancel(), 25) : undefined;
      job.readers.add(read);
      signal?.addEventListener("abort", cancel, { once: true });
      job.audio.then(
        (pcm) => {
          if (sent < pcm.length) read(pcm.subarray(sent));
          release();
          resolve(pcm);
        },
        (e) => {
          release();
          reject(e);
        },
      );
      if (signal?.aborted) return cancel();
      if (onPiece) for (const pcm of job.pieces) read(pcm);
    });
  }
}
