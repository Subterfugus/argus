/**
 * The names of this PC's Claude Code and Codex sign-ins, as T3 Code shows them ("Claude 1", "Claude 2").
 *
 * T3 Code keeps one provider instance per sign-in in %USERPROFILE%\.t3\userdata\settings.json (read-only here,
 * like its database in t3map.ts): providerInstances.<id> = { driver: "claudeAgent" | "codex" | …, displayName,
 * enabled, config: { homePath } }. An instance without a homePath uses the tool's default folder (~/.claude,
 * ~/.codex). Disabled instances are left out. Like the database, the file's shape is T3's own: anything odd just
 * gives no names, and the wall falls back to "Claude" for ~/.claude and a tidy form of any other folder's name.
 */
import { readFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

export type SignInTool = "claude" | "codex";

export interface SignIn {
  tool: SignInTool;
  /** The sign-in's config folder (~/.claude_second). */
  dir: string;
  /** T3 Code's name for it. */
  label: string;
}

export function t3Settings(): string {
  const home = process.env.T3CODE_HOME || path.join(os.homedir(), ".t3");
  return path.join(home, "userdata", "settings.json");
}

const DRIVERS: Record<string, SignInTool> = { claudeAgent: "claude", claude: "claude", claudeCode: "claude", codex: "codex" };

/** The default config folder of each tool. */
export function defaultDir(tool: SignInTool, home = os.homedir()): string {
  return tool === "claude" ? path.join(home, ".claude") : process.env.CODEX_HOME || path.join(home, ".codex");
}

export const sameDir = (a: string, b: string) => path.resolve(a).toLowerCase() === path.resolve(b).toLowerCase();

/** The enabled Claude and Codex sign-ins T3 Code knows about, in its settings' order. */
export function readT3SignIns(file = t3Settings(), home = os.homedir()): SignIn[] {
  let j: unknown;
  try {
    j = JSON.parse(readFileSync(file, "utf8"));
  } catch {
    return [];
  }
  const instances = j && typeof j === "object" ? (j as Record<string, unknown>).providerInstances : undefined;
  if (!instances || typeof instances !== "object") return [];
  const out: SignIn[] = [];
  for (const v of Object.values(instances as Record<string, unknown>)) {
    if (!v || typeof v !== "object") continue;
    const inst = v as Record<string, unknown>;
    const tool = DRIVERS[String(inst.driver ?? "")];
    if (!tool || inst.enabled === false) continue;
    const label = typeof inst.displayName === "string" ? inst.displayName.replace(/\s+/g, " ").trim().slice(0, 40) : "";
    const cfg = inst.config && typeof inst.config === "object" ? (inst.config as Record<string, unknown>) : {};
    const homePath = typeof cfg.homePath === "string" && cfg.homePath.trim() ? cfg.homePath.trim() : "";
    const dir = homePath ? path.resolve(homePath.replace(/^~(?=$|[\\/])/, home)) : defaultDir(tool, home);
    // Two instances on one folder: the first one's name wins.
    if (out.some((s) => s.tool === tool && sameDir(s.dir, dir))) continue;
    out.push({ tool, dir, label: label || fallbackLabel(tool, dir, home) });
  }
  return out;
}

/** "Claude" for ~/.claude, "Codex" for ~/.codex; "Claude second" for ~/.claude_second, "Work" for D:\work. */
export function fallbackLabel(tool: SignInTool, dir: string, home = os.homedir()): string {
  if (sameDir(dir, defaultDir(tool, home))) return tool === "claude" ? "Claude" : "Codex";
  const words = path
    .basename(path.resolve(dir))
    .replace(/^\.+/, "")
    .split(/[\s._-]+/)
    .filter(Boolean)
    .join(" ")
    .slice(0, 40);
  if (!words) return tool === "claude" ? "Claude" : "Codex";
  return words[0]!.toUpperCase() + words.slice(1);
}
