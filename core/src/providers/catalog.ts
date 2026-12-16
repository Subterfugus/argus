/**
 * Model catalog and autonomy tiers. The main local model is whatever GGUF the core-managed llama-server
 * runs (paths in Settings.localLlm); Ollama provides the fast router + embeddings.
 */
import type { AutonomyTier, ProviderId } from "@jarvis/protocol";

export interface LocalModelSpec {
  id: string;
  label: string;
  /** approximate download size in bytes (for UI before pull) */
  sizeBytes: number;
  /** "chat" models are candidates for Settings.model; others are infrastructure. */
  role: "chat" | "fast" | "embed";
  recommended?: boolean;
  /** think value for voice turns ("low" for gpt-oss which can't fully disable thinking). */
  think?: boolean | "low" | "medium" | "high";
  numCtx?: number;
  vision?: boolean;
}

/**
 * Recommended extra chat models for the secondary "ollama" provider (none by default: the main local
 * model runs on the core-managed llama-server, see llamaserver.ts and docs/research.md §1b).
 */
export const LOCAL_RECOMMENDED: LocalModelSpec[] = [];

export const DEFAULT_FAST_MODEL = "qwen3.5:2b-q4_K_M";
export const DEFAULT_EMBED_MODEL = "embeddinggemma-2:270m-q8_0-text";

export const LOCAL_INFRA: LocalModelSpec[] = [
  { id: DEFAULT_FAST_MODEL, label: "Qwen 3.5 2B (fast)", sizeBytes: 1.9e9, role: "fast", think: false, numCtx: 4096 },
  { id: DEFAULT_EMBED_MODEL, label: "EmbeddingGemma 2 (memory)", sizeBytes: 3.04e8, role: "embed" },
];

/** Ollama models that setup.install pulls: the fast router model + the embedding model. */
export function requiredOllamaModels(fastModel: string): string[] {
  return [fastModel || DEFAULT_FAST_MODEL, DEFAULT_EMBED_MODEL];
}

export function localSpec(id: string): LocalModelSpec | undefined {
  return [...LOCAL_RECOMMENDED, ...LOCAL_INFRA].find((m) => m.id === id);
}

export const CLAUDE_MODELS: { id: string; label: string }[] = [
  { id: "claude-opus-5-5", label: "Claude Opus 5.5" },
  { id: "claude-fable-5-2", label: "Claude Fable 5.2" },
  { id: "claude-sonnet-5-5", label: "Claude Sonnet 5.5" },
  { id: "claude-haiku-5-5", label: "Claude Haiku 5.5" },
];

/** Fallback when Argus' Codex model cache is unavailable. */
export const CODEX_MODELS_FALLBACK: { id: string; label: string }[] = [
  { id: "gpt-6.2-sol", label: "GPT-6.2 Sol" },
  { id: "gpt-6.2-astra", label: "GPT-6.2 Astra" },
  { id: "gpt-6.1-terra", label: "GPT-6.1 Terra" },
];

/**
 * Autonomy tier per model. Frontier = Claude opus-family and fable-family models, and GPT models
 * ending in -sol, -terra or -astra.
 * Everything else (local models, Sonnet, Haiku, luna, …) is standard.
 */
export function modelTier(provider: ProviderId, model: string): AutonomyTier {
  const m = model.toLowerCase();
  if (provider === "claude") return /(^|[-_])(opus|fable)/.test(m) || /^(opus|fable)/.test(m) ? "frontier" : "standard";
  if (provider === "codex") return /^gpt-.*-(sol|terra|astra)(\b|$)/.test(m) ? "frontier" : "standard";
  return "standard"; // local + ollama models are always standard tier
}

export function prettyLocalLabel(id: string): string {
  const spec = localSpec(id);
  if (spec) return spec.label;
  const [name, tag] = id.split(":");
  const base = name.split("/").pop()!.replace(/[-_]/g, " ");
  return tag && tag !== "latest" ? `${base} ${tag.split("-")[0]}` : base;
}
