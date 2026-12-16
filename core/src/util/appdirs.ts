/**
 * Where Argus keeps its things on this PC. Until 1.20 the app was called Jarvis and every folder carried that name.
 * A PC that already has one of those folders goes on using it (its chats, settings and sign-ins are in there, and
 * some of them can't be moved while a browser or the app runs); a PC without it gets the Argus name. The old folder
 * always wins, so a stray new one can never hide the real data. desktop/src-tauri/src/config.rs `named_dir` follows
 * the same rule: change both together.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

type Exists = (p: string) => boolean;

/** `<base>\Jarvis<suffix>` when it's there, else `<base>\Argus<suffix>`. */
export function namedDir(base: string, suffix = "", exists: Exists = fs.existsSync): string {
  const old = path.join(base, `Jarvis${suffix}`);
  return exists(old) ? old : path.join(base, `Argus${suffix}`);
}

export function roamingAppData(env: NodeJS.ProcessEnv = process.env): string {
  return env.APPDATA || path.join(os.homedir(), "AppData", "Roaming");
}

export function localAppData(env: NodeJS.ProcessEnv = process.env): string {
  return env.LOCALAPPDATA || path.join(os.homedir(), "AppData", "Local");
}

/** App data: the database, settings, voice models, logs. */
export function dataDirDefault(env: NodeJS.ProcessEnv = process.env, exists: Exists = fs.existsSync): string {
  return namedDir(roamingAppData(env), "", exists);
}

/** The folder in Documents that reports, receipts and drafts go in. */
export function documentsAppDir(docs: string, exists: Exists = fs.existsSync): string {
  return namedDir(docs, "", exists);
}
