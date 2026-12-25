/**
 * Logins saved in Argus itself (the owner's request, 2026-12-25: signing in without Proton Pass).
 *
 * `<data>/logins.json` holds, per login, its site addresses and username as plain text and its password and one-time
 * code key encrypted (AES-256-GCM) with one key for the file. That key is stored beside them wrapped by Windows
 * (DPAPI, this Windows account only), so a copy of the file is useless on another PC or account.
 *
 *  - Each secret is bound to the login's id, addresses and username (the cipher's associated data). Something that
 *    edits the file to point a login at another site gets a login that no longer opens, never a password filled there.
 *  - Nothing here returns a password except `view`, which only the filler (vault/index.ts) calls.
 *  - What it doesn't stop: a program running as the owner can ask Windows to unwrap the key, as it can with the
 *    passwords any browser saves.
 */
import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { Logger } from "../util/log.ts";
import { errMsg, shortId } from "../util/misc.ts";
import { psw } from "../util/psworker.ts";
import { itemSites, parseSiteUrl, registrableDomain } from "./domain.ts";
import type { PassLogin } from "./passcli.ts";
import { parseTotp, totpCode } from "./totp.ts";

/** Wraps the file's key for this Windows account. Tests use a stand-in. */
export interface KeyWrapper {
  /** A new random 32-byte key and its wrapped form. */
  create(): Promise<{ key: Buffer; wrapped: string }>;
  unwrap(wrapped: string): Promise<Buffer>;
}

/** Windows DPAPI. The key is made inside PowerShell, so it is never part of a script or a command line. */
export const dpapi: KeyWrapper = {
  async create() {
    const out = await psw.run(
      "Add-Type -AssemblyName System.Security; $k = New-Object byte[] 32; $r = [Security.Cryptography.RandomNumberGenerator]::Create(); $r.GetBytes($k); " +
        "$w = [Security.Cryptography.ProtectedData]::Protect($k, $null, 'CurrentUser'); [Convert]::ToBase64String($k) + ' ' + [Convert]::ToBase64String($w)",
      { timeoutMs: 20_000 },
    );
    const [k, wrapped] = out.trim().split(" ");
    const key = Buffer.from(k ?? "", "base64");
    if (key.length !== 32 || !wrapped) throw new Error("Windows didn't give back a key.");
    return { key, wrapped };
  },
  async unwrap(wrapped) {
    if (!/^[A-Za-z0-9+/=]{40,4000}$/.test(wrapped)) throw new Error("not a wrapped key");
    const out = await psw.run(
      `Add-Type -AssemblyName System.Security; [Convert]::ToBase64String([Security.Cryptography.ProtectedData]::Unprotect([Convert]::FromBase64String('${wrapped}'), $null, 'CurrentUser'))`,
      { timeoutMs: 20_000 },
    );
    const key = Buffer.from(out.trim(), "base64");
    if (key.length !== 32) throw new Error("Windows didn't give back the key.");
    return key;
  },
};

interface Stored {
  id: string;
  urls: string[];
  username: string;
  hasTotp: boolean;
  createdAt: number;
  updatedAt: number;
  /** iv.tag.data, base64. */
  box: string;
}
interface FileShape {
  v: 1;
  key: string;
  items: Stored[];
  /** Sites the owner said never to offer saving for. */
  never: string[];
}
interface Secret {
  password: string;
  totp?: string;
}

/** A saved login without its secrets. */
export type OwnLogin = Omit<Stored, "box"> & { sites: string[] };

/** A login with its password, and its current one-time code when asked. */
export type OwnSecretLogin = PassLogin & { totp(): string };

/** Said to the owner as it is. */
export class OwnLoginError extends Error {}

const MAX_LOGINS = 2000;
const UNREADABLE = "Argus can't read its saved logins (logins.json is damaged). Nothing was changed.";
const UNOPENABLE = "Windows can't open these saved logins. They were saved under another Windows account, or the file was changed. Save them again.";

const aad = (s: Pick<Stored, "id" | "urls" | "username">) => Buffer.from(JSON.stringify([s.id, s.urls, s.username]));

