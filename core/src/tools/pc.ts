/**
 * Windows PC tools: apps, targets, system status, volume/media, clipboard, screenshot, windows, files,
 * PowerShell, lock/sleep, typing. Implementation is split under ./pc/.
 */
import path from "node:path";
import { defineTool, ToolError, type ToolDef } from "./types.ts";
import type { Logger } from "../util/log.ts";
import { errMsg } from "../util/misc.ts";
import { setPsCacheDir, psw } from "../util/psworker.ts";
import { appIndex, cleanQuery, launchApp, resolveApp, type AppEntry, type Resolution } from "./pc/apps.ts";
import { desktopTools } from "./pc/desktop.ts";
import { fileTools } from "./pc/files.ts";
import { systemTools } from "./pc/system.ts";

export { matchApps, resolveApp, scoreName, mergeIndex } from "./pc/apps.ts";

const describeApp = (a: AppEntry) => a.name;

const openApp = defineTool<{ name: string }>({
  name: "open_app",
  description:
    "Launch an installed app by name (fuzzy matched), e.g. \"spotify\", \"vs code\", \"settings\". For websites, files and folders use open_target; to switch to an app that is already open use focus_window.",
  parameters: {
    type: "object",
    properties: {
      name: { type: "string" },
    },
    required: ["name"],
  },
  risk: "safe",
  label: (a) => `Opening ${String(a.name ?? "app")}`,
  timeoutMs: 60_000,
  async run(a, ctx) {
    const q = cleanQuery(String(a.name ?? ""));
    if (!q) throw new ToolError("Which app should I open?");
    appIndex.configure(ctx.dataDir, ctx.log);
    let idx;
    try {
      idx = await appIndex.get();
    } catch (e) {
      throw new ToolError(`Couldn't read the list of installed apps: ${errMsg(e)}`);
    }
    let res: Resolution = resolveApp(q, idx.apps);
    // Miss or weak match → the app may be newly installed: rebuild once (if the index isn't brand new) and retry.
    if (res.kind !== "launch" && appIndex.ageMs() > 60_000) {
      try {
        idx = await appIndex.rebuild();
        res = resolveApp(q, idx.apps);
      } catch (e) {
        ctx.log.warn("app index rebuild failed", { error: errMsg(e) });
      }
    }
    if (res.kind === "none") {
      if (res.options.length) throw new ToolError(`No app named "${a.name}". Closest: ${res.options.map(describeApp).join(", ")}.`);
      throw new ToolError(`No installed app matches "${a.name}".`);
    }
    if (res.kind === "ambiguous") {
      return `"${a.name}" is ambiguous; nothing was opened. Did you mean: ${res.options.map(describeApp).join(", ")}? Call open_app again with the exact name.`;
    }
    try {
      await launchApp(res.app);
    } catch (e) {
      throw new ToolError(`Found ${res.app.name} but couldn't launch it: ${errMsg(e)}`);
    }
    return `Opened ${res.app.name}.`;
  },
});

export const pcTools: ToolDef[] = [openApp as ToolDef, ...desktopTools, ...systemTools, ...fileTools];

/** Startup: point caches at <dataDir>/cache and (re)build the app index in the background if stale. Never throws. */
export async function warmPcTools(dataDir: string, log: Logger): Promise<void> {
  try {
    setPsCacheDir(path.join(dataDir, "cache"));
    psw.setLogger(log.child("psworker"));
    appIndex.configure(dataDir, log.child("apps"));
    if (appIndex.ageMs() > 24 * 3600_000) {
      void appIndex.rebuild().catch((e) => log.warn("app index build failed", { error: errMsg(e) }));
    }
  } catch (e) {
    log.warn("warmPcTools failed", { error: errMsg(e) });
  }
}
