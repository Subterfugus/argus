/**
 * search_my_files (answers from the user's own documents, with the file and page/section cited) and the
 * files.* RPCs for Settings → My files.
 */
import path from "node:path";
import type { Hub, Client } from "../server.ts";
import { defineTool, ToolError, type ToolDef } from "../tools/types.ts";
import { truncate } from "../util/misc.ts";
import type { FileIndex, SearchHit } from "./index.ts";

/** A link the desktop chat opens with files.open (the file in its own app). */
export function fileLink(p: string): string {
  return `jarvis-file:${encodeURIComponent(p)}`;
}

const day = (ms: number) => new Date(ms).toLocaleDateString("en-GB", { day: "numeric", month: "short", year: "numeric" });

/** The best ~450 characters of a chunk for the query: the window with the most query words. */
export function snippet(text: string, query: string, max = 450): string {
  const t = text.replace(/\s+/g, " ").trim();
  if (t.length <= max) return t;
  const words = (query.toLowerCase().match(/[\p{L}\p{N}]{3,}/gu) ?? []).slice(0, 12);
  const low = t.toLowerCase();
  let best = 0;
  let bestScore = -1;
  for (let i = 0; i < t.length - max / 2; i += 60) {
    const w = low.slice(i, i + max);
    const s = words.reduce((n, x) => n + (w.includes(x) ? 1 : 0), 0);
    if (s > bestScore) {
      bestScore = s;
      best = i;
    }
  }
  const start = best ? t.indexOf(" ", best) + 1 || best : 0;
  return `${start ? "…" : ""}${t.slice(start, start + max).trim()}${start + max < t.length ? "…" : ""}`;
}

/** The tool result: numbered sources, each with file name, place in the file, path, date, link and snippet. */
export function formatHits(query: string, hits: SearchHit[], info: { files: number; keywordOnly: boolean; voice: boolean }): string {
  if (!hits.length) return `Nothing in your indexed files matches "${query}" (${info.files.toLocaleString("en-US")} files indexed). Say so; don't guess.`;
  const head = `From your own files, ${hits.length} match${hits.length === 1 ? "" : "es"} for "${query}"${info.keywordOnly ? " (keyword search only right now)" : ""}:`;
  const body = hits.map((h, i) => {
    const name = path.basename(h.path);
    return [`[${i + 1}] ${name} (${h.loc})`, `    ${h.path}, changed ${day(h.mtime)}`, `    Open: [${name}](${fileLink(h.path)})`, `    "${snippet(h.text, query)}"`].join("\n");
  });
  const how = info.voice
    ? "Answer only from these passages. Say which file it came from by name (and the page or section if it helps)."
    : "Answer only from these passages and cite each fact with its file name and page/section, e.g. (Lease.pdf, page 3). Copy the Open link for the file you used so the user can open it. If they don't answer the question, say so.";
  return `${head}\n${body.join("\n")}\n${how}`;
}

export function fileSearchTool(index: () => FileIndex | null): ToolDef {
  return defineTool<{ query: string; limit?: number; folder?: string }>({
    name: "search_my_files",
    description:
      "Search the user's own documents and notes (folders they chose to index on this PC: PDF, Word, PowerPoint, Excel, text, Markdown). Returns passages with file, page/section and an open link. Use for anything they wrote or saved.",
    parameters: {
      type: "object",
      properties: {
        query: { type: "string", description: "What to look for, in plain words." },
        limit: { type: "integer", description: "Default 5, max 10." },
        folder: { type: "string", description: "Only inside this folder." },
      },
      required: ["query"],
    },
    risk: "safe",
    // Files can hold text someone else wrote (downloads, shared documents).
    untrusted: "your own files",
    label: (a) => `Searching your files for "${truncate(String(a.query ?? ""), 36)}"`,
    timeoutMs: 20_000,
    available: () => !!index(),
    async run(a, ctx) {
      const idx = index();
      if (!idx) throw new ToolError("File search isn't available on this PC.");
      const st = idx.status();
      if (!st.folders.length) throw new ToolError("No folders are indexed yet. The user can pick them in Settings → My files (Documents and Desktop are good starts).");
      const query = String(a.query ?? "").trim();
      if (!query) throw new ToolError("Empty query.");
      const k = Math.max(1, Math.min(10, Math.round(a.limit ?? 5)));
      const hits = await idx.search(query, k, a.folder ? { folder: a.folder } : {});
      let text = formatHits(query, hits, { files: st.files, keywordOnly: st.keywordOnly, voice: ctx.voice });
      if (st.queued > 0 || st.state === "scanning") text += `\n(Indexing isn't finished: ${st.queued.toLocaleString("en-US")} files still to read.)`;
      return { text, summary: `Searched your files for "${truncate(query, 60)}"`, noActivity: true };
    },
  });
}

/**
 * files.* RPCs: they reveal and change which folders are read. The desktop app, and a paired PC while
 * Settings.trustPcs is on (`admin`); files.open opens a file on this PC's screen, so it's the desktop app's only.
 */
export function registerFileRpc(h: Hub, index: () => FileIndex | null, openPath: (p: string) => Promise<void>, admin: (c: Client) => void): void {
  const local = (c: Client, onlyHere = false) => {
    if (onlyHere && c.auth !== "local") throw new Error("Only the desktop app can do that.");
    admin(c);
    const idx = index();
    if (!idx) throw new Error("File search isn't available on this PC.");
    return idx;
  };
  h.rpc("files.status", (_p, c) => local(c).status());
  h.rpc("files.setConfig", (p, c) => {
    const idx = local(c);
    return idx.setConfig({
      ...(Array.isArray(p?.folders) ? { folders: p.folders.map(String) } : {}),
      ...(Array.isArray(p?.exclude) ? { exclude: p.exclude.map(String) } : {}),
      ...(typeof p?.includeCode === "boolean" ? { includeCode: p.includeCode } : {}),
    });
  });
  h.rpc("files.rescan", async (_p, c) => {
    const idx = local(c);
    void idx.rescan();
    return idx.status();
  });
  h.rpc("files.open", async (p, c) => {
    const idx = local(c, true);
    const file = path.resolve(String(p?.path ?? ""));
    if (!idx.isIndexed(file)) throw new Error("That file isn't in your indexed folders.");
    await openPath(file);
    return { ok: true as const };
  });
}
