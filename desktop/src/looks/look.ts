import { useSyncExternalStore } from "react";

// The original lighting is the default, even on PCs with an old look or sphere preference.
// Choosing a colour lets the eclipse follow the shared palette until Original Eclipse is picked again.
const KEY = "jarvis.look.eclipse.themed";
const listeners = new Set<() => void>();
function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

let themed = false;
try {
  themed = localStorage.getItem(KEY) === "1";
} catch {
  // Storage is optional.
}

export const isThemedEclipse = () => themed;
export function setThemedEclipse(next: boolean) {
  if (next === themed) return;
  themed = next;
  try {
    localStorage.setItem(KEY, next ? "1" : "0");
  } catch {
    // The choice still lasts for this window.
  }
  listeners.forEach((l) => l());
}

if (typeof window !== "undefined")
  window.addEventListener("storage", (e) => {
    if (e.key !== KEY) return;
    themed = e.newValue === "1";
    listeners.forEach((l) => l());
  });

export function useThemedEclipse(): boolean {
  return useSyncExternalStore(subscribe, isThemedEclipse);
}
