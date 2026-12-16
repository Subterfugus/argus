/**
 * Where agent transcripts live, and which ones changed recently.
 *   Claude Code: every sign-in folder in the user's home that has a projects/ folder (~/.claude, ~/.claude_second,
 *                ~/.claude-<name>, and CLAUDE_CONFIG_DIR): projects/<cwd as dashes>/<session>.jsonl, and a
 *                subagent's projects/<…>/<session>/subagents/agent-<id>.jsonl (+ agent-<id>.meta.json).
 *   Codex:       CODEX_HOME or ~/.codex: sessions/YYYY/MM/DD/rollout-*.jsonl (the last few days' folders).
 *   Both:        and every sign-in folder T3 Code's settings name (signins.ts), wherever it is.
 * Argus's own Claude and Codex sessions use their own folders under %APPDATA%\Argus, so they never show up.
 */
import fs from "node:fs/promises";
import { existsSync, readdirSync, statSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { defaultDir, fallbackLabel, readT3SignIns, sameDir, t3Settings, type SignInTool } from "./signins.ts";

export interface ClaudeRoot {
  /** <config dir>/projects */
  projects: string;
  /** The sign-in folder's name without its dot when it isn't the default one ("claude_second"). */
  account?: string;
  /** Its name to show ("Claude 2"), only when this PC has more than one Claude sign-in. */
  signIn?: string;
}

export interface CodexRoot {
  /** <codex home>/sessions */
  sessions: string;
  /** Its name to show, only when this PC has more than one Codex sign-in. */
  signIn?: string;
}

export interface Roots {
  claude: ClaudeRoot[];
  codex: CodexRoot[];
}

const isDir = (dir: string) => {
  try {
    return statSync(dir).isDirectory();
  } catch {
    return false;
  }
};

/**
 * Every sign-in folder with transcripts: ~/.claude, ~/.claude_* and ~/.claude-*, CLAUDE_CONFIG_DIR, CODEX_HOME or
 * ~/.codex, and every Claude and Codex folder T3 Code's settings name (so one kept anywhere is found too). Each is
 * named as T3 Code names it, when there is more than one for that tool.
 */
export function defaultRoots(home = os.homedir(), settingsFile = t3Settings()): Roots {
  const t3 = readT3SignIns(settingsFile, home);
  const labelOf = (tool: SignInTool, dir: string) => t3.find((s) => s.tool === tool && sameDir(s.dir, dir))?.label ?? fallbackLabel(tool, dir, home);
  const claude: (ClaudeRoot & { label: string })[] = [];
  const add = (dir: string) => {
    const projects = path.join(dir, "projects");
    if (claude.some((c) => sameDir(c.projects, projects)) || !isDir(projects)) return;
    const name = path.basename(dir).replace(/^\./, "");
    claude.push({ projects, ...(name && name !== "claude" ? { account: name } : {}), label: labelOf("claude", dir) });
  };
  add(path.join(home, ".claude"));
  try {
    for (const e of readdirSync(home, { withFileTypes: true })) if (e.isDirectory() && /^\.claude[_-]/.test(e.name)) add(path.join(home, e.name));
  } catch {}
  if (process.env.CLAUDE_CONFIG_DIR) add(process.env.CLAUDE_CONFIG_DIR);
  for (const s of t3) if (s.tool === "claude") add(s.dir);

  const codex: (CodexRoot & { label: string })[] = [];
  const addCodex = (dir: string) => {
    const sessions = path.join(dir, "sessions");
    if (codex.some((c) => sameDir(c.sessions, sessions)) || !existsSync(sessions)) return;
    codex.push({ sessions, label: labelOf("codex", dir) });
  };
  addCodex(defaultDir("codex", home));
  for (const s of t3) if (s.tool === "codex") addCodex(s.dir);

  // One sign-in for a tool needs no name.
  return {
    claude: claude.map(({ label, ...r }) => (claude.length > 1 ? { ...r, signIn: label } : r)),
    codex: codex.map(({ label, ...r }) => (codex.length > 1 ? { ...r, signIn: label } : r)),
  };
}

export interface Found {
  file: string;
  source: "claude" | "subagent" | "codex";
  mtimeMs: number;
  size: number;
  account?: string;
  /** The sign-in's name to show ("Claude 2"). */
  signIn?: string;
  /** A subagent's parent session transcript. */
  parentFile?: string;
  /** A subagent's agent-<id>.meta.json. */
  metaFile?: string;
}

async function entries(dir: string) {
  try {
    return await fs.readdir(dir, { withFileTypes: true });
  } catch {
    return [];
  }
}

async function statIf(file: string) {
  try {
    const st = await fs.stat(file);
    return st.isFile() ? st : null;
  } catch {
    return null;
  }
}

/** How far back a parent session may be quiet and still have a subagent working (a long foreground subagent). */
const SUBAGENT_PARENT_WINDOW = 6 * 3600_000;

const under = (file: string, dir: string) => {
  const rel = path.relative(dir, file);
  return !!rel && !rel.startsWith("..") && !path.isAbsolute(rel);
};

/** What a transcript path (reported by a folder watcher) is, or null when it isn't one the wall reads. */
export async function classify(file: string, roots: Roots): Promise<Found | null> {
  if (!file.endsWith(".jsonl")) return null;
  for (const root of roots.claude) {
    if (!under(file, root.projects)) continue;
    const parts = path.relative(root.projects, file).split(/[\\/]/);
    const account = { ...(root.account ? { account: root.account } : {}), ...(root.signIn ? { signIn: root.signIn } : {}) };
    // <project>/<session>.jsonl
    if (parts.length === 2) {
      const st = await statIf(file);
      return st ? { file, source: "claude", mtimeMs: st.mtimeMs, size: st.size, ...account } : null;
    }
    // <project>/<session>/subagents/agent-<id>.jsonl
    if (parts.length === 4 && parts[2] === "subagents") {
      const st = await statIf(file);
      if (!st) return null;
      const dir = path.join(root.projects, parts[0]!);
      return {
        file,
        source: "subagent",
        mtimeMs: st.mtimeMs,
        size: st.size,
        parentFile: path.join(dir, `${parts[1]}.jsonl`),
        metaFile: path.join(dir, parts[1]!, "subagents", `${parts[3]!.slice(0, -6)}.meta.json`),
        ...account,
      };
    }
    return null;
  }
  for (const { sessions, signIn } of roots.codex) {
    if (!under(file, sessions) || !path.basename(file).startsWith("rollout-")) continue;
    const st = await statIf(file);
    return st ? { file, source: "codex", mtimeMs: st.mtimeMs, size: st.size, ...(signIn ? { signIn } : {}) } : null;
  }
  return null;
}

/** Transcripts changed since `since` (epoch ms). Reads directory listings and file stats only. */
export async function discover(roots: Roots, since: number, now = Date.now()): Promise<Found[]> {
  const out: Found[] = [];
  for (const root of roots.claude) {
    const account = { ...(root.account ? { account: root.account } : {}), ...(root.signIn ? { signIn: root.signIn } : {}) };
    for (const proj of await entries(root.projects)) {
      if (!proj.isDirectory()) continue;
      const dir = path.join(root.projects, proj.name);
      const list = await entries(dir);
      const files = new Map<string, number>(); // session id → mtime
      for (const e of list) {
        if (!e.isFile() || !e.name.endsWith(".jsonl")) continue;
        const file = path.join(dir, e.name);
        const st = await statIf(file);
        if (!st) continue;
        files.set(e.name.slice(0, -6), st.mtimeMs);
        if (st.mtimeMs >= since) out.push({ file, source: "claude", mtimeMs: st.mtimeMs, size: st.size, ...account });
      }
      for (const e of list) {
        if (!e.isDirectory()) continue;
        const parentMtime = files.get(e.name);
        if (parentMtime === undefined || parentMtime < now - SUBAGENT_PARENT_WINDOW) continue;
        const sub = path.join(dir, e.name, "subagents");
        for (const f of await entries(sub)) {
          if (!f.isFile() || !f.name.endsWith(".jsonl")) continue;
          const file = path.join(sub, f.name);
          const st = await statIf(file);
          if (!st || st.mtimeMs < since) continue;
          out.push({
            file,
            source: "subagent",
            mtimeMs: st.mtimeMs,
            size: st.size,
            parentFile: path.join(dir, `${e.name}.jsonl`),
            metaFile: path.join(sub, `${f.name.slice(0, -6)}.meta.json`),
            ...account,
          });
        }
      }
    }
  }
  for (const { sessions, signIn } of roots.codex) {
    // Rollouts are filed by the day they started: look at the last three days' folders.
    for (let d = 0; d < 3; d++) {
      const day = new Date(now - d * 86_400_000);
      const dir = path.join(sessions, String(day.getFullYear()), String(day.getMonth() + 1).padStart(2, "0"), String(day.getDate()).padStart(2, "0"));
      for (const e of await entries(dir)) {
        if (!e.isFile() || !e.name.endsWith(".jsonl")) continue;
        const file = path.join(dir, e.name);
        const st = await statIf(file);
        if (st && st.mtimeMs >= since) out.push({ file, source: "codex", mtimeMs: st.mtimeMs, size: st.size, ...(signIn ? { signIn } : {}) });
      }
    }
  }
  return out;
}
