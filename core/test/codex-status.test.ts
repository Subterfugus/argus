/**
 * Codex's sign-in and model list come from the installed Codex itself (`codex app-server`), not only the sign-in file
 * and a cache that was last written at the last Codex turn: a revoked sign-in reads as signed out, and a newly released
 * model shows up. Runs a stand-in `codex` (a node script), never the real one.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { CodexProvider } from "../src/providers/codex.ts";
import { askCodexAppServer, isSignInRefusal, listedModels } from "../src/providers/codex-appserver.ts";
import { CliAccounts } from "../src/providers/accounts.ts";
import { createLogger } from "../src/util/log.ts";
import { tempDir } from "./tmp-dirs.ts";

const log = createLogger("test");

/** A stand-in codex: `login status` prints FAKE_LOGIN; `app-server` answers model/list and the rate-limit read. */
function fakeCodex(dir: string): string {
  const file = path.join(dir, "fake-codex.cjs");
  fs.writeFileSync(
    file,
    `
const [cmd, sub] = process.argv.slice(2);
if (cmd === "login" && sub === "status") { console.log(process.env.FAKE_LOGIN || "Not logged in"); process.exit(0); }
if (cmd !== "app-server") process.exit(2);
let buf = "";
process.stdin.on("data", (d) => {
  buf += d;
  let i;
  while ((i = buf.indexOf("\\n")) >= 0) {
    const m = JSON.parse(buf.slice(0, i)); buf = buf.slice(i + 1);
    const out = (o) => process.stdout.write(JSON.stringify(o) + "\\n");
    if (m.method === "initialize") out({ id: m.id, result: { userAgent: "fake" } });
    else if (m.method === "model/list") out({ id: m.id, result: { data: [
      { id: "gpt-6.3-astra", model: "gpt-6.3-astra", displayName: "GPT-6.3-Astra", hidden: false },
      { id: "gpt-6.2-astra", model: "gpt-6.2-astra", displayName: "GPT-6.2-Astra", hidden: false },
      { id: "gpt-reserve", model: "gpt-reserve", displayName: "GPT-Reserve", hidden: true },
      { id: "codex-auto-review", model: "codex-auto-review", displayName: "Review", hidden: false },
    ] } });
    else if (m.method === "account/rateLimits/read") {
      if (process.env.FAKE_REVOKED) out({ id: m.id, error: { code: -32603, message: 'failed to fetch codex rate limits: 401 Unauthorized; body={"error":{"code":"token_revoked"}}' } });
      else if (process.env.FAKE_OFFLINE) out({ id: m.id, error: { code: -32603, message: "error sending request: connection refused" } });
      else out({ id: m.id, result: { rateLimits: {} } });
    }
  }
});
`,
  );
  return file;
}

function provider(dir: string, env: Record<string, string>) {
  const accounts = new CliAccounts(dir);
  const base = accounts.codexEnv.bind(accounts);
  accounts.codexEnv = () => ({ ...base(), ...env });
  const p = new CodexProvider(log, dir, {} as never, () => 1, accounts);
  const script = fakeCodex(dir);
  p.findCli = () => ({ cmd: process.execPath, pre: [script] });
  return p;
}

test("a sign-in file whose sign-in ChatGPT refuses reads as signed out", async () => {
  const p = provider(tempDir("jarvis-codex-status-"), { FAKE_LOGIN: "Logged in using ChatGPT", FAKE_REVOKED: "1" });
  const st = await p.checkStatus(true);
  assert.equal(st.ok, false);
  assert.match(st.detail, /Sign in again/);
});

test("a working sign-in reads as signed in; offline, the sign-in file decides as before", async () => {
  assert.equal((await provider(tempDir("jarvis-codex-status-"), { FAKE_LOGIN: "Logged in using ChatGPT" }).checkStatus(true)).ok, true);
  assert.equal((await provider(tempDir("jarvis-codex-status-"), { FAKE_LOGIN: "Logged in using ChatGPT", FAKE_OFFLINE: "1" }).checkStatus(true)).ok, true);
  assert.equal((await provider(tempDir("jarvis-codex-status-"), {}).checkStatus(true)).ok, false);
});

test("the model list is what the installed Codex offers now, not an old cache file", async () => {
  const dir = tempDir("jarvis-codex-status-");
  const p = provider(dir, { FAKE_LOGIN: "Logged in using ChatGPT" });
  // The cache Argus used to read: written at a Codex turn weeks ago, before 6.3 Astra.
  fs.writeFileSync(path.join(dir, "accounts", "codex", "models_cache.json"), JSON.stringify({ models: [{ slug: "gpt-6.2-astra", display_name: "GPT-6.2-Astra", visibility: "list" }] }));
  assert.deepEqual(p.models().map((m) => m.id), ["gpt-6.2-astra"]);
  await p.checkStatus(true);
  assert.deepEqual(p.models(), [
    { id: "gpt-6.3-astra", label: "GPT-6.3-Astra" },
    { id: "gpt-6.2-astra", label: "GPT-6.2-Astra" },
  ]);
  // Signed out, the installed Codex still lists its models.
  const out = provider(tempDir("jarvis-codex-status-"), {});
  await out.checkStatus(true);
  assert.equal(out.models()[0]?.id, "gpt-6.3-astra");
});

test("the app-server helper: a Codex that never answers gives errors, not a hang", async () => {
  const dir = tempDir("jarvis-codex-status-");
  const silent = path.join(dir, "silent.cjs");
  fs.writeFileSync(silent, "process.stdin.resume(); setInterval(() => {}, 1000);");
  const t0 = Date.now();
  const [a] = await askCodexAppServer({ cmd: process.execPath, pre: [silent] }, process.env, [{ method: "model/list" }], 1500);
  assert.ok(a?.error);
  assert.ok(Date.now() - t0 < 6000);
  const missing = await askCodexAppServer({ cmd: path.join(dir, "no-such.exe"), pre: [] }, process.env, [{ method: "model/list" }], 1500);
  assert.ok(missing[0]?.error);
});

test("sign-in refusals and the listed models are read the way Codex writes them", () => {
  assert.equal(isSignInRefusal("GET https://chatgpt.com/backend-api/wham/usage failed: 401 Unauthorized"), true);
  assert.equal(isSignInRefusal("Your access token could not be refreshed because your refresh token was revoked."), true);
  assert.equal(isSignInRefusal("error sending request: connection refused"), false);
  assert.equal(isSignInRefusal("Codex didn't answer"), false);
  assert.deepEqual(listedModels(undefined), []);
  assert.deepEqual(listedModels({ data: [{ model: "gpt-7-sol", displayName: "" }, { model: "gpt-7-sol" }] }), [{ id: "gpt-7-sol", label: "gpt-7-sol" }]);
});
