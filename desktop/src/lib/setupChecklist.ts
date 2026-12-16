/**
 * "Finish setting up": what Argus needs (a brain to think with, worked out here from what the app already knows) and
 * the optional extras core reports (setup.checklist), shared by Settings (the checklist) and Home (one quiet line). Items the user skipped and the Home line once dismissed are per-PC conveniences kept in
 * localStorage; everything still works without it.
 */
import { create } from "zustand";
import type { SetupChecklistItem, SetupStatus } from "@jarvis/protocol";
import { onCoreEvent, rpc, useJarvis } from "./store";

const SKIP_KEY = "jarvis.setup.skipped";
const HOME_KEY = "jarvis.setup.homeDismissed";

function readSkipped(): string[] {
  try {
    const v = JSON.parse(localStorage.getItem(SKIP_KEY) ?? "[]");
    return Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : [];
  } catch {
    return [];
  }
}
function readHomeDismissed(): boolean {
  try {
    return localStorage.getItem(HOME_KEY) === "1";
  } catch {
    return false;
  }
}

interface ChecklistState {
  /** null until loaded (or on an older core, which has no checklist). */
  items: SetupChecklistItem[] | null;
  skipped: string[];
  homeDismissed: boolean;
}

export const useChecklist = create<ChecklistState>(() => ({ items: null, skipped: readSkipped(), homeDismissed: readHomeDismissed() }));

/** Items still to do (not done, not skipped). */
export function remaining(s: Pick<ChecklistState, "items" | "skipped">): SetupChecklistItem[] {
  return (s.items ?? []).filter((i) => !i.done && !s.skipped.includes(i.id));
}

/** A row of the checklist: core's optional extras, or the needed brain sign-in made here. */
export type ChecklistRow = Omit<SetupChecklistItem, "id"> & { id: string; needed?: boolean };

/**
 * What Argus can't work without: a brain. Done with Claude or ChatGPT signed in (a Claude API key counts: core's
 * "claude" item says so), or the local model chosen as the brain. A PC connected to a main PC thinks with that
 * PC's brain, so nothing is needed here. Never skippable.
 */
export function neededItems(items: SetupChecklistItem[] | null, setup: SetupStatus | null, provider: string | undefined, satellite: boolean): ChecklistRow[] {
  if (satellite || !items || !setup) return [];
  const done = !!items.find((i) => i.id === "claude")?.done || setup.claude || setup.codex || provider === "local";
  return [{ id: "brain", label: "Sign in to Claude or ChatGPT", detail: "Argus needs one of them to think with. The subscription you already have is enough.", done, section: "models", needed: true }];
}

/** The needed rows still to do. */
export function useNeeded(): ChecklistRow[] {
  const items = useChecklist((s) => s.items);
  const setup = useJarvis((s) => s.setup);
  const provider = useJarvis((s) => s.settings?.provider);
  const satellite = useJarvis((s) => s.satellite?.mode === "satellite");
  return neededItems(items, setup, provider, satellite);
}

export function skipItem(id: string, skip = true) {
  const skipped = skip ? [...new Set([...useChecklist.getState().skipped, id])] : useChecklist.getState().skipped.filter((x) => x !== id);
  useChecklist.setState({ skipped });
  try {
    localStorage.setItem(SKIP_KEY, JSON.stringify(skipped));
  } catch {
    /* kept for this session only */
  }
}

let inFlight = false;
export function refreshChecklist() {
  if (inFlight || useJarvis.getState().conn !== "connected") return;
  inFlight = true;
  rpc("setup.checklist", {})
    .then((items) => useChecklist.setState({ items }))
    .catch(() => {
      /* older core: no checklist */
    })
    .finally(() => {
      inFlight = false;
    });
}

let started = false;
/** Load it now and again whenever something it reports may have changed. */
export function startChecklist() {
  if (started) return;
  started = true;
  let timer: ReturnType<typeof setTimeout> | null = null;
  const soon = () => {
    if (timer) clearTimeout(timer);
    timer = setTimeout(refreshChecklist, 800);
  };
  useJarvis.subscribe((s, prev) => {
    if (s.conn === "connected" && prev.conn !== "connected") soon();
  });
  onCoreEvent((e) => {
    if (e.ev === "settings.updated" || e.ev === "devices.updated" || e.ev === "setup.status" || e.ev === "files.status" || e.ev === "providers.updated") soon();
  });
  setInterval(refreshChecklist, 5 * 60_000);
  refreshChecklist();
}