/** A saved address: https, no query or hash, no user name in it. A site that only does http can't be filled anyway. */
export function savedUrl(raw: string): string | null {
  const u = parseSiteUrl(raw);
  if (!u || u.username || u.password || !registrableDomain(u.hostname)) return null;
  return `https://${u.host}${u.pathname === "/" ? "" : u.pathname}`.slice(0, 500);
}

export class OwnLogins {
  private data: FileShape | null = null;
  private keyBuf: Buffer | null = null;
  private keying: Promise<Buffer> | null = null;
  private readonly file: string;

  constructor(
    private d: { dir: string; log: Logger; wrap?: KeyWrapper; now?: () => number },
  ) {
    this.file = path.join(d.dir, "logins.json");
  }

  private now(): number {
    return (this.d.now ?? Date.now)();
  }

  private parse(file: string): FileShape {
    const j = JSON.parse(fs.readFileSync(file, "utf8")) as FileShape;
    const ok = j?.v === 1 && typeof j.key === "string" && Array.isArray(j.items) && j.items.every((i) => i && typeof i.id === "string" && Array.isArray(i.urls) && i.urls.every((u) => typeof u === "string") && typeof i.username === "string" && typeof i.box === "string");
    if (!ok) throw new Error("not a logins file");
    return { ...j, never: Array.isArray(j.never) ? j.never.filter((s) => typeof s === "string") : [] };
  }

  private load(): FileShape {
    if (this.data) return this.data;
    const files = [this.file, `${this.file}.bak`].filter((f) => fs.existsSync(f));
    if (!files.length) return (this.data = { v: 1, key: "", items: [], never: [] });
    for (const f of files) {
      try {
        return (this.data = this.parse(f));
      } catch (e) {
        this.d.log.warn("saved logins not readable", { file: path.basename(f), err: errMsg(e) });
      }
    }
    // Never start a new file over one that can't be read.
    throw new OwnLoginError(UNREADABLE);
  }

