/**
 * stock_analysis: one stock (a `stock` widget) or 2-4 side by side (a `stocks` widget), with the analysis computed
 * in code (markets/analysis.ts) and handed to the model as compact facts plus how to answer. Safe (it only reads
 * public market data); its headlines are outside text, so results are marked untrusted.
 */
import type { Visual } from "@jarvis/protocol";
import { defineTool, ToolError, type ToolDef } from "../tools/types.ts";
import { analyze, stockText, stocksText, stocksVisual, stockVisual, type Focus, type Report } from "./build.ts";
import { MarketData } from "./data.ts";

export const STOCK_TOOL = "stock_analysis";
const FOCI: Focus[] = ["overview", "valuation", "financials", "price", "news"];

/** What the model reads. Short and positive (see CALL_TOOL_DESCRIPTION in calls/manager.ts for why). */
export const STOCK_TOOL_DESCRIPTION =
  "Analyse stocks and ETFs with live data: price and chart, returns against the S&P 500, financials, valuation against its own past and peers, " +
  "bull and bear points and headlines, shown as a chat widget. Use it for any question about a company's shares or how they're doing, " +
  "whether they look expensive, or to compare up to 4. (To be told later when a price moves, use watch.)";

/** "AMD and Nvidia", "nvda, amd", ["NVDA","AMD"] → up to 4 queries. */
export function splitSymbols(raw: unknown): string[] {
  const list = Array.isArray(raw) ? raw.map(String) : String(raw ?? "").split(/\s*(?:,|;|\/|\band\b|\bvs\.?\b|\bversus\b|&)\s*/i);
  const out: string[] = [];
  for (const s of list.map((x) => x.trim()).filter(Boolean)) if (!out.some((o) => o.toLowerCase() === s.toLowerCase())) out.push(s);
  return out;
}

export async function runAnalysis(data: MarketData, symbols: string[], focus: Focus, voice: boolean, signal?: AbortSignal): Promise<{ text: string; visual: Visual; reports: Report[] }> {
  if (!symbols.length) throw new ToolError("Say which stock: a ticker like NVDA or a company name.");
  if (symbols.length > 4) throw new ToolError("Up to 4 at a time. Pick the 4 to compare.");
  if (symbols.length === 1) {
    const r = analyze(await data.snapshot(symbols[0]!, { signal }));
    return { text: stockText(r, focus, voice), visual: stockVisual(r), reports: [r] };
  }
  const settled = await Promise.allSettled(symbols.map((s) => data.snapshot(s, { signal, peers: false, filings: false })));
  const reports: Report[] = [];
  const failed: string[] = [];
  settled.forEach((s, i) => (s.status === "fulfilled" ? reports.push(analyze(s.value)) : failed.push(`${symbols[i]} (${(s.reason as Error).message.replace(/\.$/, "")})`)));
  // The same listing asked for twice ("Google" and "GOOGL").
  const unique = reports.filter((r, i) => reports.findIndex((x) => x.symbol === r.symbol) === i);
  if (!unique.length) throw new ToolError(`Couldn't get any of them: ${failed.join("; ")}.`);
  const note = failed.length ? `\nCouldn't get ${failed.join("; ")}: say so.` : "";
  if (unique.length === 1) return { text: stockText(unique[0]!, focus, voice) + note, visual: stockVisual(unique[0]!), reports: unique };
  return { text: stocksText(unique, focus, voice) + note, visual: stocksVisual(unique), reports: unique };
}

export function stockAnalysisTool(data = new MarketData()): ToolDef {
  return defineTool<{ symbols: string | string[]; focus?: Focus }>({
    name: STOCK_TOOL,
    description: STOCK_TOOL_DESCRIPTION,
    parameters: {
      type: "object",
      properties: {
        symbols: { type: "string", description: "1-4 tickers or company names, comma-separated, e.g. \"NVDA\" or \"Nvidia, AMD\"" },
        focus: { type: "string", enum: FOCI, description: "What the user asked about most (default overview)" },
      },
      required: ["symbols"],
    },
    risk: "safe",
    untrusted: "news headlines",
    timeoutMs: 45_000,
    label: (a) => {
      const s = splitSymbols(a.symbols);
      return s.length > 1 ? `Comparing ${s.join(", ")}` : `Analysing ${s[0] ?? "a stock"}`;
    },
    async run(a, ctx) {
      const focus = FOCI.includes(a.focus as Focus) ? (a.focus as Focus) : "overview";
      const r = await runAnalysis(data, splitSymbols(a.symbols), focus, ctx.voice, ctx.signal);
      return { text: r.text, visual: r.visual };
    },
  });
}
