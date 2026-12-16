/**
 * Temp folders for tests that are removed when the test file is done (they used to pile up in %TEMP%: ~3,900
 * folders, 780 MB). Removal runs as the test process exits, after every test and after() hook (a sweep in an
 * after() hook could pull files from under a core that a later hook shuts down). A folder Windows still holds open
 * then (a SQLite file a test never closed) is removed by a small detached process once this one has gone.
 */
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const made = new Set<string>();

/** fs.mkdtempSync under the system temp folder, removed when this test file's process exits. */
export function tempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  made.add(dir);
  return dir;
}

function sweep(): void {
  for (const d of made) {
    try {
      fs.rmSync(d, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
      made.delete(d);
    } catch {
      /* still open: left for the detached sweep */
    }
  }
}

process.on("exit", () => {
  sweep();
  if (!made.size) return;
  // Files this process still had open are released once it has gone; delete them from outside.
  const script = `setTimeout(()=>{for(const d of JSON.parse(process.argv[1]))try{require("fs").rmSync(d,{recursive:true,force:true,maxRetries:10,retryDelay:200})}catch{}},500)`;
  try {
    spawn(process.execPath, ["-e", script, JSON.stringify([...made])], { detached: true, stdio: "ignore", windowsHide: true }).unref();
  } catch {
    /* best effort */
  }
});
