/**
 * Proton Pass through Proton's own command line, `pass-cli` (https://protonpass.github.io/pass-cli/).
 *
 * Commands used (all with --output json where they print data):
 *   pass-cli --version
 *   pass-cli info --output json                       → signed in as whom, whether the session has a lock
 *   pass-cli item list --vault-name <V> --filter-type login --filter-state active --output json
 *                                                      → { items: [{ id, share_id, title, modify_time, … }] } (no secrets)
 *   pass-cli item view --share-id <S> --item-id <I> --output json
 *                                                      → { item: { content: { title, content: { Login: { username,
 *                                                         email, password, urls, totp_uri } } } } }
 *   pass-cli item view --share-id <S> --item-id <I> --field username|email|urls
 *                                                      → one plain field (the list of sites and accounts: no password)
 *   pass-cli item totp --share-id <S> --item-id <I> --output json → { "totp": "123456", … }
 *   pass-cli session lock / pass-cli logout [--force]
 * Every item read carries PROTON_PASS_AGENT_REASON (what and where), which Proton's agent sessions require and log.
 *
 * Argus only ever names ONE vault (Settings.vault.vaultName, "Argus" by default): `item list --vault-name` finds it
 * without listing the others, and an item is read only by the share id that list gave. No other vault is listed or read.
 *
 * Spawned directly (no shell), hidden, one command at a time, with a timeout. stdout of a secret read is kept as a
 * Buffer, parsed once and zeroed; nothing from stdout is ever logged or put in an error. stderr (Proton's error text)
 * is reduced to its first line before anyone sees it.
 *
 * Tests and development point it at a stand-in with JARVIS_PASS_CLI (an .exe, or a .mjs/.js run with this Node).
 */
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { Logger } from "../util/log.ts";

export type PassErrorKind = "not-installed" | "signed-out" | "locked" | "keyring" | "vault-missing" | "not-found" | "timeout" | "failed";

export class PassError extends Error {
  constructor(
    readonly kind: PassErrorKind,
    message: string,
  ) {
    super(message);
    this.name = "PassError";
  }
}

/** One login in the vault as `item list` gives it (no secrets in it). */
export interface PassItemSummary {
  id: string;
  shareId: string;
  title: string;
  modified: string;
}

/** What `item view` gives for a login. `password` is the secret: use it at once, then call wipe(). */
export interface PassLogin {
  id: string;
  shareId: string;
  title: string;
  username: string;
  email: string;
  urls: string[];
  hasTotp: boolean;
  password: string;
  /** Drop the password (and the TOTP URI it never kept) from this object. */
  wipe(): void;
}

export interface PassInfo {
  email?: string;
  username?: string;
  tokenName?: string;
  sessionHasLock: boolean;
}

export interface PassCliOpts {
  log: Logger;
  /** The command to run: an exe, or [node, script] (tests); null = not installed. Default: JARVIS_PASS_CLI, then where
   *  Proton's installer puts it, then PATH. */
  command?: string[] | null;
  /** Per-command time limit (default 25 s; `--version` 10 s). Tests give the stand-in node script longer. */
  timeoutMs?: number;
}

/** Where Proton's install.ps1 puts it (it doesn't add it to PATH). */
export function defaultInstallPath(): string {
  const local = process.env.LOCALAPPDATA || path.join(os.homedir(), "AppData", "Local");
  return path.join(local, "Programs", "ProtonPass", "pass-cli.exe");
}

function onPath(name: string): string | null {
  for (const dir of (process.env.PATH ?? "").split(path.delimiter)) {
    if (!dir) continue;
    const p = path.join(dir.replace(/^"|"$/g, ""), name);
    try {
      if (fs.statSync(p).isFile()) return p;
    } catch {}
  }
  return null;
}

/** The command for pass-cli, or null when it isn't installed. */
export function locatePassCli(): string[] | null {
  const env = process.env.JARVIS_PASS_CLI?.trim();
  if (env) return /\.(m?js|ts)$/i.test(env) ? [process.execPath, ...(env.endsWith(".ts") ? ["--experimental-transform-types", "--no-warnings"] : []), env] : [env];
  const installed = defaultInstallPath();
  if (fs.existsSync(installed)) return [installed];
  const found = onPath(process.platform === "win32" ? "pass-cli.exe" : "pass-cli");
  return found ? [found] : null;
}

