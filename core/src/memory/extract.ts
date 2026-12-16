/**
 * Automatic memory extraction: after a conversation goes quiet for a few seconds, the fast local model
 * reads the new user/assistant exchanges and proposes at most a few durable facts about the user.
 * Debounced per conversation, one extraction at a time, cheap prompt, JSON-schema output.
 * ADDITIVE (proactive): the same call also lists commitments said in passing ("I'll send Sam the doc tomorrow")
 * and promises the assistant made; they go to `onCommitments` (src/proactive/commitments.ts checks them).
 */
import type { Db } from "../db.ts";
import type { Logger } from "../util/log.ts";
import { errMsg, truncate } from "../util/misc.ts";
import type { MemoryStore } from "./store.ts";

const SYSTEM = `You maintain long-term memory for a personal assistant. From the conversation excerpt, extract ONLY durable facts about the user that will still be useful weeks from now: stable preferences, personal details, people in their life (names + relationship), their projects, routines, devices, places.
Rules:
- Only facts the USER stated or clearly confirmed. Never facts about the assistant, tools, or world knowledge.
- Ignore one-off requests (timers, weather, opening apps), transient states, questions, and anything already obvious.
- Write each fact as one short third-person sentence starting with the user's name when natural (e.g. "Sam prefers metric units.").
- A preference stated once counts ("I hate being called sir", "metric please").
- A project (kind "project"): name it, and say its status or who is involved when stated (e.g. "Sam is building the Atlas app with Priya; it is in beta.").
- Return at most 3. Return an empty list when nothing qualifies (the common case).
Commitments (a separate list, usually empty): things the USER clearly said they will or must do later ("I'll send Sam the doc tomorrow", "I need to renew my passport"), and things the ASSISTANT promised to do later ("I'll check back on that tomorrow").
- Not: requests for the assistant to do something now, anything a reminder or timer was just set for, wishes, maybes, hypotheticals, past actions, offers.
- text: the action in a few words ("send Sam the doc"); who: user or assistant; person: who it's for, else null; due: YYYY-MM-DD, or YYYY-MM-DDTHH:MM when a time was said, from "Now" below; else null; importance 1-5; confidence 0-1 that it's a real commitment.
- At most 2.`;

const SCHEMA = {
  type: "object",
  properties: {
    memories: {
      type: "array",
      items: {
        type: "object",
        properties: {
          text: { type: "string" },
          kind: { type: "string", enum: ["fact", "preference", "person", "project", "note"] },
        },
        required: ["text", "kind"],
      },
    },
    commitments: {
      type: "array",
      items: {
        type: "object",
        properties: {
          text: { type: "string" },
          who: { type: "string", enum: ["user", "assistant"] },
          person: { type: "string" },
          due: { type: "string" },
          importance: { type: "number" },
          confidence: { type: "number" },
        },
        required: ["text", "who", "confidence"],
      },
    },
  },
  required: ["memories"],
};

/** "Sunday 2026-11-22 14:05 (local time)": what the model works out due dates from. */
function nowLine(now = new Date()): string {
  const p = (n: number) => String(n).padStart(2, "0");
  return `${now.toLocaleDateString("en-US", { weekday: "long" })} ${now.getFullYear()}-${p(now.getMonth() + 1)}-${p(now.getDate())} ${p(now.getHours())}:${p(now.getMinutes())} (local time)`;
}

