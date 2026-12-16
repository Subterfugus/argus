/**
 * Dev chat client: streams a reply from a running core to stdout.
 *   npm run chat -- "what's my CPU usage?" [--provider local|ollama|claude|codex] [--model id]
 *        [--conv <id>] [--data-dir <dir>] [--port 7717] [--approve | --deny] [--events] [--spawn]
 * --spawn starts a private core (with --data-dir, default a temp dir) instead of using a running one.
 */
import os from "node:os";
import path from "node:path";
import fs from "node:fs";
import { arg, chatTurn, CoreClient, defaultDataDir, flag, readToken, spawnCore } from "./lib.ts";

const text = process.argv.slice(2).filter((a, i, all) => !a.startsWith("--") && !(i > 0 && all[i - 1].startsWith("--") && !["--approve", "--deny", "--events", "--spawn"].includes(all[i - 1]))).join(" ");
if (!text) {
  console.error('usage: npm run chat -- "message" [--provider local] [--model id] [--spawn]');
  process.exit(2);
}

let dataDir = arg("data-dir") ?? defaultDataDir();
let stop: (() => Promise<void>) | null = null;
let port = Number(arg("port", "7717"));
if (flag("spawn")) {
  if (!arg("data-dir")) dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "jarvis-chat-"));
  const core = await spawnCore(dataDir, ["--no-voice"]);
  port = core.port;
  stop = core.stop;
}

const c = await CoreClient.connect(port, readToken(dataDir), "chat-cli");
const autoConfirm = flag("approve") ? true : flag("deny") ? false : null;
const r = await chatTurn(c, text, {
  conversationId: arg("conv"),
  provider: arg("provider"),
  model: arg("model"),
  autoConfirm,
  onDelta: (d) => process.stdout.write(d),
  onEvent: (e) => {
    if (e.ev === "tool.update") process.stderr.write(`\n  [tool] ${e.data.call.name} ${e.data.call.status}${e.data.call.result ? ` → ${e.data.call.result.slice(0, 160).replace(/\n/g, " ")}` : ""}\n`);
    else if (e.ev === "confirm.request") process.stderr.write(`\n  [confirm] ${e.data.title} (${e.data.risk})${autoConfirm === null ? " — answer in the app, or rerun with --approve/--deny" : autoConfirm ? " — auto-approving" : " — auto-denying"}\n`);
    else if (flag("events") && e.ev !== "message.delta" && e.ev !== "stats") process.stderr.write(`  [ev] ${e.ev} ${JSON.stringify(e.data).slice(0, 200)}\n`);
  },
});
process.stdout.write("\n");
process.stderr.write(`\n— conv ${r.conversationId} · TTFT ${r.ttftMs ? Math.round(r.ttftMs) + " ms" : "n/a"} · total ${Math.round(r.totalMs)} ms · tools: ${r.tools.map((t) => `${t.name}(${t.status})`).join(", ") || "none"}${r.error ? ` · error: ${r.error}` : ""}\n`);
c.close();
if (stop) await stop();
process.exit(r.error ? 1 : 0);