  private write(next: FileShape): void {
    const tmp = `${this.file}.tmp`;
    fs.mkdirSync(this.d.dir, { recursive: true });
    const fd = fs.openSync(tmp, "w", 0o600);
    try {
      fs.writeSync(fd, JSON.stringify(next));
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    // The old file becomes .bak only when it is itself good (a damaged one must not replace the good copy).
    try {
      this.parse(this.file);
      fs.copyFileSync(this.file, `${this.file}.bak`);
    } catch {}
    fs.renameSync(tmp, this.file);
    this.data = next;
  }

  private async key(): Promise<Buffer> {
    if (this.keyBuf) return this.keyBuf;
    this.keying ??= (async () => {
      const wrap = this.d.wrap ?? dpapi;
      const f = this.load();
      if (!f.key) {
        const { key, wrapped } = await wrap.create();
        this.write({ ...this.load(), key: wrapped });
        return (this.keyBuf = key);
      }
      try {
        return (this.keyBuf = await wrap.unwrap(f.key));
      } catch (e) {
        this.d.log.warn("saved logins' key didn't open", { err: errMsg(e) });
        throw new OwnLoginError(UNOPENABLE);
      }
    })().finally(() => (this.keying = null));
    return this.keying;
  }

  private seal(key: Buffer, s: Pick<Stored, "id" | "urls" | "username">, secret: Secret): string {
    const iv = randomBytes(12);
    const c = createCipheriv("aes-256-gcm", key, iv);
    c.setAAD(aad(s));
    const data = Buffer.concat([c.update(JSON.stringify(secret), "utf8"), c.final()]);
    return [iv, c.getAuthTag(), data].map((b) => b.toString("base64")).join(".");
  }

  private open(key: Buffer, s: Stored): Secret {
    try {
      const [iv, tag, data] = s.box.split(".").map((x) => Buffer.from(x, "base64"));
      const c = createDecipheriv("aes-256-gcm", key, iv!, { authTagLength: 16 });
      c.setAAD(aad(s));
      c.setAuthTag(tag!);
      return JSON.parse(Buffer.concat([c.update(data!), c.final()]).toString("utf8")) as Secret;
    } catch {
      throw new OwnLoginError(UNOPENABLE);
    }
  }

  list(): OwnLogin[] {
    return this.load()
      .items.map(({ box: _box, ...s }) => ({ ...s, urls: [...s.urls], sites: itemSites(s.urls) }))
      .sort((a, b) => (a.sites[0] ?? "").localeCompare(b.sites[0] ?? "") || a.username.localeCompare(b.username));
  }

  /**
   * Add a login, or change the one with `id`. A password (or code key) left out keeps the stored one; `totp: ""` removes
   * it. Adding one that's already there (same site and username) updates it.
   */
  async save(p: { id?: string; url: string; username: string; password?: string; totp?: string }): Promise<OwnLogin> {
    const url = savedUrl(p.url);
    if (!url) throw new OwnLoginError("That isn't a website address. Use one like example.com or https://example.com/login.");
    const username = String(p.username ?? "").trim().slice(0, 200);
    if (!username) throw new OwnLoginError("Add the username or email for this login.");
    const password = String(p.password ?? "");
    if (password.length > 1000) throw new OwnLoginError("That password is too long.");
    const totp = p.totp === undefined ? undefined : p.totp.trim();
    if (totp && !parseTotp(totp)) throw new OwnLoginError("That isn't a one-time code key. Paste the setup key the site shows, or its otpauth:// link.");
    const key = await this.key();
    const f = this.load();
    const site = itemSites([url])[0];
    const old = p.id
      ? f.items.find((i) => i.id === p.id)
      : f.items.find((i) => itemSites(i.urls)[0] === site && i.username.toLowerCase() === username.toLowerCase());
    if (p.id && !old) throw new OwnLoginError("That login was removed.");
    const had = old && (!password || totp === undefined) ? this.open(key, old) : null;
    const secret: Secret = { password: password || had?.password || "" };
    if (!secret.password) throw new OwnLoginError("Add the password for this login.");
    const code = totp === undefined ? had?.totp : totp;
    if (code) secret.totp = code;
    const base = { id: old?.id ?? shortId("lg_"), urls: [url], username };
    const item: Stored = { ...base, hasTotp: !!code, createdAt: old?.createdAt ?? this.now(), updatedAt: this.now(), box: this.seal(key, base, secret) };
    const items = f.items.filter((i) => i.id !== item.id);
    if (items.length >= MAX_LOGINS) throw new OwnLoginError(`Argus keeps at most ${MAX_LOGINS} logins.`);
    this.write({ ...f, items: [...items, item], never: f.never.filter((s) => s !== site) });
    return this.list().find((l) => l.id === item.id)!;
  }

  remove(id: string): boolean {
    const f = this.load();
    const items = f.items.filter((i) => i.id !== id);
    if (items.length === f.items.length) return false;
    this.write({ ...f, items });
    // Removed means removed: the copy kept for a damaged file mustn't still hold it.
    fs.rmSync(`${this.file}.bak`, { force: true });
    return true;
  }

  never(site: string): boolean {
    return this.load().never.includes(site);
  }

  addNever(site: string): void {
    const f = this.load();
    if (!f.never.includes(site)) this.write({ ...f, never: [...f.never, site].slice(-500) });
  }

  /** Does this login already have this password? */
  async same(id: string, password: string): Promise<boolean> {
    const s = this.load().items.find((i) => i.id === id);
    return !!s && this.open(await this.key(), s).password === password;
  }

  /** The login with its password, for the filler. Call wipe() after. */
  async view(id: string): Promise<OwnSecretLogin> {
    const s = this.load().items.find((i) => i.id === id);
    if (!s) throw new OwnLoginError("That login was removed.");
    let secret: Secret | null = this.open(await this.key(), s);
    const login: OwnSecretLogin = {
      id: s.id,
      shareId: "",
      title: itemSites(s.urls)[0] ?? "",
      username: s.username,
      email: s.username.includes("@") ? s.username : "",
      urls: [...s.urls],
      hasTotp: !!secret.totp,
      password: secret.password,
      totp: () => {
        const t = secret?.totp ? parseTotp(secret.totp) : null;
        if (!t) throw new OwnLoginError("That login has no one-time code saved.");
        return totpCode(t, this.now());
      },
      wipe() {
        login.password = "";
        secret = null;
      },
    };
    return login;
  }
}
