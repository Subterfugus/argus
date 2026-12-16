/**
 * Claude Code's WebFetch fetches from this PC, so the PreToolUse hook gives it fetch_page's home-network check.
 * No network: DNS is faked through guardDeps.lookup.
 */
import { test, afterEach } from "node:test";
import assert from "node:assert/strict";
import type { HookInput } from "@anthropic-ai/claude-agent-sdk";
import { guardDeps } from "../src/tools/web/guard.ts";
import { webFetchGate, webFetchRefusal } from "../src/providers/claude-webfetch.ts";

const realLookup = guardDeps.lookup;
afterEach(() => {
  guardDeps.lookup = realLookup;
});

function fakeDns(map: Record<string, string[]>) {
  const asked: string[] = [];
  guardDeps.lookup = async (host: string) => {
    asked.push(host);
    const ips = map[host];
    if (!ips) throw Object.assign(new Error(`getaddrinfo ENOTFOUND ${host}`), { code: "ENOTFOUND" });
    return ips.map((address) => ({ address, family: address.includes(":") ? 6 : 4 }));
  };
  return asked;
}

const call = (url: unknown, tool = "WebFetch") =>
  webFetchGate({ hook_event_name: "PreToolUse", tool_name: tool, tool_input: { url, prompt: "x" }, tool_use_id: "t1", session_id: "s", transcript_path: "", cwd: "" } as unknown as HookInput, "t1", {
    signal: new AbortController().signal,
  });

function denied(out: unknown): string | undefined {
  const h = (out as { hookSpecificOutput?: { hookEventName?: string; permissionDecision?: string; permissionDecisionReason?: string } }).hookSpecificOutput;
  if (!h) return undefined;
  assert.equal(h.hookEventName, "PreToolUse");
  assert.equal(h.permissionDecision, "deny");
  return h.permissionDecisionReason;
}

test("private IPs, loopback and local names are refused without a DNS lookup", async () => {
  const asked = fakeDns({});
  for (const u of [
    "https://192.168.1.1/admin",
    "http://127.0.0.1:7717/",
    "https://10.0.0.5/",
    "https://172.20.1.1/",
    "https://169.254.169.254/latest/meta-data",
    "https://100.100.1.1/",
    "https://[::1]/",
    "https://[fd00::1]/",
    "https://[::ffff:192.168.0.1]/",
    "https://localhost/",
    "https://printer.local/",
    "https://router.lan/",
    "https://nas/",
  ]) {
    const why = denied(await call(u));
    assert.ok(why, `${u} should be refused`);
    assert.match(why!, /fetch_page/);
  }
  assert.deepEqual(asked, []);
});

test("a public name that resolves to the home network is refused, with the address", async () => {
  fakeDns({ "rebind.example.com": ["93.184.216.34", "192.168.0.10"], "evil.example.net": ["::ffff:127.0.0.1"] });
  const why = denied(await call("https://rebind.example.com/x"));
  assert.match(why!, /home network, 192\.168\.0\.10/);
  assert.match(denied(await call("https://evil.example.net/"))!, /this PC/);
});

test("public pages, and names that don't resolve, are left to WebFetch", async () => {
  fakeDns({ "en.wikipedia.org": ["185.15.59.224", "2a02:ec80:300:ed1a::1"] });
  assert.deepEqual(await call("https://en.wikipedia.org/wiki/Jarvis"), {});
  assert.deepEqual(await call("https://93.184.216.34/"), {});
  assert.deepEqual(await call("https://does-not-exist.example.org/"), {});
});

test("other tools pass through, and a bad URL is refused", async () => {
  fakeDns({});
  assert.deepEqual(await call("https://192.168.1.1/", "WebSearch"), {});
  assert.match(denied(await call("not a url"))!, /valid URL/);
  assert.match(denied(await call(undefined))!, /valid URL/);
});

test("a DNS lookup that hangs is refused instead of letting the fetch through", async () => {
  guardDeps.lookup = () => new Promise(() => {});
  const why = await webFetchRefusal("https://slow.example.com/", 20);
  assert.match(why!, /couldn't check/);
});
