/**
 * "Your brain stopped working" notices (a Claude or Codex sign-in lapsed, or every account is over its limit).
 * Each cause is announced once; it can be announced again only after it cleared (a turn worked again, or the
 * account signed back in). Kept in memory: after a core restart a cause that still holds is announced once more.
 */
import type { BrainNotice } from "./types.ts";

export class BrainNotices {
  private sent = new Set<string>();

  constructor(private out: (n: BrainNotice) => void = () => {}) {}

  raise(n: BrainNotice): void {
    if (this.sent.has(n.key)) return;
    this.sent.add(n.key);
    try {
      this.out(n);
    } catch {}
  }

  /** The cause is gone (exact key, or every key starting with `prefix:`). */
  clear(key: string): void {
    for (const k of [...this.sent]) if (k === key || k.startsWith(`${key}:`)) this.sent.delete(k);
  }

  has(key: string): boolean {
    return this.sent.has(key);
  }
}
