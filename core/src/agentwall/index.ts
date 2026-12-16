/**
 * Agent wall: a fullscreen view of the coding agents working on this PC (T3 Code threads, Claude Code sessions and
 * their subagents, Codex), with each one's latest edits and commands. This is the module's only entry point:
 * core.ts calls registerAgentWall() once.
 *
 * Local only: the wall's data (other projects' code, command output) goes to the local desktop app and nowhere
 * else. agentwall.watch refuses any other client, updates are sent only to local watchers, and the agent_wall
 * tool (usable from any chat, phone included) only asks the PC's app to open or close its window; its reply
 * carries nothing from the wall. No new listener, port or file is opened beyond reading the transcripts.
 */
import type { AgentWallUpdate } from "@jarvis/protocol";
import type { Hub } from "../server.ts";
import { defineTool, type ToolDef } from "../tools/types.ts";
import type { Logger } from "../util/log.ts";
import { AgentWall, type WallDeps } from "./wall.ts";

export interface AgentWallHandle {
  wall: AgentWall;
  tool: ToolDef;
}

export function registerAgentWall(hub: Hub, log: Logger, deps: Partial<Omit<WallDeps, "log" | "send" | "alive">> = {}): AgentWallHandle {
  const wall = new AgentWall({
    ...deps,
    log,
    alive: (id) => hub.clients.get(id)?.auth === "local",
    send: (ids: string[], update: AgentWallUpdate) => {
      for (const id of ids) {
        const c = hub.clients.get(id);
        if (c?.auth === "local") hub.emitTo(c, "agentwall.update", update);
      }
    },
  });

  hub.rpc("agentwall.watch", async (p, c) => {
    if (c.auth !== "local") throw new Error("Only the desktop app can do that.");
    try {
      return await wall.watch(c.id, p?.on !== false);
    } catch (e) {
      log.warn("agent wall watch failed", { err: (e as Error)?.message ?? String(e) });
      throw new Error("The agent wall couldn't read the agents' sessions.");
    }
  });

  const tool = defineTool<{ action: "open" | "close" }>({
    name: "agent_wall",
    description: "Open or close the agent wall ('show me the agents'): a live fullscreen view of the coding agents at work.",
    parameters: { type: "object", properties: { action: { type: "string", enum: ["open", "close"] } }, required: ["action"] },
    risk: "safe",
    label: (a) => (a.action === "close" ? "Closing the agent wall" : "Opening the agent wall"),
    async run(a) {
      const open = a.action !== "close";
      if (!hub.hasDesktopClient()) return { text: "The Argus app isn't running on the PC, so the agent wall can't be shown.", noActivity: true };
      hub.emit("agentwall.window", { open }, (c) => c.auth === "local");
      return { text: open ? "The agent wall is now open on the PC." : "The agent wall is closed.", noActivity: true };
    },
  });

  return { wall, tool };
}
