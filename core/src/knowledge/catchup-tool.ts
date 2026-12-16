/**
 * catch_up: "what did I miss in the family group?" A summary of a conversation since the user last looked
 * (or over the last N hours), from the phone's messages, or of any list of messages the model already has
 * (an email thread, a pasted chat).
 */
import { defineTool, ToolError, type ToolDef } from "../tools/types.ts";
import { truncate } from "../util/misc.ts";
import { digestThread, formatDigest, parsePhoneMessages, type ThreadMessage } from "./catchup.ts";

export interface CatchUpDeps {
  /** The phones that can read messages, newest connection first. */
  phones: () => { deviceId: string; deviceName: string }[];
  invoke: (deviceId: string, name: string, args: Record<string, unknown>, signal: AbortSignal, timeoutMs: number) => Promise<{ ok: boolean; result: string }>;
  /** The user's name(s) as people write it in chats. */
  me: () => string[];
}

interface PhoneThreads {
  chats: { chat: string; app: string; group: boolean; messages: ThreadMessage[] }[];
  notes: string[];
}

/** phone_messages in thread mode answers JSON; an older phone app answers its usual text. */
export function readPhoneThreads(result: string, now = Date.now()): PhoneThreads {
  const t = result.trim();
  if (t.startsWith("{")) {
    try {
      const j = JSON.parse(t) as { chats?: { chat?: string; app?: string; group?: boolean; messages?: { from?: string; time?: number; text?: string; mine?: boolean }[] }[]; notes?: string[] };
      return {
        chats: (j.chats ?? []).map((c) => ({
          chat: String(c.chat ?? "?"),
          app: String(c.app ?? ""),
          group: c.group === true,
          messages: (c.messages ?? []).filter((m) => m && typeof m.text === "string").map((m) => ({ from: String(m.from ?? "?"), time: Number(m.time) || now, text: String(m.text), ...(m.mine ? { mine: true } : {}) })),
        })),
        notes: (j.notes ?? []).map(String),
      };
    } catch {}
  }
  const chats = parsePhoneMessages(t, now);
  // Lines that aren't a conversation or a message are the phone's notes ("Chat apps aren't read: …").
  const notes = t.split(/\r?\n/).filter((l) => l && !l.startsWith("- ") && !/ — (reply|can't reply)/.test(l) && !l.startsWith("If the user now says"));
  return { chats, notes };
}

export function catchUpTool(deps: CatchUpDeps): ToolDef {
  return defineTool<{ chat?: string; hours?: number; messages?: { from: string; time?: string | number; text: string }[]; title?: string }>({
    name: "catch_up",
    description:
      "Summarise what the user missed in a chat or group (\"what did I miss in the family group?\"): since they last looked, or the last `hours`. Reads the phone's messages, or summarises `messages` you already have (an email thread).",
    parameters: {
      type: "object",
      properties: {
        chat: { type: "string", description: "Person or group. Omit for every chat with unread messages." },
        hours: { type: "integer", description: "Look back this many hours instead of since last read." },
        messages: {
          type: "array",
          description: "A thread to summarise instead of the phone's.",
          items: { type: "object", properties: { from: { type: "string" }, time: { type: "string" }, text: { type: "string" } }, required: ["from", "text"] },
        },
        title: { type: "string", description: "With messages: what the thread is." },
      },
    },
    risk: "safe",
    untrusted: "messages someone sent you",
    label: (a) => (a.chat ? `Catching up on ${truncate(String(a.chat), 30)}` : "Catching up on messages"),
    timeoutMs: 30_000,
    async run(a, ctx) {
      const now = Date.now();
      const me = deps.me();
      if (a.messages?.length) {
        const msgs: ThreadMessage[] = a.messages.map((m, i) => {
          const t = typeof m.time === "number" ? m.time : Date.parse(String(m.time ?? ""));
          return { from: String(m.from ?? "?"), time: Number.isFinite(t) ? t : now - (a.messages!.length - i) * 60_000, text: String(m.text ?? "") };
        });
        return formatDigest(a.title?.trim() || "The thread", digestThread(msgs, { me }), now, ctx.voice);
      }
      const phone = deps.phones()[0];
      if (!phone) throw new ToolError("No phone with message access is connected, so there are no chats to read. If the messages are somewhere else (email, a paste), pass them as messages.");
      const hours = a.hours ? Math.max(1, Math.min(24 * 30, Math.round(a.hours))) : undefined;
      const r = await deps.invoke(phone.deviceId, "phone_messages", { ...(a.chat ? { from: a.chat } : {}), thread: true, ...(hours ? { hours } : {}), limit: 10 }, ctx.signal, 20_000);
      if (!r.ok) throw new ToolError(r.result || "The phone couldn't read its messages.");
      const got = readPhoneThreads(r.result, now);
      const chats = got.chats.filter((c) => c.messages.length);
      const notes = got.notes.length ? `\n${got.notes.join("\n")}` : "";
      if (!chats.length) {
        const what = a.chat ? `from ${a.chat}` : "unread";
        return { text: `No ${what} messages ${hours ? `in the last ${hours} hours ` : ""}on ${phone.deviceName} that I can read.${notes}`, untrusted: "messages someone sent you" };
      }
      const blocks = chats.slice(0, 6).map((c) => formatDigest(`${c.chat} (${c.app}${c.group ? " group" : ""})`, digestThread(c.messages, { me, group: c.group }), now, ctx.voice));
      const more = chats.length > 6 ? `\n(${chats.length - 6} more chats with new messages not shown.)` : "";
      return { text: blocks.join("\n\n") + more + notes, summary: a.chat ? `Caught up on ${a.chat}` : "Caught up on messages" };
    },
  });
}
