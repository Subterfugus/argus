/**
 * Authentication: the local token (desktop UI + Tauri audio sockets), one-time pairing codes and
 * long-lived per-device tokens for phones. Device tokens are stored only as SHA-256 hashes.
 */
import fs from "node:fs";
import path from "node:path";
import { createHash, randomBytes, randomInt, timingSafeEqual } from "node:crypto";
import type { DeviceInfo, PairedDevice } from "@jarvis/protocol";
import type { Db } from "./db.ts";

/** No 0/O/1/I/L to keep manual entry unambiguous. */
export const PAIR_ALPHABET = "ABCDEFGHJKMNPQRSTUVWXYZ23456789";
export const PAIR_CODE_LENGTH = 6;
export const PAIR_TTL_MS = 10 * 60_000;
const MAX_FAILED_ATTEMPTS = 5;
const SOURCE_WINDOW_MS = 10 * 60_000;
const SOURCE_LOCK_MS = 5 * 60_000;
/** Misses from all sources in SOURCE_WINDOW_MS beyond which every source gets one miss per lockout, not five. */
const GLOBAL_MAX_FAILURES = 40;
/** Bounds on what a flood of guesses can make core remember. */
const MAX_TRACKED_SOURCES = 10_000;

const sha256 = (s: string) => createHash("sha256").update(s).digest("hex");

function safeEqual(a: string, b: string): boolean {
  const ab = Buffer.from(a);
  const bb = Buffer.from(b);
  if (ab.length !== bb.length) return false;
  return timingSafeEqual(ab, bb);
}

export function loadOrCreateLocalToken(dataDir: string): string {
  const file = path.join(dataDir, "local-token");
  try {
    const t = fs.readFileSync(file, "utf8").trim();
    if (t.length >= 32) return t;
  } catch {}
  const token = randomBytes(32).toString("hex");
  fs.mkdirSync(dataDir, { recursive: true });
  fs.writeFileSync(file, token, { encoding: "utf8", mode: 0o600 });
  return token;
}

export function generatePairCode(): string {
  let s = "";
  for (let i = 0; i < PAIR_CODE_LENGTH; i++) s += PAIR_ALPHABET[randomInt(PAIR_ALPHABET.length)];
  return s;
}

/** Normalize user-typed codes: case-insensitive, ignores spaces and dashes. */
export function normalizePairCode(input: string): string {
  return String(input ?? "")
    .toUpperCase()
    .replace(/[\s-]/g, "");
}

export type AuthResult = { kind: "local" } | { kind: "device"; deviceId: string } | null;

interface PendingCode {
  code: string;
  expiresAt: number;
  failures: number;
}

export class AuthStore {
  private codes: PendingCode[] = [];
  /** Failed guesses per source address (IP): each source is throttled on its own. */
  private bySource = new Map<string, { failures: number; lockedUntil: number; windowStart: number }>();
  /** Recent misses from every source: past GLOBAL_MAX_FAILURES, guessing slows down for everyone (see pair). */
  private globalFailures: number[] = [];

  constructor(
    private db: Db,
    readonly localToken: string,
    private now: () => number = Date.now,
  ) {}

  /** Creates a fresh one-time pairing code (older unexpired codes stay valid until expiry, max 3). */
  createPairCode(): { code: string; expiresAt: number } {
    this.prune();
    // A fresh QR at the PC starts a fresh count.
    this.globalFailures = [];
    const pc: PendingCode = { code: generatePairCode(), expiresAt: this.now() + PAIR_TTL_MS, failures: 0 };
    this.codes.push(pc);
    if (this.codes.length > 3) this.codes.shift();
    return { code: pc.code, expiresAt: pc.expiresAt };
  }

  private prune(): void {
    const t = this.now();
    this.codes = this.codes.filter((c) => c.expiresAt > t);
    for (const [k, v] of this.bySource) if (v.lockedUntil < t && t - v.windowStart > SOURCE_WINDOW_MS) this.bySource.delete(k);
  }

