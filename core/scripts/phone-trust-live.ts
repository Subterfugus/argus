/**
 * Live check of "Treat my phone like this PC" (Settings.trustPhone) against the running Argus.
 *   cd core; node --experimental-transform-types --no-warnings scripts/phone-trust-live.ts [--no-opus]
 * It pairs a throwaway phone to the running core, asks for one harmless PowerShell command (Write-Output) as that
 * phone, first on Haiku 5.5 and then on Opus 5.5, and reports who was asked. It changes no settings, and removes
 * its two chats and the test phone at the end.
 */
import WebSocket from "ws";
import { chatTurn, CoreClient, defaultDataDir, flag, readToken } from "./lib.ts";

const say = (...a: unknown[]) => console.log(...a);
const PROMPT = 'Use the run_powershell tool to run exactly this command: Write-Output "jarvis-trust-test". Then reply with its output only.';
const DEVICE = { id: `trust-live-${process.pid}`, name: "Trust test phone", kind: "android", appVersion: "test" };

/** A phone's connection: the TLS listener, a device token. The certificate is the core's own self-signed one. */
function phoneSocket(port: number): WebSocket {
  return new WebSocket(`wss://127.0.0.1:${port}/ws`, { rejectUnauthorized: false });
}

async function pairPhone(port: number, code: string): Promise<string> {
  const ws = phoneSocket(port);
  return new Promise((resolve, reject) => {
    ws.once("open", () => ws.send(JSON.stringify({ t: "pair", code, device: DEVICE })));
    ws.once("error", reject);
    ws.on("message", (raw) => {
      const m = JSON.parse(raw.toString());
      if (m.t === "paired") resolve(m.token);
    });
    ws.once("close", (c, r) => reject(new Error(`pairing closed ${c} ${r}`)));
  });
}

/** The same surface chatTurn uses (rpc, on), over a phone's connection. */
async function phoneClient(port: number, token: string) {
  const ws = phoneSocket(port);
  const pending = new Map<string, { resolve: (v: unknown) => void; reject: (e: Error) => void }>();
  let handlers: ((e: any) => void)[] = [];
  let seq = 0;
  await new Promise<void>((resolve, reject) => {
    ws.once("open", () => ws.send(JSON.stringify({ t: "hello", protocol: 1, token, device: DEVICE })));
    ws.once("error", reject);
    ws.once("close", (c, r) => reject(new Error(`closed ${c} ${r}`)));
    ws.on("message", (raw) => {
      const m = JSON.parse(raw.toString());
      if (m.t === "welcome") resolve();
      else if (m.t === "rpc.result") {
        const p = pending.get(m.id);
        pending.delete(m.id);
        if (p) m.ok ? p.resolve(m.result) : p.reject(new Error(m.error));
      } else if (m.t === "ev") for (const h of handlers) h(m);
    });
  });
  return {
    rpc: (method: string, params: unknown = {}) =>
      new Promise<any>((resolve, reject) => {
        const id = `p${++seq}`;
        pending.set(id, { resolve, reject });
        ws.send(JSON.stringify({ t: "rpc", id, method, params }));
      }),
    on: (h: (e: any) => void) => (handlers.push(h), () => void (handlers = handlers.filter((x) => x !== h))),
    close: () => ws.close(),
  };
}

const desk = await CoreClient.connect(7717, readToken(defaultDataDir()), "phone-trust-live");
const settings = await desk.rpc("settings.get");
say(`running Argus ${desk.welcome?.coreVersion ?? "?"}: autonomy ${settings.autonomy}, trustPhone ${settings.trustPhone}, phoneApproval ${settings.phoneApproval}`);
const pairing = await desk.rpc("pairing.create");
const token = await pairPhone(pairing.payload.port, pairing.payload.code);
const phone = await phoneClient(pairing.payload.port, token);
say("paired a test phone");
const convs: string[] = [];
let failed = false;
const check = (ok: boolean, what: string) => {
  say(`${ok ? "ok  " : "FAIL"} ${what}`);
  if (!ok) failed = true;
};

async function ask(model: string) {
  const cards: any[] = [];
  let refused = "";
  const r = await chatTurn(phone as never, PROMPT, {
    provider: "claude",
    model,
    onEvent: (e: any) => {
      if (e.ev !== "confirm.request") return;
      cards.push(e.data);
      // The phone answers its own card.
      phone.rpc("confirm.respond", { confirmId: e.data.confirmId, approved: true }).catch((err: Error) => {
        refused = err.message;
        void desk.rpc("confirm.respond", { confirmId: e.data.confirmId, approved: false });
      });
    },
  });
  convs.push(r.conversationId);
  const ps = r.tools.find((t) => t.name === "run_powershell");
  say(`\n${model}: ${cards.length} card(s)${cards[0] ? ` (approveOn ${cards[0].approveOn})` : ""}; run_powershell ${ps?.status ?? "not called"}; reply: ${r.text.trim().slice(0, 80)}${r.error ? ` (error: ${r.error})` : ""}`);
  return { cards, refused, ran: ps?.status === "done" && /jarvis-trust-test/.test(ps.result ?? "") };
}

try {
  const trusted = settings.trustPhone !== false;
  const h = await ask("claude-haiku-5-5");
  if (trusted && settings.autonomy === "auto") {
    check(h.cards.length === 1 && h.cards[0].approveOn === "any", "Haiku asks first, and the phone's card can approve");
    check(!/another device/.test(h.cards[0]?.detail ?? ""), "the card doesn't send it to the PC");
    check(!h.refused, `the phone's own yes was accepted${h.refused ? ` (refused: ${h.refused})` : ""}`);
    check(h.ran, "the command ran");
  }
  if (!flag("no-opus")) {
    const o = await ask("claude-opus-5-5");
    if (trusted && (settings.autonomy === "auto" || settings.autonomy === "full")) {
      check(o.cards.length === 0, "Opus runs it for the phone without a card");
      check(o.ran, "the command ran");
    }
  }
} finally {
  for (const id of convs) await desk.rpc("conversations.delete", { id }).catch(() => {});
  phone.close();
  await desk.rpc("devices.revoke", { id: DEVICE.id });
  const left = (await desk.rpc("devices.list")).some((d: { id: string }) => d.id === DEVICE.id);
  say(left ? "\n!! the test phone is still paired" : "\ntest phone and its chats removed");
  desk.close();
}
process.exit(failed ? 1 : 0);
