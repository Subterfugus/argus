/**
 * THE rule for which model answers a turn. Every turn that goes through the chat engine (desktop chat,
 * Home, the overlay, wake word and push-to-talk, the briefing, routines, phone chats and phone voice, a
 * paired PC) resolves its model here, and conversation summaries report the same result, so every
 * picker shows the model that will really answer.
 *
 *   1. An explicit choice in the request (chat.send / chat.retry provider+model, or
 *      conversations.setModel) wins, and PINS the conversation to it.
 *   2. Else a pinned conversation keeps its own model.
 *   3. Else the global default (Settings.provider / Settings.model). Conversations nobody picked a model
 *      for follow the default, including when it changes later: voice, the overlay, Home, the briefing
 *      and routines never pick, so they always use the default.
 *
 * A provider named without a model gets that provider's default model (`providerDefault`).
 *
 * Not chat turns, and so not covered: phone calls (core.callBrainChoice: the fastest available brain,
 * for latency), memory extraction and titles (small helper models), and ask_frontier (a frontier model).
 */
import type { ProviderId } from "@jarvis/protocol";

export interface ModelChoice {
  provider: ProviderId;
  model: string;
}

export interface ResolvedModel extends ModelChoice {
  /** True when the conversation keeps this model whatever the default is. */
  pinned: boolean;
}

export interface ConversationModel extends ModelChoice {
  pinned: boolean;
}

export function resolveTurnModel(o: {
  explicit?: { provider?: ProviderId | null; model?: string | null };
  conversation?: ConversationModel;
  /** Settings.provider and Settings.model ("" = the provider's default). */
  defaults: { provider: ProviderId; model?: string };
  /** The model to use when a provider is chosen without one. */
  providerDefault: (p: ProviderId) => string;
}): ResolvedModel {
  const conv = o.conversation;
  const ex = o.explicit;
  if (ex && (ex.provider || ex.model)) {
    const current = conv?.pinned ? conv : { provider: o.defaults.provider, model: o.defaults.model || "" };
    const provider = (ex.provider || current.provider) as ProviderId;
    const model =
      ex.model ||
      (conv?.pinned && conv.provider === provider ? conv.model : "") ||
      (o.defaults.provider === provider ? o.defaults.model || "" : "") ||
      o.providerDefault(provider);
    return { provider, model, pinned: true };
  }
  if (conv?.pinned) return { provider: conv.provider, model: conv.model || o.providerDefault(conv.provider), pinned: true };
  const provider = o.defaults.provider;
  return { provider, model: o.defaults.model || o.providerDefault(provider), pinned: false };
}
