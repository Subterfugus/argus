/**
 * Read-aloud and live fact-check, wired to core in one place (so core.ts only creates this, registers its tools
 * and RPCs, and passes it spoken commands and barge-ins).
 */
import type { Client, Hub } from "../server.ts";
import type { Settings } from "@jarvis/protocol";
import type { Logger } from "../util/log.ts";
import type { ToolDef } from "../tools/types.ts";
import { ToolError } from "../tools/types.ts";
import type { VoiceService } from "./types.ts";
import { ReadAloud, readAloudTools, readLocalFile, type ReadStream } from "./readaloud.ts";
import { FactCheck, factCheckTool } from "./factcheck.ts";
import { guardedFetch } from "../tools/web/guard.ts";
import { extractReadable } from "../tools/web/html.ts";
import { searchWeb } from "../tools/web.ts";
import { assertNotSensitive, resolveUserPath } from "../tools/pc/files.ts";
import { extractFile } from "../docs/extract.ts";

export interface VoiceAssistDeps {
  log: Logger;
  hub: Hub;
  dataDir: string;
  settings(): Settings;
  voice(): VoiceService | null;
  /** A small, fast model with no tools (Claude Haiku or the lightest signed-in model). */
  ask(system: string, user: string, signal: AbortSignal): Promise<string>;
}

export class VoiceAssist {
  readonly reader: ReadAloud;
  readonly factCheck: FactCheck;
  readonly tools: ToolDef[];

  constructor(private readonly d: VoiceAssistDeps) {
    const local = (c: Client) => c.auth === "local" || c.device.kind === "pc";
    this.reader = new ReadAloud({
      log: d.log.child ? d.log.child("readaloud") : d.log,
      speech: (speed) => (d.voice()?.createSpeech({ target: "desktop", speed }) as ReadStream | undefined) ?? null,
      defaultSpeed: () => {
        const r = d.settings().persona?.speechRate;
        return typeof r === "number" && Number.isFinite(r) ? r : 1;
      },
      google: () => {
        const st = d.voice()?.googleStatus();
        return st && st.configured && st.speaking === "google" ? st : null;
      },
      endTurn: () => d.voice()?.endTurn(),
      onChange: (s) => d.hub.emit("readaloud.state", s, local),
    });
    this.factCheck = new FactCheck({
      log: d.log.child ? d.log.child("factcheck") : d.log,
      allowed: () => d.settings().voice?.factCheck === true,
      listen: (onHeard) => {
        const v = d.voice();
        if (!v?.listenAmbient) return "Voice isn't running on this PC.";
        return v.listenAmbient(onHeard);
      },
      ask: d.ask,
      search: async (q, signal) => (await searchWeb(q, 5, signal)).map((r) => ({ title: r.title, url: r.url, snippet: r.snippet })),
      page: async (url, signal) => {
        const r = await guardedFetch(url, { timeoutMs: 12_000, maxBytes: 1024 * 1024, signal });
        if (r.status >= 400 || !/html/i.test(r.contentType)) return "";
        return extractReadable(r.text).text.slice(0, 4000);
      },
      emit: (s) => d.hub.emit("factcheck.state", s, local),
    });
    this.tools = [
      ...readAloudTools({
        reader: this.reader,
        canSpeak: () => !!d.voice()?.canSpeakHere(),
        fetchHtml: async (url, signal) => {
          let u: URL;
          try {
            u = new URL(/^www\./i.test(url) ? `https://${url}` : url);
          } catch {
            throw new ToolError(`Not a valid URL: ${url}`);
          }
          if (u.protocol !== "http:" && u.protocol !== "https:") throw new ToolError("Only http and https pages can be read aloud.");
          const r = await guardedFetch(u.toString(), { timeoutMs: 20_000, maxBytes: 3 * 1024 * 1024, signal });
          if (r.status >= 400) throw new ToolError(`${u.hostname} returned HTTP ${r.status}.`);
          if (!/html|xml|text/i.test(r.contentType) && r.contentType) throw new ToolError(`That link is a ${r.contentType.split(";")[0]} file, not a page I can read aloud.`);
          if (/text\/plain/i.test(r.contentType)) return { html: `<html><body><pre>${r.text.replace(/</g, "&lt;")}</pre></body></html>`, url: r.url };
          return { html: r.text, url: r.url };
        },
        readFile: (p) =>
          readLocalFile(
            p,
            resolveUserPath,
            (full) => assertNotSensitive(full, d.dataDir),
            async (name, buf) => (await extractFile(name, "", buf)).text,
          ),
      }),
      factCheckTool(this.factCheck),
    ];
  }

  registerRpc(): void {
    const h = this.d.hub;
    const localOnly = (c: Client) => {
      if (c.auth !== "local" && c.device.kind !== "pc") throw new Error("Only the desktop app can do that.");
    };
    h.rpc("readaloud.status", () => this.reader.status());
    h.rpc("readaloud.control", (p, c) => {
      localOnly(c);
      if (p?.action) this.reader.control(p.action);
      return this.reader.status();
    });
    h.rpc("factcheck.status", () => this.factCheck.state());
    h.rpc("factcheck.start", (p, c) => {
      localOnly(c);
      return this.factCheck.start({ topic: typeof p?.topic === "string" ? p.topic : undefined, minutes: typeof p?.minutes === "number" ? p.minutes : undefined });
    });
    h.rpc("factcheck.stop", () => this.factCheck.stop());
    h.rpc("factcheck.dismiss", (_p, c) => {
      localOnly(c);
      return this.factCheck.dismiss();
    });
  }

  /** A spoken command: true when it was a read-aloud control and has been handled. */
  handleUtterance(text: string): boolean {
    return this.reader.handleUtterance(text);
  }

  /** The user interrupted Argus (wake word, talking over it). */
  bargeIn(): void {
    this.reader.interrupted();
  }

  /** Settings changed: a fact-check can't keep listening once it's turned off. */
  applySettings(): void {
    if (this.factCheck.active() && this.d.settings().voice?.factCheck !== true) this.factCheck.stop("Fact-check was turned off in Settings.");
  }

  dispose(): void {
    this.factCheck.stop();
    this.reader.control("stop");
  }
}
