import { promises as fs } from "node:fs";
import path from "node:path";
import type { Logger } from "../util/log.ts";

const TEMP_FILE = /^(?:\.|~\$)|\.(?:crdownload|download|partial|part|tmp|temp|opdownload|filepart|aria2)$/i;
const CHECK_MS = 5_000;

/** Only while a rule is listening. Baseline names once, then stat just new files. A rename from
 * a browser's temporary file counts. A file already there at startup never fires on its own. */
export class DownloadWatch {
  private known: Set<string> | null = null;
  private candidates = new Map<string, string>();
  private timer?: NodeJS.Timeout;
  private polling = false;
  private generation = 0;

  constructor(private readonly dir: string, private readonly done: (name: string) => void, private readonly log: Logger) {}

  start(): void {
    if (this.timer) return;
    void this.poll();
    this.timer = setInterval(() => void this.poll(), CHECK_MS);
    this.timer.unref();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
    this.generation++;
    this.known = null;
    this.candidates.clear();
  }

  async poll(): Promise<void> {
    if (this.polling) return;
    const generation = this.generation;
    this.polling = true;
    try {
      const entries = await fs.readdir(this.dir, { withFileTypes: true });
      if (generation !== this.generation) return;
      const names = new Set(entries.filter((f) => f.isFile() && !TEMP_FILE.test(f.name)).map((f) => f.name));
      if (!this.known) {
        this.known = names;
        return;
      }
      for (const name of this.known) if (!names.has(name)) this.known.delete(name);
      for (const name of this.candidates.keys()) if (!names.has(name)) this.candidates.delete(name);
      for (const name of names) {
        if (this.known.has(name)) continue;
        const stat = await fs.lstat(path.join(this.dir, name)).catch(() => null);
        if (generation !== this.generation) return;
        if (!stat?.isFile() || !stat.size) continue;
        const stamp = `${stat.size}:${stat.mtimeMs}`;
        if (stamp !== this.candidates.get(name)) {
          this.candidates.set(name, stamp);
          continue;
        }
        this.candidates.delete(name);
        this.known.add(name);
        this.done(name);
        if (generation !== this.generation) return;
      }
    } catch (e) {
      if (this.known) this.log.warn("Downloads folder unavailable", { error: String(e) });
      this.known = null;
      this.candidates.clear();
    } finally {
      this.polling = false;
    }
  }
}
