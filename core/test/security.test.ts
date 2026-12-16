import { test } from "node:test";
import assert from "node:assert/strict";
import os from "node:os";
import path from "node:path";
import { assertNotSensitive, resolveUserPath } from "../src/tools/pc/files.ts";
import { checkT3Id } from "../src/tools/t3.ts";
import { ConfirmManager, approvalScope, parseYesNo } from "../src/autonomy.ts";
import { Db } from "../src/db.ts";

test("read-aloud of a file refuses credentials, Argus keys and network paths (the file tools don't: security-holes 4)", () => {
  const blocked = [
    String.raw`\\evil\share\a.txt`,
    "//evil/share/a.txt",
    "%APPDATA%\\Argus\\local-token",
    "%APPDATA%\\Argus\\tls\\key.pem",
    "~/.ssh/id_ed25519",
    "~/.codex/auth.json",
    "~/.claude.json",
    "~/.jarvis-keys/keystore.properties",
    "C:\\work\\app\\.env",
    "C:\\work\\server.key",
  ];
  for (const p of blocked) assert.throws(() => assertNotSensitive(resolveUserPath(p)), Error, p);
  for (const p of ["Documents\\notes.txt", path.join(os.tmpdir(), "x.txt"), "C:\\work\\readme.md"]) assert.doesNotThrow(() => assertNotSensitive(resolveUserPath(p)), p);
  // A custom data dir is protected too.
  assert.throws(() => assertNotSensitive("D:\\JarvisData\\jarvis.db", "D:\\JarvisData"));
});

test("T3 ids reject shell metacharacters and flags", () => {
  for (const bad of ["x&ver&rem", "a|b", "a>b", "--help", "a\nb", "%PATH%", "", "a\"b"]) assert.throws(() => checkT3Id(bad, "thread id"), Error, JSON.stringify(bad));
  assert.equal(checkT3Id("thr_01J9ZX-abc.def", "thread id"), "thr_01J9ZX-abc.def");
  assert.equal(checkT3Id("C:\\Users\\dev\\.t3\\projects\\jarvis", "project"), "C:\\Users\\dev\\.t3\\projects\\jarvis");
});

test("spoken confirmation: uncertainty is never approval", () => {
  for (const t of ["I am not sure", "not sure", "maybe", "hmm", "I don't know", "not okay", "probably", "sure, but actually I want to know what it will do first"])
    assert.notEqual(parseYesNo(t), true, t);
  for (const t of ["yes", "yeah do it", "go ahead", "sure", "okay"]) assert.equal(parseYesNo(t), true, t);
  for (const t of ["no", "cancel", "don't", "not now", "no thanks"]) assert.equal(parseYesNo(t), false, t);
});

test("confirmations: phones can't approve dangerous PC actions; aborted turns never ask", async () => {
  assert.equal(approvalScope("run_powershell", "dangerous"), "desktop");
  assert.equal(approvalScope("phone_send_sms", "dangerous"), "any");
  assert.equal(approvalScope("write_file", "risky"), "any");

  const db = new Db(":memory:");
  const events: string[] = [];
  const cm = new ConfirmManager(db, { request: (r) => events.push(`req:${r.toolName}:${r.approveOn}`), resolved: (id, ok) => events.push(`res:${ok}`) });

  const ps = cm.request({ conversationId: "c", toolName: "run_powershell", title: "t", detail: "d", risk: "dangerous" });
  assert.throws(() => cm.respond(ps.confirmId, true, false, "remote"), /approve this one on your PC/);
  assert.equal(cm.respond(ps.confirmId, false, false, "remote"), true, "a phone may still deny");
  assert.equal(await ps.promise, false);

  const w = cm.request({ conversationId: "c", toolName: "write_file", title: "t", detail: "d", risk: "risky" });
  cm.respond(w.confirmId, true, true, "remote");
  assert.equal(await w.promise, true);
  assert.equal(cm.isGranted("write_file"), false, "only the desktop can remember a grant");

  const ac = new AbortController();
  ac.abort();
  const late = cm.request({ conversationId: "c", toolName: "write_file", title: "t", detail: "d", risk: "risky" }, { signal: ac.signal });
  assert.equal(await late.promise, false);
  assert.equal(cm.list().length, 0, "nothing left pending");
  db.close();
});
