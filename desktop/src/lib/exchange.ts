import type { ChatMessage } from "@jarvis/protocol";

/** The last user message of a conversation and the assistant replies after it. */
export function lastExchange(messages: ChatMessage[] | undefined): { user: ChatMessage | null; replies: ChatMessage[] } {
  if (!messages?.length) return { user: null, replies: [] };
  let i = messages.length - 1;
  while (i >= 0 && messages[i]!.role !== "user") i--;
  const user = i >= 0 ? messages[i]! : null;
  const replies = messages.slice(i + 1).filter((m) => m.role === "assistant");
  return { user, replies };
}
