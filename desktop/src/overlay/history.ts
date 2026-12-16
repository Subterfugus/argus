import { useRef } from "react";

const KEY = "jarvis.overlayHistory";
const MAX = 50;

function load(): string[] {
  try {
    const v = JSON.parse(localStorage.getItem(KEY) ?? "[]");
    return Array.isArray(v) ? v.filter((x) => typeof x === "string") : [];
  } catch {
    return [];
  }
}

/** Shell-style input history (↑ / ↓) persisted per machine. */
export function useHistory() {
  const items = useRef<string[]>(load());
  const index = useRef<number | null>(null);
  const draft = useRef("");
  return {
    get browsing() {
      return index.current !== null;
    },
    push(text: string) {
      const list = items.current.filter((x) => x !== text);
      list.push(text);
      items.current = list.slice(-MAX);
      index.current = null;
      try {
        localStorage.setItem(KEY, JSON.stringify(items.current));
      } catch {
        /* storage unavailable */
      }
    },
    prev(current: string): string | null {
      const list = items.current;
      if (!list.length) return null;
      if (index.current === null) {
        draft.current = current;
        index.current = list.length - 1;
      } else if (index.current > 0) index.current--;
      return list[index.current] ?? null;
    },
    next(): string | null {
      if (index.current === null) return null;
      if (index.current < items.current.length - 1) {
        index.current++;
        return items.current[index.current] ?? null;
      }
      index.current = null;
      return draft.current;
    },
    reset() {
      index.current = null;
    },
  };
}
