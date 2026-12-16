import type { ChatMessage, ConversationSummary, ProviderId, ProviderInfo, Settings } from "@jarvis/protocol";

export interface ModelChoice {
  provider: ProviderId;
  model: string;
}

/**
 * The model that will answer the next message in a chat (core's rule, model-choice.ts): a pinned chat
 * keeps its model, any other chat follows the default. Core reports this in the summary; for an unpinned
 * chat we read the default from settings so a change made anywhere shows at once. No chat = the default.
 */
export function effectiveChoice(conv: ConversationSummary | undefined, settings: Settings | null | undefined): ModelChoice | null {
  if (conv && conv.pinned !== false) return { provider: conv.provider, model: conv.model };
  return settings ? { provider: settings.provider, model: settings.model } : conv ? { provider: conv.provider, model: conv.model } : null;
}

/** A model's display name ("" model = that provider's default model). */
export function modelLabel(providers: ProviderInfo[], choice: ModelChoice | null | undefined): string {
  if (!choice) return "";
  const p = providers.find((x) => x.id === choice.provider);
  if (!choice.model) return p?.models[0]?.label ?? p?.label ?? choice.provider;
  return p?.models.find((m) => m.id === choice.model)?.label ?? choice.model;
}

/** What a reply's footer says answered it: the label core recorded (e.g. the CPU fallback), else the model's name. */
export function replyModelLabel(providers: ProviderInfo[], m: ChatMessage): string {
  if (m.modelLabel) return m.modelLabel;
  if (!m.model) return "";
  // The local model's id ("jarvis") says nothing; its live label could describe a different load than this reply's.
  if (m.provider === "local") return "Local model";
  return m.provider ? modelLabel(providers, { provider: m.provider, model: m.model }) : m.model;
}