/** Proton's error text, first line only, without "Error:" and never longer than a sentence. */
function firstLine(stderr: string): string {
  const line = stderr
    .split(/\r?\n/)
    .map((l) => l.trim())
    .find((l) => l && !/^caused by:?$/i.test(l));
  return (line ?? "").replace(/^error:\s*/i, "").slice(0, 200);
}

/** What kind of failure Proton's error text is. */
export function classify(stderr: string, code: number | null): PassErrorKind {
  const t = stderr.toLowerCase();
  if (/keyring|encryption key|credential manager|nostorageaccess/.test(t)) return "keyring";
  if (/requires an authenticated client|log ?in again|not logged in|logged out|no session|session (has been )?invalidated|session expired/.test(t)) return "signed-out";
  if (/session is locked|locked session|unlock the session|session locked|\blocked\b/.test(t)) return "locked";
  if (/error finding vault|vault not found|no vault|could not find vault/.test(t)) return "vault-missing";
  if (/item not found|error retrieving item|could not find item|not found/.test(t)) return "not-found";
  return code === null ? "timeout" : "failed";
}

const SAY: Record<PassErrorKind, string> = {
  "not-installed": "Proton Pass's command line (pass-cli) isn't installed. Install it in Settings → Passwords.",
  "signed-out": "Proton Pass isn't signed in on this PC. Sign in from Settings → Passwords.",
  locked: "Proton Pass is locked. Unlock it from Settings → Passwords.",
  keyring: "Proton Pass's saved sign-in on this PC can't be read (a Windows Credential Manager problem). Sign in again from Settings → Passwords; Argus clears the old one first.",
  "vault-missing": "There's no Proton Pass vault with that name. Make one in Proton Pass and put the logins Argus may use in it.",
  "not-found": "That login isn't in the vault any more.",
  timeout: "Proton Pass didn't answer in time.",
  failed: "Proton Pass couldn't do that.",
};

/** A PassError with words for the user (Proton's own first line added when it says more). */
function passError(kind: PassErrorKind, stderr: string): PassError {
  const detail = kind === "failed" || kind === "timeout" ? firstLine(stderr) : "";
  return new PassError(kind, detail ? `${SAY[kind]} (${detail})` : SAY[kind]);
}

interface Raw {
  code: number | null;
  stdout: Buffer;
  stderr: string;
}

const str = (v: unknown): string => (typeof v === "string" ? v : "");
const PLAIN_FIELDS: ReadonlySet<string> = new Set(["username", "email", "urls"]);

export class PassCli {
  private chain: Promise<unknown> = Promise.resolve();

  constructor(private o: PassCliOpts) {}

  /** The command line it would run, or null when pass-cli isn't installed. */
  command(): string[] | null {
    return this.o.command !== undefined ? this.o.command : locatePassCli();
  }

  installed(): boolean {
    return !!this.command();
  }

