/** Download voice models into <dataDir>/models. Usage: node --experimental-strip-types scripts/voice-install.ts [dataDir] */
import { ModelManager } from "../src/voice/models.ts";
import { createLogger } from "../src/util/log.ts";
import { dataDirDefault } from "../src/util/appdirs.ts";

const dataDir = process.argv[2] ?? dataDirDefault();
const mm = new ModelManager({ dataDir, log: createLogger("voice-install") });
let last = "";
const t0 = Date.now();
await mm.installMissing((s) => {
  const line = s.map((m) => `${m.id}:${m.state}${m.progress !== undefined ? ` ${(m.progress * 100).toFixed(0)}%` : ""}`).join("  ");
  if (line !== last) {
    last = line;
    console.log(`[${((Date.now() - t0) / 1000).toFixed(0)}s] ${line}`);
  }
});
console.log("done", JSON.stringify(mm.status()));
