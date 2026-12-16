import { useCallback, useEffect, useRef, useState, type KeyboardEvent, type PointerEvent } from "react";
import { rpc, toast, useJarvis } from "./store";

/**
 * Always-on listening (1.14): every utterance near the PC goes to Argus without the wake word, until it's switched
 * off. A runtime state of this PC's voice (core `voice.alwaysOn`), off after a restart. `report` says why it
 * couldn't switch (a toast by default; the tray uses a system notification, since its popup is usually hidden).
 */
export async function setAlwaysOn(on: boolean, report?: (title: string, body: string) => void): Promise<boolean> {
  try {
    const r = await rpc("voice.alwaysOn", { on });
    useJarvis.setState({ alwaysOn: r.alwaysOn });
    return r.alwaysOn;
  } catch (e) {
    const title = on ? "Couldn't keep listening" : "Couldn't stop listening";
    const body = e instanceof Error ? e.message : String(e);
    if (report) report(title, body);
    else toast({ title, body, level: "error" });
    return useJarvis.getState().alwaysOn;
  }
}

export function toggleAlwaysOn(report?: (title: string, body: string) => void): Promise<boolean> {
  return setAlwaysOn(!useJarvis.getState().alwaysOn, report);
}

/** How long the sphere is held to switch always-on listening. */
export const HOLD_MS = 700;

/**
 * A long press on the sphere: held for HOLD_MS (pointer, or Space held down), it runs `onLong` instead of the click.
 * Shift+Enter does the same at once. `holding` is true while a press is under way (the ring draws round).
 * Wrap the button's onClick with `click`, which drops the click that ends a long press.
 */
export function useLongPress(onLong: () => void, enabled = true) {
  const [holding, setHolding] = useState(false);
  const timer = useRef(0);
  const fired = useRef(false);
  const owner = useRef<number | " " | null>(null);
  const run = useRef(onLong);
  run.current = onLong;

  const cancel = useCallback(() => {
    window.clearTimeout(timer.current);
    timer.current = 0;
    owner.current = null;
    setHolding(false);
  }, []);
  useEffect(() => cancel, [cancel]);
  useEffect(() => {
    if (!enabled) cancel();
  }, [enabled, cancel]);

  const start = (who: number | " ") => {
    if (!enabled || owner.current !== null) return;
    owner.current = who;
    fired.current = false;
    setHolding(true);
    timer.current = window.setTimeout(() => {
      timer.current = 0;
      owner.current = null;
      fired.current = true;
      setHolding(false);
      run.current();
    }, HOLD_MS);
  };
  const end = (who: number | " ") => {
    if (owner.current === who) cancel();
  };
  /** The press that fired is let go: the click the browser sends next belongs to it. */
  const swallowUntil = useRef(0);
  const released = () => {
    if (!fired.current) return;
    fired.current = false;
    swallowUntil.current = performance.now() + 500;
  };

  return {
    holding,
    /** The button's click, unless it ends a long press. */
    click: (fn: () => void) => () => {
      if (performance.now() < swallowUntil.current) {
        swallowUntil.current = 0;
        return;
      }
      fn();
    },
    handlers: {
      onPointerDown: (e: PointerEvent<HTMLElement>) => {
        if (e.button !== 0 || !e.isPrimary) return;
        start(e.pointerId);
      },
      onPointerUp: (e: PointerEvent<HTMLElement>) => {
        released();
        end(e.pointerId);
      },
      onPointerCancel: (e: PointerEvent<HTMLElement>) => end(e.pointerId),
      onPointerLeave: (e: PointerEvent<HTMLElement>) => end(e.pointerId),
      // A touch held down opens the context menu on Windows; the hold is the gesture here.
      onContextMenu: (e: { preventDefault(): void }) => {
        if (owner.current !== null || fired.current) e.preventDefault();
      },
      onKeyDown: (e: KeyboardEvent<HTMLElement>) => {
        if (!enabled) return;
        if (e.key === "Enter" && e.shiftKey && !e.ctrlKey && !e.altKey && !e.metaKey) {
          e.preventDefault();
          if (!e.repeat) run.current();
          return;
        }
        if (e.key === " " && !e.repeat) start(" ");
      },
      onKeyUp: (e: KeyboardEvent<HTMLElement>) => {
        if (e.key !== " ") return;
        released();
        end(" ");
      },
      onBlur: () => end(" "),
    },
  };
}