  /** One command at a time (the CLI keeps one session store). */
  private serial<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.chain.then(fn, fn);
    this.chain = next.catch(() => {});
    return next;
  }

  private exec(args: string[], opts: { reason?: string; timeoutMs?: number } = {}): Promise<Raw> {
    const cmd = this.command();
    if (!cmd) return Promise.reject(new PassError("not-installed", SAY["not-installed"]));
    return this.serial(
      () =>
        new Promise<Raw>((resolve) => {
          const env: NodeJS.ProcessEnv = { ...process.env, NO_COLOR: "1" };
          // Never inherit a token or an extra password from Argus's own environment.
          delete env.PROTON_PASS_PERSONAL_ACCESS_TOKEN;
          delete env.PROTON_PASS_EXTRA_PASSWORD;
          delete env.PROTON_PASS_EXTRA_PASSWORD_FILE;
          if (opts.reason) env.PROTON_PASS_AGENT_REASON = opts.reason.replace(/\s+/g, " ").trim().slice(0, 300);
          else delete env.PROTON_PASS_AGENT_REASON;
          let child;
          try {
            child = spawn(cmd[0]!, [...cmd.slice(1), ...args], { windowsHide: true, shell: false, stdio: ["ignore", "pipe", "pipe"], env });
          } catch (e) {
            resolve({ code: -1, stdout: Buffer.alloc(0), stderr: e instanceof Error ? e.message : String(e) });
            return;
          }
          const chunks: Buffer[] = [];
          let size = 0;
          let err = "";
          let done = false;
          const finish = (code: number | null) => {
            if (done) return;
            done = true;
            clearTimeout(timer);
            const stdout = Buffer.concat(chunks, size);
            for (const c of chunks) c.fill(0);
            chunks.length = 0;
            resolve({ code, stdout, stderr: err });
          };
          const timer = setTimeout(() => {
            try {
              child.kill();
            } catch {}
            finish(null);
          }, opts.timeoutMs ?? this.o.timeoutMs ?? 25_000);
          child.stdout!.on("data", (d: Buffer) => {
            if (size > 8 * 1024 * 1024) return;
            chunks.push(d);
            size += d.length;
          });
          child.stderr!.setEncoding("utf8");
          child.stderr!.on("data", (d: string) => {
            if (err.length < 16_384) err += d;
          });
          child.on("error", (e) => {
            err += e.message;
            finish(-1);
          });
          child.on("close", (code) => finish(code));
        }),
    );
  }

  /** Run and parse JSON stdout; the Buffer is zeroed once parsed. A failure throws a PassError (no stdout in it). */
  private async json(args: string[], opts: { reason?: string; timeoutMs?: number } = {}): Promise<unknown> {
    const r = await this.exec(args, opts);
    try {
      if (r.code === -1 && /ENOENT/.test(r.stderr)) throw new PassError("not-installed", SAY["not-installed"]);
      if (r.code !== 0) {
        const kind = r.code === null ? "timeout" : classify(r.stderr, r.code);
        this.o.log.info("pass-cli failed", { cmd: args.slice(0, 2).join(" "), kind, code: r.code });
        throw passError(kind, r.stderr);
      }
      try {
        return JSON.parse(r.stdout.toString("utf8"));
      } catch {
        throw new PassError("failed", "Proton Pass gave an answer Argus couldn't read.");
      }
    } finally {
      r.stdout.fill(0);
    }
  }

  async version(): Promise<string> {
    const r = await this.exec(["--version"], { timeoutMs: this.o.timeoutMs ?? 10_000 });
    if (r.code === -1 && /ENOENT/.test(r.stderr)) throw new PassError("not-installed", SAY["not-installed"]);
    const out = r.stdout.toString("utf8").trim();
    if (r.code !== 0) throw passError("failed", r.stderr);
    return out.replace(/^pass-cli\s*/i, "").slice(0, 40);
  }

  async info(): Promise<PassInfo> {
    const j = (await this.json(["info", "--output", "json"])) as Record<string, unknown>;
    return {
      ...(str(j.email) ? { email: str(j.email) } : {}),
      ...(str(j.username) ? { username: str(j.username) } : {}),
      ...(str(j.personal_access_token_name) ? { tokenName: str(j.personal_access_token_name) } : {}),
      sessionHasLock: j.session_has_lock === true,
    };
  }

  /** The logins in the one named vault (active ones), without secrets. */
  async listLogins(vaultName: string): Promise<PassItemSummary[]> {
    const j = (await this.json(["item", "list", "--vault-name", vaultName, "--filter-type", "login", "--filter-state", "active", "--output", "json"])) as { items?: unknown };
    const items = Array.isArray(j?.items) ? j.items : [];
    const out: PassItemSummary[] = [];
    for (const it of items as Record<string, unknown>[]) {
      if (!it || typeof it !== "object") continue;
      // Older outputs carry the whole item; only a login counts.
      const type = str(it.item_type) || (it.content && typeof it.content === "object" && (it.content as { content?: object }).content && "Login" in ((it.content as { content: object }).content ?? {}) ? "login" : "");
      if (type && type !== "login") continue;
      const state = str(it.state);
      if (state && !/^active$/i.test(state)) continue;
      const id = str(it.id);
      const shareId = str(it.share_id);
      if (!id || !shareId) continue;
      const title = str(it.title) || str((it.content as { title?: unknown } | undefined)?.title);
      out.push({ id, shareId, title: title.slice(0, 120), modified: str(it.modify_time) });
    }
    return out;
  }

  /**
   * One plain field of a login, for the list of which sites and accounts the vault has: never a password or a code
   * (only these three names can be asked for). Null when the login has no such field.
   */
  async field(shareId: string, itemId: string, name: "username" | "email" | "urls", reason: string): Promise<string | null> {
    if (!PLAIN_FIELDS.has(name)) throw new PassError("failed", "Argus only reads usernames, emails and web addresses for the list.");
    const r = await this.exec(["item", "view", "--share-id", shareId, "--item-id", itemId, "--field", name], { reason });
    try {
      if (r.code === -1 && /ENOENT/.test(r.stderr)) throw new PassError("not-installed", SAY["not-installed"]);
      if (r.code !== 0) {
        if (/field does not exist/i.test(r.stderr)) return null;
        throw passError(r.code === null ? "timeout" : classify(r.stderr, r.code), r.stderr);
      }
      return r.stdout.toString("utf8").trim().slice(0, 4000) || null;
    } finally {
      r.stdout.fill(0);
    }
  }

  /** One login with its password. The caller fills it and then calls wipe(). */
  async viewLogin(shareId: string, itemId: string, reason: string): Promise<PassLogin> {
    const j = (await this.json(["item", "view", "--share-id", shareId, "--item-id", itemId, "--output", "json"], { reason })) as Record<string, unknown>;
    const item = (j.item && typeof j.item === "object" ? j.item : j) as Record<string, unknown>;
    const data = (item.content ?? {}) as Record<string, unknown>;
    const content = (data.content ?? {}) as Record<string, unknown>;
    const login = (content.Login ?? content.login) as Record<string, unknown> | undefined;
    if (!login || typeof login !== "object") throw new PassError("not-found", "That item isn't a login.");
    if (str(item.share_id) && str(item.share_id) !== shareId) throw new PassError("not-found", "Proton Pass gave back an item from another vault; Argus didn't use it.");
    const extra = Array.isArray(data.extra_fields) ? (data.extra_fields as { content?: Record<string, unknown> }[]) : [];
    const res: PassLogin = {
      id: str(item.id) || itemId,
      shareId,
      title: str(data.title).slice(0, 120),
      username: str(login.username).slice(0, 200),
      email: str(login.email).slice(0, 200),
      urls: (Array.isArray(login.urls) ? login.urls : []).filter((u): u is string => typeof u === "string").slice(0, 30),
      hasTotp: !!str(login.totp_uri) || extra.some((f) => f?.content && typeof f.content === "object" && "Totp" in f.content && !!str(f.content.Totp)),
      password: str(login.password),
      wipe() {
        this.password = "";
      },
    };
    // The parsed tree held the secrets too: cut them out so nothing keeps them past this call.
    login.password = "";
    login.totp_uri = "";
    for (const f of extra) if (f?.content && typeof f.content === "object") for (const k of Object.keys(f.content)) f.content[k] = "";
    return res;
  }

  /** The login's current one-time code (its own TOTP field first). */
  async totp(shareId: string, itemId: string, reason: string): Promise<string> {
    const j = (await this.json(["item", "totp", "--share-id", shareId, "--item-id", itemId, "--output", "json"], { reason })) as Record<string, unknown>;
    const pick = (v: unknown) => (typeof v === "string" && /^\d{6,10}$/.test(v.trim()) ? v.trim() : "");
    let code = pick(j.totp);
    if (!code) for (const v of Object.values(j)) if ((code = pick(v))) break;
    for (const k of Object.keys(j)) j[k] = "";
    if (!code) throw new PassError("not-found", "That login has no one-time code saved in Proton Pass.");
    return code;
  }

  /** Lock with the CLI's own session lock (the owner set a lock code) or, without one, sign Proton Pass out on this PC. */
  async lock(hasLock: boolean): Promise<"locked" | "signed-out"> {
    if (hasLock) {
      const r = await this.exec(["session", "lock"], { timeoutMs: 20_000 });
      if (r.code === 0) return "locked";
      this.o.log.info("pass-cli session lock failed; signing out instead", { kind: classify(r.stderr, r.code) });
    }
    await this.logout(false);
    return "signed-out";
  }

  async logout(force: boolean): Promise<void> {
    const r = await this.exec(force ? ["logout", "--force"] : ["logout"], { timeoutMs: 20_000 });
    if (r.code === 0) return;
    if (!force) {
      // A remote logout that failed (offline): clear this PC's copy anyway.
      const f = await this.exec(["logout", "--force"], { timeoutMs: 20_000 });
      if (f.code === 0) return;
      throw passError(classify(f.stderr, f.code), f.stderr);
    }
    throw passError(classify(r.stderr, r.code), r.stderr);
  }
}
