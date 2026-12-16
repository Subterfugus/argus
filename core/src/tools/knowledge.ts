/**
 * wikipedia (REST summary + search fallback, shows a card) and calculate (safe math + unit conversion).
 */
import type { CardVisual } from "@jarvis/protocol";
import { defineTool, ToolError, type ToolDef } from "./types.ts";
import { truncate } from "../util/misc.ts";
import { fetchJson } from "./data/net.ts";
import { calculate } from "./data/calc.ts";
import { googleMapsUrl, round5 } from "./data/geo.ts";
import { safeUrl } from "./data/visuals.ts";

// ───────────────────────────── wikipedia ─────────────────────────────

export interface WikiSummary {
  type?: string;
  title: string;
  description?: string;
  extract?: string;
  thumbnail?: { source: string; width?: number; height?: number };
  content_urls?: { desktop?: { page?: string } };
  coordinates?: { lat: number; lon: number };
}

export function wikiCard(s: WikiSummary, lang: string): CardVisual {
  const page = safeUrl(s.content_urls?.desktop?.page) ?? `https://${lang}.wikipedia.org/wiki/${encodeURIComponent(s.title.replace(/ /g, "_"))}`;
  const card: CardVisual = { kind: "card", title: s.title };
  if (s.description) card.subtitle = truncate(s.description, 160);
  if (s.extract) card.body = truncate(s.extract.replace(/\s+/g, " ").trim(), 520);
  const img = safeUrl(s.thumbnail?.source, { image: true });
  if (img) card.image = { url: img, alt: s.title };
  const links = [{ label: "Wikipedia", url: page }];
  if (s.coordinates) {
    card.facts = [{ label: "Coordinates", value: `${round5(s.coordinates.lat)}, ${round5(s.coordinates.lon)}` }];
    links.push({ label: "Open in Google Maps", url: googleMapsUrl(s.coordinates) });
  }
  card.links = links;
  card.caption = "From Wikipedia, CC BY-SA";
  return card;
}

export function formatWiki(s: WikiSummary, maxChars: number): string {
  const parts = [`${s.title}${s.description ? ` — ${s.description}` : ""}`];
  if (s.extract) parts.push(truncate(s.extract.trim(), maxChars));
  if (s.coordinates) parts.push(`Coordinates: ${round5(s.coordinates.lat)}, ${round5(s.coordinates.lon)}`);
  if (s.content_urls?.desktop?.page) parts.push(`URL: ${s.content_urls.desktop.page}`);
  return parts.join("\n");
}

const wikipedia = defineTool<{ topic: string; lang?: string; show_card?: boolean }>({
  name: "wikipedia",
  description:
    "Wikipedia summary of a person, place, thing, event or concept, shown as a card (show_card=false when it's just background for you). For news or very recent things use web_search.",
  parameters: {
    type: "object",
    properties: {
      topic: { type: "string" },
      lang: { type: "string", description: "Default \"en\"." },
      show_card: { type: "boolean", description: "Default true." },
    },
    required: ["topic"],
  },
  risk: "safe",
  untrusted: "a Wikipedia article",
  label: (a) => `Looking up ${truncate(String(a.topic ?? ""), 36)} on Wikipedia`,
  timeoutMs: 25_000,
  async run(a, ctx) {
    const topic = String(a.topic ?? "").trim();
    if (!topic) throw new ToolError("Empty topic.");
    const lang = /^[a-z]{2,3}(-[a-z]+)?$/i.test(a.lang ?? "") ? a.lang!.toLowerCase() : "en";
    const host = `https://${lang}.wikipedia.org`;
    const summary = async (title: string) =>
      fetchJson<WikiSummary>(`${host}/api/rest_v1/page/summary/${encodeURIComponent(title.replace(/ /g, "_"))}?redirect=true`, {
        service: "Wikipedia",
        signal: ctx.signal,
        timeoutMs: 12_000,
        ttlMs: 3600_000,
        okStatuses: [404],
      });
    let r = await summary(topic);
    let alternatives: string[] = [];
    if (r.status === 404 || r.data.type === "disambiguation" || !r.data.extract) {
      const p = new URLSearchParams({ action: "query", list: "search", srsearch: topic, srlimit: "5", format: "json", formatversion: "2" });
      const s = await fetchJson<{ query?: { search?: { title: string }[] } }>(`${host}/w/api.php?${p}`, { service: "Wikipedia search", signal: ctx.signal, timeoutMs: 12_000, ttlMs: 3600_000 });
      const titles = (s.data.query?.search ?? []).map((x) => x.title).filter((t) => t !== r.data?.title);
      if (!titles.length) return `Wikipedia has no article matching "${topic}".`;
      r = await summary(titles[0]);
      if (r.status === 404) return `Wikipedia has no article matching "${topic}".`;
      alternatives = titles.slice(1, 4);
    }
    const text = formatWiki(r.data, 1500) + (alternatives.length ? `\nOther matches: ${alternatives.join("; ")}` : "");
    if (a.show_card === false) return text;
    return { text: `${text}\n(Shown as a card in the chat.)`, visual: wikiCard(r.data, lang) };
  },
});

// ───────────────────────────── calculate ─────────────────────────────

const calculateTool = defineTool<{ expression: string }>({
  name: "calculate",
  description:
    "Exact maths and unit conversion: use it instead of doing maths in your head. + - * / ^ ( ) %, \"15% of 80\", n!, mod, sqrt, abs, round(x, digits), floor, ceil, sin/cos/tan in radians (sind/cosd/tand for degrees), log (base 10), ln, exp, min, max, pi, e. Conversions like \"5 km to mi\", \"72 f to c\", \"3 cups to ml\", \"1.5 GiB to MB\". Not currencies.",
  parameters: {
    type: "object",
    properties: { expression: { type: "string" } },
    required: ["expression"],
  },
  risk: "safe",
  label: (a) => `Calculating ${truncate(String(a.expression ?? ""), 40)}`,
  timeoutMs: 2_000,
  async run(a) {
    try {
      return calculate(String(a.expression ?? "")).text;
    } catch (e) {
      throw new ToolError(`Couldn't calculate that: ${(e as Error).message}.`);
    }
  },
});

export const knowledgeTools: ToolDef[] = [wikipedia, calculateTool] as ToolDef[];