  /**
   * Exchange a pairing code for a long-lived device token. Throws with a user-presentable message.
   * Codes are single use. Brute force is throttled per source (5 misses → 5 min lockout for that source). Many
   * sources guessing together (over GLOBAL_MAX_FAILURES misses in the window) slow everyone down instead of
   * locking pairing: each source is then locked after a single miss. A correct code from a source that isn't
   * locked always pairs, so a stranger on the network can't stop the owner pairing a phone, and a wrong guess
   * never consumes or invalidates anyone else's valid code. (6 characters of 31: ~887 million codes, 3 live at
   * most, each for 10 minutes.)
   */
  pair(code: string, device: DeviceInfo, source = "unknown"): { token: string } {
    const t = this.now();
    this.prune();
    const src = this.bySource.get(source) ?? { failures: 0, lockedUntil: 0, windowStart: t };
    if (t < src.lockedUntil) throw new Error("Too many attempts. Try again in a few minutes.");
    const norm = normalizePairCode(code);
    const idx = this.codes.findIndex((c) => safeEqual(c.code, norm));
    if (idx < 0) {
      if (t - src.windowStart > SOURCE_WINDOW_MS) Object.assign(src, { failures: 0, windowStart: t });
      src.failures++;
      this.globalFailures = this.globalFailures.filter((x) => t - x < SOURCE_WINDOW_MS);
      this.globalFailures.push(t);
      if (this.globalFailures.length > GLOBAL_MAX_FAILURES * 25) this.globalFailures.splice(0, this.globalFailures.length - GLOBAL_MAX_FAILURES * 25);
      const busy = this.globalFailures.length >= GLOBAL_MAX_FAILURES;
      if (src.failures >= (busy ? 1 : MAX_FAILED_ATTEMPTS)) src.lockedUntil = t + SOURCE_LOCK_MS;
      if (!this.bySource.has(source) && this.bySource.size >= MAX_TRACKED_SOURCES) this.bySource.delete(this.bySource.keys().next().value!);
      this.bySource.set(source, src);
      throw new Error("Invalid or expired pairing code.");
    }
    this.codes.splice(idx, 1);
    this.bySource.delete(source);
    if (!device || typeof device.id !== "string" || !device.id || device.id.length > 100) throw new Error("Invalid device info.");
    const token = randomBytes(32).toString("base64url");
    this.db.run(
      `INSERT INTO devices(id, name, kind, app_version, token_hash, paired_at, last_seen_at)
       VALUES(?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET name=excluded.name, kind=excluded.kind, app_version=excluded.app_version,
         token_hash=excluded.token_hash, paired_at=excluded.paired_at, last_seen_at=excluded.last_seen_at`,
      device.id,
      String(device.name ?? (device.kind === "pc" ? "PC" : "Phone")).slice(0, 80),
      device.kind === "desktop" || device.kind === "pc" ? device.kind : "android",
      String(device.appVersion ?? "").slice(0, 40),
      sha256(token),
      t,
      t,
    );
    return { token };
  }

  /** Verify a hello token. Local token is only accepted on the loopback server (caller decides). */
  verify(token: string, opts: { allowLocal: boolean }): AuthResult {
    if (typeof token !== "string" || !token) return null;
    if (opts.allowLocal && safeEqual(token, this.localToken)) return { kind: "local" };
    const row = this.db.get<{ id: string }>("SELECT id FROM devices WHERE token_hash = ?", sha256(token));
    if (!row) return null;
    return { kind: "device", deviceId: row.id };
  }

  /** What a device was paired as. A connection can't change it: a paired PC never becomes a phone (Settings.trustPhone). */
  pairedKind(id: string): string | undefined {
    return this.db.get<{ kind: string }>("SELECT kind FROM devices WHERE id = ?", id)?.kind;
  }

  touchDevice(id: string, info?: Partial<DeviceInfo>): void {
    if (info?.name) this.db.run("UPDATE devices SET last_seen_at = ?, name = ?, app_version = COALESCE(?, app_version) WHERE id = ?", this.now(), String(info.name).slice(0, 80), info.appVersion ? String(info.appVersion).slice(0, 40) : null, id);
    else this.db.run("UPDATE devices SET last_seen_at = ? WHERE id = ?", this.now(), id);
  }

  listDevices(online: (id: string) => boolean): PairedDevice[] {
    return this.db
      .all<{ id: string; name: string; kind: string; app_version: string; paired_at: number; last_seen_at: number | null }>(
        "SELECT id, name, kind, app_version, paired_at, last_seen_at FROM devices ORDER BY paired_at DESC",
      )
      .map((r) => ({
        id: r.id,
        name: r.name,
        kind: r.kind as PairedDevice["kind"],
        appVersion: r.app_version,
        pairedAt: Number(r.paired_at),
        lastSeenAt: r.last_seen_at == null ? undefined : Number(r.last_seen_at),
        online: online(r.id),
      }));
  }

  revoke(id: string): boolean {
    return this.db.run("DELETE FROM devices WHERE id = ?", id).changes > 0;
  }
}
