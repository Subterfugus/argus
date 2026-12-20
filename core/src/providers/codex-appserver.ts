/**
 * One short conversation with `codex app-server` (JSON lines over stdio): initialize, send the given requests, and
 * return each one's answer, then stop it. Argus asks it two things nothing else gives (see codex.ts):
 *  - `model/list`: the models the installed Codex offers this account (it fetches the account's list and writes
 *    models_cache.json itself when its sign-in works; otherwise the catalog built into that Codex version). Reading
 *    models_cache.json alone kept whatever was there at the last Codex turn: weeks old once nobody used Codex.
 *  - `account/rateLimits/read`: a real request to ChatGPT, so a revoked sign-in shows up (`codex login status` only
 *    looks for the sign-in file).
 */
import { spawn, type ChildProcess } from "node:child_process";
import { killTree } from "../util/proc.ts";

export type AppServerAnswer = { result?: unknown; error?: { message: string } };

export function askCodexAppServer(
  cli: { cmd: string; pre: string[] },
  env: NodeJS.ProcessEnv,
  requests: { method: string; params?: unknown }[],
  timeoutMs = 20_000,
): Promise<AppServerAnswer[]> {
  return new Promise((resolve) => {
    const answers: (AppServerAnswer | undefined)[] = requests.map(() => undefined);
    let child: ChildProcess;
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      const out = answers.map((a) => a ?? { error: { message: "Codex didn't answer" } });
      // Answer once it has exited (at most 3 s): a Codex still running keeps files open in its home folder.
      if (child.exitCode !== null || child.signalCode !== null) return resolve(out);
      const settle = setTimeout(() => resolve(out), 3000);
      settle.unref?.();
      child.once("close", () => {
        clearTimeout(settle);
        resolve(out);
      });
      killTree(child);
    };
    const timer = setTimeout(finish, timeoutMs);
    timer.unref?.();
    try {
      child = spawn(cli.cmd, [...cli.pre, "app-server"], { env, windowsHide: true, stdio: ["pipe", "pipe", "ignore"] });
    } catch (e) {
      clearTimeout(timer);
      resolve(requests.map(() => ({ error: { message: String((e as Error).message) } })));
      return;
    }
    const send = (m: object) => {
      try {
        child.stdin!.write(`${JSON.stringify(m)}\n`);
      } catch {}
    };
    let buf = "";
    child.stdout!.setEncoding("utf8");
    child.stdout!.on("data", (d: string) => {
      buf += d;
      if (buf.length > 8 * 1024 * 1024) return finish();
      let i: number;
      while ((i = buf.indexOf("\n")) >= 0) {
        const line = buf.slice(0, i);
        buf = buf.slice(i + 1);
        let m: { id?: unknown; result?: unknown; error?: { message?: unknown } };
        try {
          m = JSON.parse(line);
        } catch {
          continue;
        }
        if (m.id === 0) {
          if (m.error) {
            const message = String(m.error.message ?? "Codex couldn't start");
            for (let k = 0; k < answers.length; k++) answers[k] = { error: { message } };
            return finish();
          }
          send({ method: "initialized" });
          requests.forEach((r, k) => send({ id: k + 1, method: r.method, ...(r.params === undefined ? {} : { params: r.params }) }));
        } else if (typeof m.id === "number" && m.id >= 1 && m.id <= requests.length) {
          answers[m.id - 1] = m.error ? { error: { message: String(m.error.message ?? "error") } } : { result: m.result };
          if (answers.every(Boolean)) finish();
        }
      }
    });
    child.on("error", finish);
    child.on("close", finish);
    child.stdin!.on("error", () => {});
    send({ id: 0, method: "initialize", params: { clientInfo: { name: "argus", title: "Argus", version: "1" } } });
  });
}

/** A request refused because the ChatGPT sign-in no longer works (revoked, expired, signed out elsewhere). */
export function isSignInRefusal(message: string): boolean {
  return /\b401\b|unauthori[sz]ed|token_revoked|invalidated oauth|refresh token was revoked|sign in again|log ?in again|not logged in/i.test(message);
}

/** model/list's answer → the visible GPT models, in Codex's own order. */
export function listedModels(result: unknown): { id: string; label: string }[] {
  const data = (result as { data?: unknown } | undefined)?.data;
  if (!Array.isArray(data)) return [];
  const out: { id: string; label: string }[] = [];
  for (const m of data as { id?: unknown; model?: unknown; displayName?: unknown; hidden?: unknown }[]) {
    const id = typeof m.model === "string" ? m.model : typeof m.id === "string" ? m.id : "";
    if (!/^gpt-/.test(id) || m.hidden === true || out.some((x) => x.id === id)) continue;
    out.push({ id, label: typeof m.displayName === "string" && m.displayName ? m.displayName : id });
  }
  return out;
}
