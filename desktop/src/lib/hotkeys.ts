import { create } from "zustand";
import { native, type HotkeyStatus } from "./native";

/**
 * Which global hotkeys Argus couldn't claim (another app had the key at startup, or after a change). Settings →
 * Shortcuts warns about them; the rail, Home and the shortcuts list stop advertising them.
 */
export const useHotkeyStatus = create<HotkeyStatus>(() => ({ overlay: null, ptt: null }));

let started = false;

export function refreshHotkeyStatus() {
  void native.hotkeyStatus().then(
    (s) => useHotkeyStatus.setState({ overlay: s?.overlay ?? null, ptt: s?.ptt ?? null }),
    () => {},
  );
}

/** Checks now, whenever the window comes back to the front (the other app may have let the key go), and every minute. */
export function startHotkeyStatus() {
  if (started) return;
  started = true;
  refreshHotkeyStatus();
  window.addEventListener("focus", refreshHotkeyStatus);
  setInterval(refreshHotkeyStatus, 60_000);
}