/** The assistant promising to do something later ("I'll check back tomorrow"). */
const PROMISE = /\bi(?:'ll| will)\s+(?:check|follow up|get back|look into|remind|let you know|keep an eye|find out|send|ping)\b/i;
/** The user saying they'll or must do something. */
const INTENT = /\b(?:i'll|i will|i need to|i have to|i must|i should|i gotta|i'm going to|im going to|i promised|remind myself)\b/i;

const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/**
 * Extracted sentences that aren't facts about the user: ones whose subject is the assistant ("Argus set a timer",
 * "The assistant can read email", the persona's own name too), and one-off requests told as facts ("Sam asked
 * Argus for the weather", "Sam set a timer"). A preference ABOUT the assistant is kept ("Sam doesn't want Argus
 * to call him sir", "Sam likes the weather read out each morning"). Before, any sentence with "assistant",
 * "jarvis", "tool", "timer" or "weather" in it was dropped, those preferences included.
 */
export function notAMemory(text: string, assistantName = ""): boolean {
  const names = ["assistant", "argus", "jarvis", ...(assistantName.trim() ? [escapeRe(assistantName.trim())] : [])].join("|");
  const t = text.trim();
  // The subject is the assistant: "Argus …", "The assistant's …", "Your assistant …", "Sam's assistant …".
  if (new RegExp(`^(?:the |your |an? |\\w+'s )?(?:${names})(?:'s)?\\b`, "i").test(t)) return true;
  // A one-off request written as a fact.
  if (/\b(asked|requested|wanted)\b[^.]*\b(?:to (?:set|check|open|play|start|turn|look up|search)|for (?:the |a )?(?:weather|news|timer|reminder|forecast))\b/i.test(t)) return true;
  if (/\b(?:set|started|cancel+ed) (?:a|an|the) (?:timer|alarm|reminder)\b/i.test(t)) return true;
  return false;
}

export type FastComplete = (system: string, user: string, opts: { format?: unknown; maxTokens?: number }) => Promise<string>;

export class MemoryExtractor {
  private timers = new Map<string, NodeJS.Timeout>();
  private running: Promise<void> = Promise.resolve();
  /** ADDITIVE (proactive): commitments the pass found (unchecked; the receiver filters them). */
  onCommitments?: (items: unknown[], ctx: { conversationId: string; now: number }) => void;
  /** The persona's name (Settings.persona.name): a sentence about "Friday" is about the assistant too. */
  assistantName?: () => string;

  constructor(
    private db: Db,
    private store: MemoryStore,
    private complete: FastComplete,
    private userName: () => string,
    private log: Logger,
    /** True while a turn or voice interaction is in progress: extraction waits (low priority). */
    private isBusy: () => boolean = () => false,
    private delayMs = 15_000,
  ) {}

  schedule(conversationId: string): void {
    const prev = this.timers.get(conversationId);
    if (prev) clearTimeout(prev);
    const t = setTimeout(() => {
      this.timers.delete(conversationId);
      if (this.isBusy()) return this.schedule(conversationId); // retry when idle
      this.running = this.running
        // Re-check when actually dequeued: a turn may have started while this waited in line.
        .then(() => (this.isBusy() ? (this.schedule(conversationId), 0) : this.extract(conversationId)))
        .then(
          () => {},
          () => {},
        );
    }, this.delayMs);
    t.unref?.();
    this.timers.set(conversationId, t);
  }

  async extract(conversationId: string): Promise<number> {
    const key = `memx:${conversationId}`;
    const since = Number(this.db.getMeta(key) ?? "0");
    const msgs = this.db.all<{ role: string; text: string; created_at: number; source: string | null }>(
      "SELECT role, text, created_at, source FROM messages WHERE conversation_id = ? AND created_at > ? AND role IN ('user','assistant') ORDER BY created_at ASC LIMIT 24",
      conversationId,
      since,
    );
    if (!msgs.length) return 0;
    const last = Number(msgs[msgs.length - 1].created_at);
    // The watermark only advances once this batch has been handled; failures are retried later.
    const commit = () => this.db.setMeta(key, String(last));
    const userMsgs = msgs.filter((m) => m.role === "user" && m.source !== "system");
    // Cheap pre-filter: skip if the user said nothing that could be a durable fact (or a commitment, or a promise).
    const promised = !!this.onCommitments && msgs.some((m) => m.role === "assistant" && PROMISE.test(m.text));
    const intent = !!this.onCommitments && userMsgs.some((m) => INTENT.test(m.text));
    if (!promised && !intent && !userMsgs.some((m) => m.text.split(/\s+/).length >= 4 && /\b(i|i'm|im|my|me|we|our|i've|i'd|i'll|prefer|like|love|hate|always|never|usually|wife|husband|son|daughter|friend|mom|dad|work|call me|remember)\b/i.test(m.text)))
      return (commit(), 0);
    const name = this.userName() || "the user";
    const excerpt = msgs.map((m) => `${m.role === "user" ? name : "Assistant"}: ${truncate(m.text.replace(/\s+/g, " "), 400)}`).join("\n");
    let raw: string;
    try {
      raw = await this.complete(SYSTEM, `User's name: ${name}\nNow: ${nowLine()}\n\nConversation:\n${excerpt}`, { format: SCHEMA, maxTokens: 360 });
    } catch (e) {
      this.log.debug("memory extraction deferred", { err: errMsg(e) });
      this.retry(conversationId);
      return 0;
    }
    let parsed: { memories?: { text?: string; kind?: string }[]; commitments?: unknown };
    try {
      const m = raw.match(/\{[\s\S]*\}/);
      parsed = JSON.parse(m ? m[0] : raw);
    } catch {
      this.retry(conversationId);
      return 0;
    }
    let added = 0;
    for (const m of (parsed.memories ?? []).slice(0, 3)) {
      if (!m.text || m.text.length < 8 || m.text.length > 240) continue;
      if (notAMemory(m.text, this.assistantName?.() ?? "")) continue;
      const kind = (["fact", "preference", "person", "project", "note"].includes(m.kind ?? "") ? m.kind : "fact") as "fact";
      try {
        const r = await this.store.add(m.text, kind, "auto", { origin: userMsgs.some((u) => u.source?.startsWith("phone")) ? "learned from a phone chat" : "learned from a chat" });
        if (r.created) added++;
      } catch {}
    }
    if (this.onCommitments && Array.isArray(parsed.commitments) && parsed.commitments.length) {
      try {
        this.onCommitments(parsed.commitments.slice(0, 2), { conversationId, now: Date.now() });
      } catch (e) {
        this.log.warn("commitments hook failed", { err: errMsg(e) });
      }
    }
    commit();
    if (added) this.log.info("auto memories added", { conversationId, added });
    return added;
  }

  private retries = new Map<string, number>();
  /** Bounded retry with backoff (1, 2, 4 min); after that the batch waits for the next turn to reschedule. */
  private retry(conversationId: string): void {
    const n = (this.retries.get(conversationId) ?? 0) + 1;
    if (n > 3) {
      this.retries.delete(conversationId);
      return;
    }
    this.retries.set(conversationId, n);
    const t = setTimeout(() => this.schedule(conversationId), 60_000 * 2 ** (n - 1));
    t.unref?.();
  }

  dispose(): void {
    for (const t of this.timers.values()) clearTimeout(t);
    this.timers.clear();
  }
}
