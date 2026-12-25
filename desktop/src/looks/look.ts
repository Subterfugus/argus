/**
 * The look of the main window (Settings → Appearance → Look). Classic is what Argus has always been; Eclipse is an
 * extra one people choose. Kept on this PC only (localStorage): the popup, the phone and other PCs never change with it,
 * and it works with any core.
 */
import { useSyncExternalStore } from "react";

export type LookId = "classic" | "eclipse";
export const LOOKS: { id: LookId; name: string; about: string }[] = [
  { id: "classic", name: "Classic", about: "The sphere, with themes" },
  { id: "eclipse", name: "Eclipse", about: "A 3D landscape that reacts to your voice" },
];

const KEY = "jarvis.look";
const INVITED = "jarvis.look.invited";
const listeners = new Set<() => void>();

const read = (key: string) => {
  try {
    return localStorage.getItem(key);
  } catch {
    return null;
  }
};
const write = (key: string, value: string) => {
  try {
    localStorage.setItem(key, value);
  } catch {
    /* private storage off: the choice lasts until the window closes */
  }
};

/** Anything but a look we know is Classic, so a newer version's choice never breaks an older one. */
export const parseLook = (v: string | null): LookId => (v === "eclipse" ? "eclipse" : "classic");

// The browser preview can be opened in a look (`?look=eclipse`), for screenshots.
const asked = typeof location !== "undefined" && !("__TAURI_INTERNALS__" in globalThis) ? new URLSearchParams(location.search).get("look") : null;

let look = parseLook(asked ?? read(KEY));

export const getLook = () => look;
export function setLook(next: LookId) {
  write(INVITED, "1"); // whoever has found the switch needs no invitation
  if (next === look) return;
  look = next;
  write(KEY, next);
  listeners.forEach((l) => l());
}

export const invited = () => read(INVITED) === "1";
export const markInvited = () => write(INVITED, "1");

// Changed in another of Argus's windows.
if (typeof window !== "undefined")
  window.addEventListener("storage", (e) => {
    if (e.key !== KEY) return;
    look = parseLook(e.newValue);
    listeners.forEach((l) => l());
  });

export function useLook(): LookId {
  return useSyncExternalStore((l) => (listeners.add(l), () => void listeners.delete(l)), getLook);
}
