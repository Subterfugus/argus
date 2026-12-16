/**
 * Signing in to Google and Microsoft from a desktop app: the authorization-code flow with PKCE and a loopback
 * redirect (a one-shot HTTP listener on 127.0.0.1, a random port, only while a sign-in is open), and for
 * Microsoft the device-code flow as a fallback. Token refresh is here too. The client ids are the owner's own
 * (Settings → Email & calendars); nothing here is built in.
 */
import crypto from "node:crypto";
import http from "node:http";
import type { AddressInfo } from "node:net";
import type { FetchLike } from "./http.ts";
import { MailError, type MailProviderKind } from "./types.ts";

export const GOOGLE = {
  auth: "https://accounts.google.com/o/oauth2/v2/auth",
  token: "https://oauth2.googleapis.com/token",
  scopes: ["openid", "email", "https://www.googleapis.com/auth/gmail.modify", "https://www.googleapis.com/auth/gmail.send", "https://www.googleapis.com/auth/calendar"],
};

/** `common`: personal Outlook.com / Hotmail / Live accounts and work or school accounts alike. */
export const MICROSOFT = {
  auth: "https://login.microsoftonline.com/common/oauth2/v2.0/authorize",
  token: "https://login.microsoftonline.com/common/oauth2/v2.0/token",
  device: "https://login.microsoftonline.com/common/oauth2/v2.0/devicecode",
  scopes: ["offline_access", "openid", "email", "User.Read", "Mail.ReadWrite", "Mail.Send", "Calendars.ReadWrite"],
};

/** How long a browser sign-in waits for the redirect. */
export const SIGNIN_TIMEOUT_MS = 5 * 60_000;
/** Ports the core itself uses: never listen on them. */
const RESERVED_PORTS = new Set([7717, 7718]);

export interface ClientConfig {
  clientId: string;
  /** Google desktop clients come with one (it isn't really secret, but the token endpoint wants it). */
  clientSecret?: string;
}

export interface TokenSet {
  accessToken: string;
  refreshToken?: string;
  /** Epoch ms. */
  expiresAt: number;
  idToken?: string;
  scope?: string;
}

const b64url = (b: Buffer) => b.toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");

export function pkcePair(): { verifier: string; challenge: string } {
  const verifier = b64url(crypto.randomBytes(32));
  const challenge = b64url(crypto.createHash("sha256").update(verifier).digest());
  return { verifier, challenge };
}

export function authUrl(kind: MailProviderKind, c: ClientConfig, redirectUri: string, state: string, challenge: string, loginHint?: string): string {
  const base = kind === "google" ? GOOGLE : MICROSOFT;
  const q = new URLSearchParams({
    client_id: c.clientId,
    redirect_uri: redirectUri,
    response_type: "code",
    scope: base.scopes.join(" "),
    state,
    code_challenge: challenge,
    code_challenge_method: "S256",
  });
  // Google only hands out a refresh token with offline access and (again) on consent.
  if (kind === "google") {
    q.set("access_type", "offline");
    q.set("prompt", "consent");
  } else q.set("prompt", "select_account");
  if (loginHint) q.set("login_hint", loginHint);
  return `${base.auth}?${q.toString()}`;
}

function tokenSet(j: any, now: number): TokenSet {
  if (!j || typeof j.access_token !== "string") throw new MailError("The sign-in didn't return a token.");
  return {
    accessToken: j.access_token,
    ...(typeof j.refresh_token === "string" ? { refreshToken: j.refresh_token } : {}),
    expiresAt: now + Math.max(60, Number(j.expires_in) || 3600) * 1000,
    ...(typeof j.id_token === "string" ? { idToken: j.id_token } : {}),
    ...(typeof j.scope === "string" ? { scope: j.scope } : {}),
  };
}

