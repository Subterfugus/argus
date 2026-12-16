/**
 * The owner's mail accounts and OAuth clients. Kept like the other keys: a plain file on this PC,
 * `<dataDir>/mail/accounts.json` (written to a temp file, flushed, then swapped in, with the old copy kept as
 * `.bak`), never in settings (which go to every device) and never in a log. Access tokens live only in memory and
 * are refreshed a minute before they expire; Microsoft's rotating refresh token is saved each time it changes.
 */
import fs from "node:fs";
import path from "node:path";
import type { FetchLike } from "./http.ts";
import { refreshTokens, signinError, type ClientConfig, type TokenSet } from "./oauth.ts";
import { MailError, type MailProviderKind } from "./types.ts";

export interface StoredAccount {
  id: string;
  provider: MailProviderKind;
  email: string;
  refreshToken: string;
  addedAt: number;
  /** Set when the refresh token stopped working (revoked, expired, password changed). */
  broken?: string;
}

interface FileShape {
  clients: Partial<Record<MailProviderKind, ClientConfig>>;
  accounts: StoredAccount[];
}

export const MAX_ACCOUNTS = 8;
const EARLY_MS = 60_000;

/** "abcd…wxyz" for a client id (enough to recognise it, not the whole thing). */
export const hint = (s: string) => (s.length > 12 ? `${s.slice(0, 6)}…${s.slice(-4)}` : "saved");

export class AccountStore {
  private data: FileShape = { clients: {}, accounts: [] };
  private access = new Map<string, { token: string; expiresAt: number }>();
  private refreshing = new Map<string, Promise<string>>();
  readonly file: string;
  onChange: () => void = () => {};

  constructor(
    dir: string,
    private fetchImpl: FetchLike = (u, i) => fetch(u, i),
    private now: () => number = Date.now,
  ) {
    this.file = path.join(dir, "accounts.json");
    this.data = this.read(this.file) ?? this.read(`${this.file}.bak`) ?? { clients: {}, accounts: [] };
  }

  private read(f: string): FileShape | null {
    try {
      const j = JSON.parse(fs.readFileSync(f, "utf8")) as FileShape;
      if (!j || typeof j !== "object" || !Array.isArray(j.accounts)) return null;
      return { clients: j.clients ?? {}, accounts: j.accounts.filter((a) => a && typeof a.id === "string" && typeof a.refreshToken === "string") };
    } catch {
      return null;
    }
  }

  private save(): void {
    fs.mkdirSync(path.dirname(this.file), { recursive: true });
    const tmp = `${this.file}.tmp`;
    const fd = fs.openSync(tmp, "w", 0o600);
    try {
      fs.writeSync(fd, JSON.stringify(this.data, null, 1));
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    try {
      if (fs.existsSync(this.file)) fs.copyFileSync(this.file, `${this.file}.bak`);
    } catch {}
    fs.renameSync(tmp, this.file);
    this.onChange();
  }

  client(kind: MailProviderKind): ClientConfig | undefined {
    const c = this.data.clients[kind];
    return c?.clientId ? c : undefined;
  }

  setClient(kind: MailProviderKind, c: ClientConfig | null): void {
    if (c) this.data.clients[kind] = { clientId: c.clientId.trim(), ...(c.clientSecret?.trim() ? { clientSecret: c.clientSecret.trim() } : {}) };
    else delete this.data.clients[kind];
    this.save();
  }

  list(): StoredAccount[] {
    return this.data.accounts.map((a) => ({ ...a }));
  }

  get(id: string): StoredAccount | undefined {
    return this.data.accounts.find((a) => a.id === id);
  }

  /** Add (or, for the same address, replace) an account after a sign-in. */
  add(kind: MailProviderKind, email: string, t: TokenSet): StoredAccount {
    if (!t.refreshToken) throw new MailError(kind === "google" ? "Google didn't give a refresh token. Remove Argus at myaccount.google.com → Security → Third-party access, then connect again." : "Microsoft didn't give a refresh token (offline_access is missing).");
    const addr = email.trim().toLowerCase();
    const existing = this.data.accounts.find((a) => a.provider === kind && a.email.toLowerCase() === addr);
    if (!existing && this.data.accounts.length >= MAX_ACCOUNTS) throw new MailError(`Up to ${MAX_ACCOUNTS} accounts can be connected.`);
    const acct: StoredAccount = existing ?? { id: `${kind === "google" ? "g" : "m"}_${this.now().toString(36)}`, provider: kind, email: addr, refreshToken: t.refreshToken, addedAt: this.now() };
    acct.refreshToken = t.refreshToken;
    delete acct.broken;
    if (!existing) this.data.accounts.push(acct);
    this.access.set(acct.id, { token: t.accessToken, expiresAt: t.expiresAt });
    this.save();
    return { ...acct };
  }

  remove(id: string): boolean {
    const n = this.data.accounts.length;
    this.data.accounts = this.data.accounts.filter((a) => a.id !== id);
    this.access.delete(id);
    if (this.data.accounts.length === n) return false;
    this.save();
    return true;
  }

  /** A working access token for the account (refreshing when it's near expiry, or `force`). Throws MailError. */
  token(id: string, force = false): Promise<string> {
    const acct = this.get(id);
    if (!acct) return Promise.reject(new MailError("That account isn't connected any more."));
    if (acct.broken) return Promise.reject(new MailError(`${acct.email} needs to be reconnected in Settings → Email & calendars (${acct.broken}).`, 401));
    const cur = this.access.get(id);
    if (!force && cur && cur.expiresAt - EARLY_MS > this.now()) return Promise.resolve(cur.token);
    const busy = this.refreshing.get(id);
    if (busy) return busy;
    const p = this.refresh(acct).finally(() => this.refreshing.delete(id));
    this.refreshing.set(id, p);
    return p;
  }

  private async refresh(acct: StoredAccount): Promise<string> {
    const c = this.client(acct.provider);
    if (!c) throw new MailError(`The ${acct.provider === "google" ? "Google" : "Microsoft"} client id was removed. Add it again in Settings → Email & calendars.`);
    let t: TokenSet;
    try {
      t = await refreshTokens(this.fetchImpl, acct.provider, c, acct.refreshToken, this.now());
    } catch (e) {
      const code = (e as Error).message;
      if (code === "invalid_grant" || code === "invalid_client" || code === "unauthorized_client") {
        acct.broken = code === "invalid_grant" ? "its sign-in expired or was revoked" : signinError(code);
        this.access.delete(acct.id);
        this.save();
        throw new MailError(`${acct.email} needs to be reconnected in Settings → Email & calendars (${acct.broken}).`, 401);
      }
      throw e instanceof MailError ? e : new MailError(code);
    }
    this.access.set(acct.id, { token: t.accessToken, expiresAt: t.expiresAt });
    if (t.refreshToken && t.refreshToken !== acct.refreshToken) {
      acct.refreshToken = t.refreshToken;
      this.save();
    }
    return t.accessToken;
  }
}
