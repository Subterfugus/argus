import { useEffect, useState } from "react";
import type { ConversationSearchHit } from "@jarvis/protocol";
import { rpc, useJarvis } from "@/lib/store";

/** Server search kicks in from this many characters; shorter queries only match loaded titles. */
export const SEARCH_MIN = 2;

export interface ChatSearch {
  hits: ConversationSearchHit[];
  /** A search for the current query is in flight (or waiting out the debounce); `hits` are the previous query's. */
  pending: boolean;
  /** The core has no conversations.search (older than 1.7): titles only. */
  unsupported: boolean;
}

/** Debounced conversations.search for `query`. Stale replies are dropped. */
export function useChatSearch(query: string, opts: { limit?: number; delay?: number } = {}): ChatSearch {
  const q = query.trim();
  const conn = useJarvis((s) => s.conn);
  const source = useJarvis((s) => s.chatSource);
  const [state, setState] = useState<{ source: string; q: string; hits: ConversationSearchHit[] }>({ source, q: "", hits: [] });
  const [unsupportedSource, setUnsupported] = useState<string | null>(null);
  const unsupported = unsupportedSource === source;
  const active = q.length >= SEARCH_MIN && !unsupported && conn === "connected";
  const { limit = 30, delay = 220 } = opts;

  useEffect(() => {
    if (!active) return;
    let stale = false;
    const t = setTimeout(() => {
      rpc("conversations.search", { query: q, limit })
        .then((hits) => !stale && setState({ source, q, hits }))
        .catch((e) => {
          if (stale) return;
          if (/unknown method|not found|unsupported/i.test(e instanceof Error ? e.message : String(e))) setUnsupported(source);
          setState({ source, q, hits: [] });
        });
    }, delay);
    return () => {
      stale = true;
      clearTimeout(t);
    };
  }, [q, active, limit, delay, source]);

  if (!active) return { hits: [], pending: false, unsupported };
  if (state.source !== source) return { hits: [], pending: true, unsupported };
  // While the next reply is on its way the previous results stay up (no flicker between keystrokes).
  return { hits: state.hits, pending: state.q !== q, unsupported };
}

/** Snippet text with the matched words marked. */
export function Snippet({ text, ranges, className }: { text: string; ranges: [number, number][]; className?: string }) {
  const parts: React.ReactNode[] = [];
  let at = 0;
  for (const [a, b] of [...ranges].sort((x, y) => x[0] - y[0])) {
    if (a < at || b > text.length) continue;
    if (a > at) parts.push(text.slice(at, a));
    parts.push(<mark key={a}>{text.slice(a, b)}</mark>);
    at = b;
  }
  if (at < text.length) parts.push(text.slice(at));
  return <span className={className}>{parts}</span>;
}
