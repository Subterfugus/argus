import { useEffect, useState } from "react";
import { useJarvis } from "@/lib/store";
import { useHotkeyStatus } from "@/lib/hotkeys";
import { Kbd, Modal } from "./ui";

const OPEN_EVENT = "jarvis:shortcuts";

/** Show the keyboard shortcuts (the palette's "Keyboard shortcuts", or ? anywhere outside a text box). */
export function openShortcuts() {
  window.dispatchEvent(new Event(OPEN_EVENT));
}

type Line = [keys: string, what: string];

const APP: Line[] = [
  ["Ctrl+K", "Search, run a command, or ask"],
  ["Ctrl+N", "New chat"],
  ["Ctrl+1", "Home"],
  ["Ctrl+2", "Conversations"],
  ["Ctrl+3", "Activity"],
  ["Ctrl+4", "Calendar"],
  ["Ctrl+5", "Memory"],
  ["Ctrl+6", "Coding"],
  ["Ctrl+7", "Devices"],
  ["Ctrl+8", "Money"],
  ["Ctrl+9", "Settings (also Ctrl+,)"],
  ["F1", "The guide: how everything works"],
  ["?", "This list"],
];
const CHAT: Line[] = [
  ["Enter", "Send (Shift+Enter: new line)"],
  ["Esc", "Stop the reply (with nothing typed), or clear what's typed"],
  ["Y", "Approve the card in front (N declines)"],
];
const CALENDAR: Line[] = [
  ["T", "Today"],
  ["M", "Month"],
  ["W", "Week"],
  ["D", "Day"],
  ["N", "New event"],
  ["PageUp", "Previous month or week (PageDown: next)"],
  ["Enter", "Open the day"],
];
const SETTINGS: Line[] = [["Ctrl+F", "Search settings (also /)"]];
/** The eclipse on Home and in the popup, while it has focus (holding it with the mouse does the same). */
const SPHERE: Line[] = [
  ["Shift+Enter", "Always listening on or off"],
  ["Space", "Held: the same. Pressed: talk, or stop"],
];

/** The "?" overlay: in-app keys, and the two that work anywhere in Windows. */
export function ShortcutsOverlay() {
  const [open, setOpen] = useState(false);
  const settings = useJarvis((s) => s.settings);
  const unclaimed = useHotkeyStatus();
  useEffect(() => {
    const onOpen = () => setOpen(true);
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "?" || e.ctrlKey || e.altKey || e.metaKey || e.isComposing || e.defaultPrevented) return;
      const t = e.target as HTMLElement | null;
      if (t?.closest?.("input, textarea, select, [contenteditable]")) return;
      if (document.querySelector('[role="dialog"][aria-modal="true"]')) return;
      e.preventDefault();
      setOpen(true);
    };
    window.addEventListener(OPEN_EVENT, onOpen);
    window.addEventListener("keydown", onKey);
    return () => {
      window.removeEventListener(OPEN_EVENT, onOpen);
      window.removeEventListener("keydown", onKey);
    };
  }, []);
  const anywhere: Line[] = settings
    ? [
        [settings.voice.overlayHotkey, unclaimed.overlay ? "Show the popup (not working: another app has this key)" : "Show the popup"],
        [settings.voice.pushToTalkHotkey, unclaimed.ptt ? "Push to talk (not working: another app has this key)" : "Push to talk (hold)"],
        ["Ctrl+Alt+End", "Stop Argus using your screen"],
      ]
    : [];
  return (
    <Modal open={open} onClose={() => setOpen(false)} title="Keyboard shortcuts" width={560}>
      <div className="keys">
        <KeyList title="Anywhere in Argus" lines={APP} />
        <KeyList title="Chats and Home" lines={CHAT} />
        <KeyList title="Talk button (hold it to keep listening)" lines={SPHERE} />
        <KeyList title="Calendar" lines={CALENDAR} />
        <KeyList title="Settings" lines={SETTINGS} />
        {anywhere.length > 0 && <KeyList title="Anywhere in Windows" lines={anywhere} />}
      </div>
    </Modal>
  );
}

function KeyList({ title, lines }: { title: string; lines: Line[] }) {
  return (
    <section className="keys__group">
      <h3 className="keys__title">{title}</h3>
      <dl className="keys__list">
        {lines.map(([k, what]) => (
          <div key={k + what} className="keys__row">
            <dt>
              <Kbd combo={k} />
            </dt>
            <dd>{what}</dd>
          </div>
        ))}
      </dl>
    </section>
  );
}
