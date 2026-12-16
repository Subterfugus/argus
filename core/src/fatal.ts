/**
 * Startup failures that restarting can't fix (a damaged or newer database, ...). main.ts prints one stdout line
 * `JARVIS_CORE_FATAL <kind> <reason>` and exits 3; the desktop's supervisor stops retrying after a few identical ones
 * and shows the reason (core_proc.rs), with "Restore newest backup" for a damaged database.
 */
export type FatalKind = "db-damaged" | "db-newer" | "startup";

export const FATAL_EXIT_CODE = 3;

export class FatalError extends Error {
  constructor(
    readonly kind: FatalKind,
    message: string,
  ) {
    super(message);
    this.name = "FatalError";
  }
}

/** The stdout line the supervisor reads: one line, no control characters, at most ~400 chars of reason. */
export function fatalLine(kind: FatalKind, reason: string): string {
  const one = reason.replace(/[\r\n\t\u0000-\u001f]+/g, " ").replace(/\s+/g, " ").trim().slice(0, 400);
  return `JARVIS_CORE_FATAL ${kind} ${one || "Argus core couldn't start."}`;
}

/** SQLite errors that mean the file itself is unusable (not a database, malformed, corrupt). */
export function isDamagedDbError(e: unknown): boolean {
  const msg = e instanceof Error ? `${e.message} ${(e as { code?: string; errstr?: string }).errstr ?? ""}` : String(e);
  return /file is not a database|malformed|corrupt|SQLITE_NOTADB|SQLITE_CORRUPT|database disk image/i.test(msg);
}
