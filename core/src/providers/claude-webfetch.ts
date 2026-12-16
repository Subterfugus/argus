/**
 * Claude Code's own WebFetch fetches the page from this PC (axios in the CLI, after a hostname-only blocklist
 * lookup at api.anthropic.com), so without a gate it could read http://192.168.1.1/ or a local service the way
 * Argus' fetch_page refuses to (tools/web/guard.ts). WebSearch runs on Anthropic's side and needs no gate.
 *
 * The gate is a PreToolUse hook: it runs for every WebFetch call even though the tool is in allowedTools. A URL
 * on this PC or the home network (by name, or by what the name resolves to) is denied with a reason that sends
 * the model to fetch_page, which asks the user per host and pins the checked address. The CLI resolves the name
 * again when it connects, so a DNS answer that changes in between isn't caught here; fetch_page is the path
 * that also stops that.
 */
import net from "node:net";
import type { HookCallback, HookJSONOutput } from "@anthropic-ai/claude-agent-sdk";
import { privateAddress, privateName, guardDeps } from "../tools/web/guard.ts";

/** How long the hook waits for DNS before refusing (the SDK's own hook timeout would let the fetch through). */
export const WEBFETCH_LOOKUP_MS = 5_000;

/** Why this URL must not be fetched by WebFetch (undefined = a public host, or one that doesn't resolve). */
export async function webFetchRefusal(rawUrl: unknown, lookupMs = WEBFETCH_LOOKUP_MS): Promise<string | undefined> {
  let url: URL;
  try {
    url = new URL(String(rawUrl ?? ""));
  } catch {
    return "That isn't a valid URL.";
  }
  const host = url.hostname.replace(/^\[|\]$/g, "").toLowerCase();
  const tell = (why: string) =>
    `${url.hostname} is ${why}, not the public web. WebFetch can't open pages on this PC or the home network; use the fetch_page tool, which asks the user first.`;
  const byName = privateName(host);
  if (byName) return tell(byName);
  if (net.isIP(host)) {
    const why = privateAddress(host);
    return why ? tell(why) : undefined;
  }
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const addrs = await Promise.race([
      guardDeps.lookup(host),
      new Promise<"timeout">((r) => {
        timer = setTimeout(() => r("timeout"), lookupMs);
      }),
    ]);
    if (addrs === "timeout") return `I couldn't check where ${url.hostname} points in time, so WebFetch won't open it. Try fetch_page.`;
    for (const a of addrs) {
      const why = privateAddress(a.address);
      if (why) return tell(`${why}, ${a.address}`);
    }
    return undefined;
  } catch {
    return undefined; // doesn't resolve: WebFetch fails on its own
  } finally {
    clearTimeout(timer);
  }
}

/** The PreToolUse hook for WebFetch: deny a private destination, else no decision (allowedTools lets it run). */
export const webFetchGate: HookCallback = async (input): Promise<HookJSONOutput> => {
  if (input.hook_event_name !== "PreToolUse" || input.tool_name !== "WebFetch") return {};
  let why: string | undefined;
  try {
    why = await webFetchRefusal((input.tool_input as { url?: unknown } | undefined)?.url);
  } catch {
    why = "I couldn't check that URL, so WebFetch won't open it. Try fetch_page.";
  }
  if (!why) return {};
  return { hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: why } };
};
