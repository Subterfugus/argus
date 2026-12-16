/**
 * clientTurnId for chat.send. Core runs a chat.send only once per clientTurnId, so a resend after a
 * dropped connection (the message may already have reached core) never saves the message twice.
 *
 * One TurnIds per send site: `next(key)` returns the id for this send, reusing the previous one while
 * the same message (same `key`) is being retried; `done()` after it went through so the next message
 * gets a fresh id.
 */
export class TurnIds {
  private last: { key: string; id: string } | null = null;

  next(key: string): string {
    if (this.last?.key === key) return this.last.id;
    const id = newTurnId();
    this.last = { key, id };
    return id;
  }

  done(): void {
    this.last = null;
  }
}

/** A fresh id core accepts (8–64 of A–Z, a–z, 0–9, _ and -). */
export function newTurnId(): string {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") return `d_${crypto.randomUUID()}`;
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  return `d_${Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("")}`;
}
