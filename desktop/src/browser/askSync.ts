/**
 * The Ask panel's chat after a reconnect, as plain functions. No imports at all (not even @jarvis/protocol's types,
 * which core's typecheck can't resolve from this folder): core's tests import this file,
 * core/test/browser-ask-turns.test.ts.
 *
 * While the connection was down the panel missed events: a reply may have finished (its message.done never came), so
 * its id stayed in `streaming` and Stop stayed up. Core saves an assistant message only when it's finished
 * (chat.ts insertMessage at the end of a turn), so the chat as conversations.get gives it says which is which: a
 * message it has is done; one it doesn't have is still being written, unless the chat's last message is a user message
 * core marks `unanswered` (the turn died with a core restart, and nothing is running for it).
 */
/** What these functions read of a ChatMessage (@jarvis/protocol); any ChatMessage fits. */
interface Msg {
  id: string;
  role: string;
  createdAt: number;
  unanswered?: boolean;
}

/** How many messages the panel keeps. */
export const ASK_KEEP = 40;

/**
 * The panel's messages and streaming ids after loading the chat (`loaded`, from core) over what it had (`local`,
 * `streaming`). Messages core has win, and aren't streaming. A local message core doesn't have stays when it is still
 * being written: an event about it came since the reconnect (`fresh`), or it streamed before and core doesn't say the
 * chat's last question went unanswered. A local message that isn't streaming stays when it is newer than anything in
 * the answer (it arrived by event while the request was out); anything else (removed while the link was down) goes.
 */
export function reconcileAsk<M extends Msg>(
  loaded: M[],
  local: M[],
  streaming: readonly string[],
  fresh: ReadonlySet<string> = new Set(),
  keep = ASK_KEEP,
): { messages: M[]; streaming: string[] } {
  const have = new Set(loaded.map((m) => m.id));
  const last = loaded[loaded.length - 1];
  // Nothing runs for this chat: its last message is a question core says was never answered (a core restart ended it).
  const dead = !!last && last.role === "user" && last.unanswered === true;
  const newest = loaded.reduce((n, m) => Math.max(n, m.createdAt), -Infinity);
  const live: string[] = [];
  const messages = loaded.slice();
  for (const m of local) {
    if (have.has(m.id)) continue;
    if (streaming.includes(m.id)) {
      if (dead && !fresh.has(m.id)) continue;
      live.push(m.id);
      messages.push(m);
    } else if (m.createdAt > newest) {
      messages.push(m);
    }
  }
  const kept = messages.sort((a, b) => a.createdAt - b.createdAt).slice(-keep);
  const ids = new Set(kept.map((m) => m.id));
  return { messages: kept, streaming: [...new Set(live.filter((id) => ids.has(id)))] };
}

/** What a failed load leaves streaming: only what an event since the reconnect showed is still being written. */
export function unconfirmed(streaming: readonly string[], fresh: ReadonlySet<string>): string[] {
  return streaming.filter((id) => fresh.has(id));
}

/** conversations.get failed because the chat is gone (deleted), not because Argus didn't answer or the link dropped. */
export function chatIsGone(e: unknown): boolean {
  const msg = e instanceof Error ? e.message : String(e ?? "");
  return /conversation not found/i.test(msg);
}

/** A page's host for a short line ("bistro-example.com"); "" for a blank tab or something that isn't an address. */
export function hostOf(url: string): string {
  if (!url || /^about:/i.test(url)) return "";
  try {
    return new URL(url).hostname.replace(/^www\./, "");
  } catch {
    return "";
  }
}
