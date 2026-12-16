/**
 * briefing_feedback: "less sport", "more about AI", "follow Formula 1 in my briefing". More/less is remembered and
 * shapes the next briefing's news; follow/unfollow edits the interests list in Settings. Only the user's own words
 * change these (never a routine or the briefing's own turn, whose text comes partly from news feeds).
 */
import type { Settings } from "@jarvis/protocol";
import { defineTool, ToolError, type ToolDef } from "../tools/types.ts";
import { normTopic, type BriefingFeedback } from "./interests.ts";

export interface BriefingToolDeps {
  feedback: (ch: { more?: string[]; less?: string[]; forget?: string[] }) => BriefingFeedback;
  settings: () => Settings;
  patchInterests: (list: string[]) => void;
}

const list = (v: unknown): string[] => (Array.isArray(v) ? v : typeof v === "string" ? [v] : []).map((x) => String(x).trim()).filter(Boolean).slice(0, 10);

export function briefingFeedbackTool(d: BriefingToolDeps): ToolDef {
  return defineTool<{ more?: string[]; less?: string[]; forget?: string[]; follow?: string[]; unfollow?: string[] }>({
    name: "briefing_feedback",
    description:
      "Shape the user's morning briefing. more/less: topics they want more or less of (\"less sport\" → less [\"sport\"], \"more about AI\" → more [\"AI\"]), remembered for next time. follow/unfollow: add or remove topics in their followed-interests list. forget: drop earlier more/less feedback.",
    parameters: {
      type: "object",
      properties: {
        more: { type: "array", items: { type: "string" } },
        less: { type: "array", items: { type: "string" } },
        forget: { type: "array", items: { type: "string" } },
        follow: { type: "array", items: { type: "string" } },
        unfollow: { type: "array", items: { type: "string" } },
      },
    },
    risk: "safe",
    label: () => "Noting that for your briefing",
    async run(a, ctx) {
      if (ctx.source === "system") throw new ToolError("Only the user can change what the briefing covers; ask them.");
      const more = list(a.more);
      const less = list(a.less);
      const forget = list(a.forget);
      const follow = list(a.follow);
      const unfollow = list(a.unfollow);
      if (!more.length && !less.length && !forget.length && !follow.length && !unfollow.length) throw new ToolError("Say which topics to have more or less of, or to follow.");
      const said: string[] = [];
      if (more.length || less.length || forget.length) {
        d.feedback({ more, less, forget });
        if (more.length) said.push(`more ${more.join(", ")}`);
        if (less.length) said.push(`less ${less.join(", ")}`);
        if (forget.length) said.push(`forgot the feedback about ${forget.join(", ")}`);
      }
      if (follow.length || unfollow.length) {
        const cur = d.settings().briefing?.interests ?? [];
        const drop = new Set(unfollow.map(normTopic));
        const next = cur.filter((t) => !drop.has(normTopic(t)));
        for (const t of follow) if (!next.some((x) => normTopic(x) === normTopic(t))) next.push(t);
        d.patchInterests(next);
        if (follow.length) said.push(`following ${follow.join(", ")}`);
        if (unfollow.length) said.push(`no longer following ${unfollow.join(", ")}`);
      }
      return { text: `Noted for the next briefing: ${said.join("; ")}.`, summary: `Briefing: ${said.join("; ")}` };
    },
  }) as ToolDef;
}