/** POST a form to a token endpoint. OAuth errors come back as MailError with `.message` = the error code. */
export async function postForm(f: FetchLike, url: string, form: Record<string, string>): Promise<any> {
  let res: Response;
  try {
    res = await f(url, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded", accept: "application/json" }, body: new URLSearchParams(form).toString(), signal: AbortSignal.timeout(20_000) });
  } catch {
    throw new MailError("Couldn't reach the sign-in service. Check the internet connection.");
  }
  const text = await res.text();
  let j: any = null;
  try {
    j = JSON.parse(text);
  } catch {}
  if (!res.ok) throw new MailError(typeof j?.error === "string" ? j.error : `sign-in error ${res.status}`, res.status);
  return j;
}

export async function exchangeCode(f: FetchLike, kind: MailProviderKind, c: ClientConfig, code: string, verifier: string, redirectUri: string, now = Date.now()): Promise<TokenSet> {
  const form: Record<string, string> = { grant_type: "authorization_code", code, client_id: c.clientId, redirect_uri: redirectUri, code_verifier: verifier };
  if (kind === "google" && c.clientSecret) form.client_secret = c.clientSecret;
  if (kind === "microsoft") form.scope = MICROSOFT.scopes.join(" ");
  return tokenSet(await postForm(f, kind === "google" ? GOOGLE.token : MICROSOFT.token, form), now);
}

/** A new access token. Microsoft also rotates the refresh token (keep the new one). Throws MailError "invalid_grant"
 *  when the sign-in was revoked or expired (the account must be reconnected). */
export async function refreshTokens(f: FetchLike, kind: MailProviderKind, c: ClientConfig, refreshToken: string, now = Date.now()): Promise<TokenSet> {
  const form: Record<string, string> = { grant_type: "refresh_token", refresh_token: refreshToken, client_id: c.clientId };
  if (kind === "google" && c.clientSecret) form.client_secret = c.clientSecret;
  if (kind === "microsoft") form.scope = MICROSOFT.scopes.join(" ");
  return tokenSet(await postForm(f, kind === "google" ? GOOGLE.token : MICROSOFT.token, form), now);
}

/** The payload of a JWT (an id token straight from the token endpoint over TLS: not verified further). */
export function jwtClaims(jwt: string | undefined): Record<string, unknown> {
  if (!jwt) return {};
  try {
    return JSON.parse(Buffer.from(jwt.split(".")[1] ?? "", "base64url").toString("utf8")) as Record<string, unknown>;
  } catch {
    return {};
  }
}

const DONE_PAGE = (ok: boolean, msg: string) =>
  `<!doctype html><meta charset="utf-8"><title>Argus</title><body style="font:16px/1.5 Georgia,serif;background:#0A0B0D;color:#ECEEF1;display:grid;place-items:center;height:100vh;margin:0"><p>${ok ? "Signed in. You can close this tab and go back to Argus." : `The sign-in didn't finish: ${msg.replace(/[<>&"]/g, "")}. Close this tab and try again from Argus.`}</p>`;

export interface LoopbackSignin {
  url: string;
  redirectUri: string;
  /** Resolves with the tokens once the browser comes back (or rejects: denied, timed out, cancelled). */
  done: Promise<TokenSet>;
  cancel(): void;
}

/**
 * Open a one-shot listener on 127.0.0.1 and build the sign-in URL. Google takes `http://127.0.0.1:<port>`; Microsoft's
 * desktop redirect is registered as `http://localhost` (any port is accepted for it), so it gets `http://localhost:<port>`.
 */
export async function startLoopback(f: FetchLike, kind: MailProviderKind, c: ClientConfig, o: { loginHint?: string; timeoutMs?: number; now?: () => number } = {}): Promise<LoopbackSignin> {
  const { verifier, challenge } = pkcePair();
  const state = b64url(crypto.randomBytes(16));
  let resolve!: (t: TokenSet) => void;
  let reject!: (e: Error) => void;
  const done = new Promise<TokenSet>((a, b) => {
    resolve = a;
    reject = b;
  });
  done.catch(() => {});
  let finished = false;
  let redirectUri = "";
  const server = http.createServer((req, res) => {
    const u = new URL(req.url ?? "/", "http://127.0.0.1");
    if (u.pathname !== "/" || finished) {
      res.writeHead(404).end();
      return;
    }
    const err = u.searchParams.get("error");
    const code = u.searchParams.get("code");
    if (u.searchParams.get("state") !== state) {
      res.writeHead(400, { "content-type": "text/html; charset=utf-8" }).end(DONE_PAGE(false, "the reply didn't match this sign-in"));
      return;
    }
    finished = true;
    if (err || !code) {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" }).end(DONE_PAGE(false, err === "access_denied" ? "access was declined" : err || "no code came back"));
      finish(new MailError(err === "access_denied" ? "The sign-in was declined." : `The sign-in failed (${err || "no code"}).`));
      return;
    }
    exchangeCode(f, kind, c, code, verifier, redirectUri, o.now?.())
      .then((t) => {
        res.writeHead(200, { "content-type": "text/html; charset=utf-8" }).end(DONE_PAGE(true, ""));
        finish(null, t);
      })
      .catch((e: Error) => {
        res.writeHead(200, { "content-type": "text/html; charset=utf-8" }).end(DONE_PAGE(false, e.message));
        finish(new MailError(signinError(e.message)));
      });
  });
  const timer = setTimeout(() => finish(new MailError("The sign-in timed out. Try again.")), o.timeoutMs ?? SIGNIN_TIMEOUT_MS);
  timer.unref?.();
  function finish(e: Error | null, t?: TokenSet) {
    finished = true;
    clearTimeout(timer);
    server.close();
    if (e) reject(e);
    else resolve(t!);
  }
  let port = 0;
  for (let i = 0; i < 5; i++) {
    await new Promise<void>((ok, bad) => {
      server.once("error", bad);
      server.listen(0, "127.0.0.1", () => {
        server.off("error", bad);
        ok();
      });
    });
    port = (server.address() as AddressInfo).port;
    if (!RESERVED_PORTS.has(port)) break;
    await new Promise<void>((r) => server.close(() => r()));
  }
  redirectUri = kind === "google" ? `http://127.0.0.1:${port}` : `http://localhost:${port}`;
  return { url: authUrl(kind, c, redirectUri, state, challenge, o.loginHint), redirectUri, done, cancel: () => !finished && finish(new MailError("The sign-in was cancelled.")) };
}

/** Plain words for the OAuth error codes owners hit while setting a client up. */
export function signinError(code: string): string {
  if (code === "invalid_client" || code === "unauthorized_client") return "The client id or secret was refused. Check it in Settings → Email & calendars.";
  if (code === "invalid_grant") return "The sign-in code expired or was already used. Try again.";
  if (code === "redirect_uri_mismatch") return "The redirect address isn't registered for this client (see the setup steps).";
  return code;
}

export interface DeviceSignin {
  userCode: string;
  verificationUri: string;
  message: string;
  done: Promise<TokenSet>;
  cancel(): void;
}

/** Microsoft's device-code flow: show the code, the owner enters it at microsoft.com/devicelogin. Needs "Allow public
 *  client flows" on the app registration. */
export async function startDeviceCode(f: FetchLike, c: ClientConfig, o: { sleep?: (ms: number) => Promise<void>; now?: () => number } = {}): Promise<DeviceSignin> {
  const j = await postForm(f, MICROSOFT.device, { client_id: c.clientId, scope: MICROSOFT.scopes.join(" ") }).catch((e: Error) => {
    throw new MailError(signinError(e.message));
  });
  if (!j?.device_code || !j?.user_code) throw new MailError("Microsoft didn't hand out a device code.");
  const sleep = o.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms).unref?.()));
  const now = o.now ?? Date.now;
  let cancelled = false;
  let interval = Math.max(1, Number(j.interval) || 5) * 1000;
  const until = now() + Math.max(60, Number(j.expires_in) || 900) * 1000;
  const done = (async () => {
    while (!cancelled && now() < until) {
      await sleep(interval);
      if (cancelled) break;
      try {
        return tokenSet(await postForm(f, MICROSOFT.token, { grant_type: "urn:ietf:params:oauth:grant-type:device_code", client_id: c.clientId, device_code: j.device_code }), now());
      } catch (e) {
        const code = (e as Error).message;
        if (code === "authorization_pending") continue;
        if (code === "slow_down") {
          interval += 5000;
          continue;
        }
        if (code === "authorization_declined") throw new MailError("The sign-in was declined.");
        if (code === "expired_token") break;
        throw new MailError(signinError(code));
      }
    }
    throw new MailError(cancelled ? "The sign-in was cancelled." : "The code expired before it was entered. Try again.");
  })();
  done.catch(() => {});
  return { userCode: String(j.user_code), verificationUri: String(j.verification_uri ?? "https://microsoft.com/devicelogin"), message: String(j.message ?? ""), done, cancel: () => void (cancelled = true) };
}
