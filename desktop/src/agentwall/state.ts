/**
 * The agent wall window's link to the core: its own small client (not the app's store), watching only while the
 * window is visible. Hidden or minimised, it tells the core to stop, so a wall left open costs nothing then.
 */
import { useSyncExternalStore } from "react";
import type { AgentWallAgent, AgentWallUpdate, OrbColor } from "@jarvis/protocol";
import { CoreClient, type ConnState } from "@/lib/client";
import { isTauri, native } from "@/lib/native";

export interface WallState {
  conn: ConnState;
  /** Received a first full update since connecting. */
  ready: boolean;
  agents: Map<string, AgentWallAgent>;
  order: string[];
  more: number;
  orb?: OrbColor;
  error?: string;
}

let state: WallState = { conn: "connecting", ready: false, agents: new Map(), order: [], more: 0 };
const listeners = new Set<() => void>();
function set(patch: Partial<WallState>) {
  state = { ...state, ...patch };
  for (const l of listeners) l();
}

export function useWall(): WallState {
  return useSyncExternalStore(
    (l) => {
      listeners.add(l);
      return () => listeners.delete(l);
    },
    () => state,
  );
}

/** Applies an update: unchanged agents keep their object, so their tiles don't re-render. */
export function applyUpdate(prev: WallState, u: AgentWallUpdate): Partial<WallState> {
  const agents = u.full ? new Map<string, AgentWallAgent>() : new Map(prev.agents);
  for (const a of u.agents) agents.set(a.id, a);
  for (const id of u.gone) agents.delete(id);
  for (const id of agents.keys()) if (!u.order.includes(id)) agents.delete(id);
  return { agents, order: u.order.filter((id) => agents.has(id)), more: u.more, ready: true, error: undefined };
}

let client: CoreClient | null = null;
let watching = false;

async function setWatching(on: boolean) {
  if (!client || client.state !== "connected") {
    watching = false;
    return;
  }
  if (on === watching) return;
  watching = on;
  try {
    const r = await client.rpc("agentwall.watch", { on });
    if (on && r) set(applyUpdate(state, r));
  } catch (e) {
    watching = false;
    if (on) set({ error: e instanceof Error ? e.message : String(e) });
  }
}

const visible = () => typeof document === "undefined" || document.visibilityState !== "hidden";

export function startWall(): void {
  if (client) return;
  client = new CoreClient("agentwall", {
    onState: (conn) => {
      set({ conn });
      if (conn !== "connected") {
        watching = false;
        // The core may have come back on another port: ask the app where it is.
        if (conn === "disconnected") void native.coreStatus().then((s) => s.port && client?.start(s.port), () => {});
      }
    },
    onWelcome: (w) => {
      set({ orb: w.settings?.appearance?.orb });
      if (visible()) void setWatching(true);
    },
    onEvent: (e) => {
      if (e.ev === "agentwall.update") set(applyUpdate(state, e.data));
      else if (e.ev === "settings.updated") set({ orb: e.data?.appearance?.orb });
    },
  });
  document.addEventListener("visibilitychange", () => void setWatching(visible()));
  window.addEventListener("pagehide", () => void setWatching(false));
  void native.coreStatus().then(
    (s) => client?.start(s.port ?? undefined),
    () => client?.start(),
  );
}

export function closeWall(): void {
  void setWatching(false);
  if (isTauri) void native.closeAgentWall();
  else window.close();
}
