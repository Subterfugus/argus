import { defineTool, type ToolDef } from "./types.ts";

/**
 * Lets a standard-tier model (the local ones, Haiku, Sonnet) escalate a hard question to a frontier model (Claude Code or
 * Codex). chat.ts offers it only to standard-tier models: a frontier model asking another frontier model is just cost.
 * `target`: the model it would ask now ("Claude Opus 5.5"), named on the card.
 */
export function frontierTool(d: { ask: (question: string, signal: AbortSignal) => Promise<string>; available: () => boolean; target?: () => Promise<string | null> }): ToolDef {
  return defineTool({
    name: "ask_frontier",
    description:
      "Ask a much stronger cloud model (Claude or GPT) a hard question: deep reasoning, expert knowledge, careful maths, substantial writing or code beyond you. Make the question self-contained. Slow, and uses the user's subscription quota.",
    parameters: {
      type: "object",
      properties: { question: { type: "string" } },
      required: ["question"],
    },
    risk: "risky",
    label: () => "Consulting a frontier model",
    confirm: (a) => ({ title: "Ask a cloud model?", detail: a.question }),
    prepare: async (a) => {
      const who = await d.target?.().catch(() => null);
      return { title: who ? `Ask ${who}?` : "Ask a cloud model?", detail: who ? `The question goes to ${who} and uses your subscription.

${a.question}` : a.question };
    },
    available: d.available,
    timeoutMs: 180_000,
    async run(a: { question: string }, ctx) {
      return d.ask(a.question, ctx.signal);
    },
  });
}
