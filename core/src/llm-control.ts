/**
 * "Unload the model now" (llm.status / llm.unload / llm.resume): frees Argus's own llama-server and the Ollama
 * helper models it uses, for another GPU/RAM-heavy app (ComfyUI, a game). Unload is not disable: no setting
 * changes, and the next use loads them again, unless a "keep unloaded" hold (memory only) is on.
 */
import type { LlmLoadStatus } from "@jarvis/protocol";
import type { Logger } from "./util/log.ts";
import { errMsg, sleep } from "./util/misc.ts";

/** What LocalModels needs from LlamaServer (a fake in tests). */
export interface LlamaControl {
  state(): LlmLoadStatus["llama"]["state"];
  loaded(): boolean;
  external(): boolean;
  cpuModel(): boolean;
  unload(): Promise<boolean>;
  setHold(until: number | null | false): void;
  held(): { until: number | null } | null;
}

export interface LocalModelsDeps {
  llama: LlamaControl;
  log: Logger;
  /** Ollama's base URL. */
  ollamaUrl: string;
  /** The Ollama models Argus itself uses (fast model, embeddings, the chat model if Ollama is the brain). */
  ollamaModels: () => string[];
  /** Pretty name of the model that is (or would be) loaded. */
  modelLabel: () => string;
  /** Approximate memory the loaded profile holds. */
  footprint: () => { vramMiB: number; ramMiB: number };
  /** A reply or background job is using the model. */
  busy: () => boolean;
  /** Stop every reply in progress, queued messages and background jobs. */
  stopAll: () => void;
  emit: (s: LlmLoadStatus) => void;
  fetch?: typeof fetch;
  /** How long a forced unload waits for stopped replies to let go (ms). */
  settleMs?: number;
}

/** "embeddinggemma" and "embeddinggemma:latest" are the same Ollama model. */
export function sameOllamaModel(a: string, b: string): boolean {
  const n = (s: string) => (s.includes(":") ? s : `${s}:latest`).toLowerCase();
  return n(a) === n(b);
}

interface PsModel {
  name?: string;
  model?: string;
  size?: number;
  size_vram?: number;
}

export class LocalModels {
  private holdTimer: NodeJS.Timeout | null = null;

  constructor(private d: LocalModelsDeps) {}

  private get http(): typeof fetch {
    return this.d.fetch ?? fetch;
  }

  /** Argus's models that Ollama has in memory now (never the user's other models). */
  async ollamaLoaded(): Promise<{ id: string; vramMiB: number; ramMiB: number }[]> {
    const ours = this.d.ollamaModels().filter(Boolean);
    if (!ours.length) return [];
    try {
      const r = await this.http(`${this.d.ollamaUrl}/api/ps`, { signal: AbortSignal.timeout(2000) });
      if (!r.ok) return [];
      const j = (await r.json()) as { models?: PsModel[] };
      const out: { id: string; vramMiB: number; ramMiB: number }[] = [];
      for (const m of j.models ?? []) {
        const id = m.name || m.model || "";
        if (!id || !ours.some((o) => sameOllamaModel(o, id))) continue;
        const size = Math.max(0, m.size ?? 0);
        const vram = Math.min(size, Math.max(0, m.size_vram ?? 0));
        out.push({ id, vramMiB: Math.round(vram / 1048576), ramMiB: Math.round((size - vram) / 1048576) });
      }
      return out;
    } catch {
      return []; // Ollama not running: nothing of ours is loaded there
    }
  }

  async status(): Promise<LlmLoadStatus> {
    const l = this.d.llama;
    const state = l.state();
    const llama: LlmLoadStatus["llama"] = { state };
    if (l.external()) {
      llama.external = true;
    } else if (l.loaded()) {
      llama.model = this.d.modelLabel();
      llama.onCpu = l.cpuModel();
      const f = this.d.footprint();
      if (f.vramMiB) llama.vramMiB = f.vramMiB;
      if (f.ramMiB) llama.ramMiB = f.ramMiB;
    }
    const hold = l.held();
    return { llama, ollama: await this.ollamaLoaded(), busy: this.d.busy(), ...(hold ? { hold } : {}) };
  }

  /** Push the current status to the UIs. */
  async publish(): Promise<LlmLoadStatus> {
    const s = await this.status();
    this.d.emit(s);
    return s;
  }

  /** Ask Ollama to drop one model now (what `ollama stop` does). Embedding-only models refuse /api/generate. */
  private async ollamaStop(id: string): Promise<void> {
    const post = (path: string, body: unknown) =>
      this.http(`${this.d.ollamaUrl}${path}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body), signal: AbortSignal.timeout(5000) });
    try {
      const r = await post("/api/generate", { model: id, keep_alive: 0 });
      if (r.ok) return;
      const e = await post("/api/embed", { model: id, input: [], keep_alive: 0 });
      if (!e.ok) this.d.log.warn("Ollama didn't unload a model", { model: id, status: e.status });
    } catch (err) {
      this.d.log.warn("couldn't unload an Ollama model", { model: id, err: errMsg(err) });
    }
  }

  async unload(p: { force?: boolean; holdMinutes?: number } = {}): Promise<{ ok: boolean; busy?: boolean; status: LlmLoadStatus }> {
    if (this.d.busy()) {
      if (!p.force) return { ok: false, busy: true, status: await this.status() };
      this.d.stopAll();
      const deadline = Date.now() + (this.d.settleMs ?? 5000);
      while (this.d.busy() && Date.now() < deadline) await sleep(50);
    }
    // Hold first, so nothing reloads it between the unload and the hold.
    const mins = Number(p.holdMinutes ?? 0);
    if (mins === -1) this.setHold(null);
    else if (Number.isFinite(mins) && mins > 0) this.setHold(Date.now() + Math.min(mins, 7 * 24 * 60) * 60_000);
    await this.d.llama.unload();
    for (const m of await this.ollamaLoaded()) await this.ollamaStop(m.id);
    return { ok: true, status: await this.publish() };
  }

  resume(): Promise<LlmLoadStatus> {
    this.setHold(false);
    return this.publish();
  }

  private setHold(until: number | null | false): void {
    this.d.llama.setHold(until);
    if (this.holdTimer) clearTimeout(this.holdTimer);
    this.holdTimer = null;
    // Tell the UIs when a timed hold ends by itself.
    if (typeof until === "number") {
      this.holdTimer = setTimeout(() => void this.publish(), Math.max(0, until - Date.now()) + 500);
      this.holdTimer.unref();
    }
  }

  dispose(): void {
    if (this.holdTimer) clearTimeout(this.holdTimer);
  }
}
