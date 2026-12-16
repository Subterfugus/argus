/**
 * Rendering tools: let any model put a visual (map, chart, table, card, timeline, steps, diagram, quiz)
 * into its chat reply. They do no work besides validating and attaching the widget (ToolResult.visual);
 * the result text fed back to the model is a one-liner so it doesn't repeat the data in prose.
 */
import type { MapMarker, MapVisual, Visual } from "@jarvis/protocol";
import { defineTool, ToolError, type ToolDef, type ToolResult } from "./types.ts";
import { markersMap, parseLatLon } from "./data/geo.ts";
import { cardVisual, chartVisual, checklistVisual, clean, diagramVisual, quizVisual, tableVisual, timelineVisual } from "./data/visuals.ts";
import { searchPlaces } from "./geo.ts";
import { displayableImage } from "./data/net.ts";

const SHOWN = "Shown to the user in the chat. Don't repeat its contents; add at most a short sentence of commentary.";

function shown(what: string, visual: Visual): ToolResult {
  return { text: `${what} ${SHOWN}`, visual };
}

function build<T>(fn: () => T): T {
  try {
    return fn();
  } catch (e) {
    throw new ToolError(`Invalid visual: ${(e as Error).message}.`);
  }
}

// ───────────────────────────── show_map ─────────────────────────────

const showMap = defineTool<{ markers?: { label?: string; place?: string; lat?: number; lon?: number; detail?: string }[]; title?: string; zoom?: number; caption?: string }>({
  name: "show_map",
  description:
    "Show a map in the chat with labelled pins: where things are, places to compare, a trip's stops. Each marker needs lat/lon or a place to look up. Not needed after find_place, nearby_places or directions.",
  parameters: {
    type: "object",
    properties: {
      markers: {
        type: "array",
        description: "1-12 pins.",
        items: {
          type: "object",
          properties: {
            label: { type: "string" },
            place: { type: "string", description: "Name or address (instead of lat/lon)." },
            lat: { type: "number" },
            lon: { type: "number" },
            detail: { type: "string", description: "Optional second line." },
          },
        },
      },
      title: { type: "string" },
      zoom: { type: "integer", description: "1 (world) to 18 (street), single pin only; default 14." },
      caption: { type: "string" },
    },
    required: ["markers"],
  },
  risk: "safe",
  label: () => "Drawing a map",
  timeoutMs: 40_000,
  async run(a, ctx) {
    const markers: MapMarker[] = [];
    const missing: string[] = [];
    let lookups = 0;
    for (const m of (a.markers ?? []).slice(0, 12)) {
      const label = clean(m.label ?? m.place, 80) || undefined;
      let lat = m.lat;
      let lon = m.lon;
      if ((lat == null || lon == null) && m.place) {
        const ll = parseLatLon(m.place);
        if (ll) ({ lat, lon } = ll);
        else if (lookups++ < 8) {
          const hit = (await searchPlaces(m.place, ctx, 1))[0];
          if (hit) ({ lat, lon } = hit);
        }
      }
      if (lat == null || lon == null || Math.abs(lat) > 90 || Math.abs(lon) > 180) {
        missing.push(label ?? "a marker");
        continue;
      }
      const mk: MapMarker = { lat, lon, role: "place" };
      if (label) mk.label = label;
      const detail = clean(m.detail, 120);
      if (detail) mk.detail = detail;
      markers.push(mk);
    }
    if (!markers.length) throw new ToolError(`None of the markers could be placed${missing.length ? ` (not found: ${missing.join(", ")})` : ""}. Give lat/lon or a findable place name.`);
    const v: MapVisual = markersMap(clean(a.title, 120) || undefined, markers, clean(a.caption, 200) || undefined);
    if (markers.length === 1 && a.zoom) v.zoom = Math.max(1, Math.min(18, Math.round(a.zoom)));
    return shown(`Map with ${markers.length} pin${markers.length === 1 ? "" : "s"}${missing.length ? ` (couldn't place: ${missing.join(", ")})` : ""}.`, v);
  },
});

// ───────────────────────────── show_chart ─────────────────────────────

const showChart = defineTool<{ type?: string; labels: string[]; series: { name: string; values: number[] }[]; title?: string; unit?: string; caption?: string }>({
  name: "show_chart",
  description:
    "Show a chart in the chat for numbers compared or over time: bar for categories, line/area for trends. Up to 4 series in one unit, values aligned with labels.",
  parameters: {
    type: "object",
    properties: {
      type: { type: "string", enum: ["bar", "line", "area"], description: "Default bar." },
      labels: { type: "array", items: { type: "string" }, description: "≤ 60." },
      series: {
        type: "array",
        description: "1-4 series.",
        items: {
          type: "object",
          properties: {
            name: { type: "string" },
            values: { type: "array", items: { type: "number" }, description: "One per label." },
          },
          required: ["values"],
        },
      },
      title: { type: "string" },
      unit: { type: "string", description: "e.g. \"°C\", \"$\", \"%\"." },
      caption: { type: "string", description: "Source or note." },
    },
    required: ["labels", "series"],
  },
  risk: "safe",
  label: () => "Drawing a chart",
  async run(a) {
    const v = build(() => chartVisual(a));
    return shown(`${v.type[0].toUpperCase()}${v.type.slice(1)} chart of ${v.series.length} series × ${v.labels.length} points.`, v);
  },
});

// ───────────────────────────── show_table ─────────────────────────────

const showTable = defineTool<{ columns: string[]; rows: string[][]; title?: string; caption?: string }>({
  name: "show_table",
  description:
    "Show a table in the chat comparing items across the same attributes. Keep cells short.",
  parameters: {
    type: "object",
    properties: {
      columns: { type: "array", items: { type: "string" }, description: "≤ 8." },
      rows: { type: "array", items: { type: "array", items: { type: "string" } }, description: "≤ 50, cells in column order." },
      title: { type: "string" },
      caption: { type: "string" },
    },
    required: ["columns", "rows"],
  },
  risk: "safe",
  label: () => "Building a table",
  async run(a) {
    const v = build(() => tableVisual(a));
    return shown(`Table with ${v.rows.length} rows.`, v);
  },
});

// ───────────────────────────── show_card ─────────────────────────────

const showCard = defineTool<{
  title: string;
  subtitle?: string;
  body?: string;
  image_url?: string;
  facts?: { label: string; value: string }[];
  links?: { label: string; url: string }[];
  caption?: string;
}>({
  name: "show_card",
  description:
    "Show a card in the chat about one thing (person, place, product, film, recipe): title, subtitle, image, key facts, links. wikipedia already shows one.",
  parameters: {
    type: "object",
    properties: {
      title: { type: "string" },
      subtitle: { type: "string" },
      body: { type: "string", description: "1-3 sentences." },
      image_url: { type: "string", description: "https URL of a real image you found; never invent one." },
      facts: {
        type: "array",
        items: { type: "object", properties: { label: { type: "string" }, value: { type: "string" } }, required: ["label", "value"] },
        description: "≤ 12.",
      },
      links: {
        type: "array",
        items: { type: "object", properties: { label: { type: "string" }, url: { type: "string" } }, required: ["url"] },
        description: "≤ 6.",
      },
      caption: { type: "string" },
    },
    required: ["title"],
  },
  risk: "safe",
  label: (a) => `Making a card for ${clean(a.title, 30)}`,
  timeoutMs: 15_000,
  async run(a, ctx) {
    const v = build(() => cardVisual(a));
    if (v.image) {
      const src = await displayableImage(v.image.url, ctx.signal);
      if (src) v.image.url = src;
      else delete v.image;
    }
    return shown(`Card "${v.title}".`, v);
  },
});

// ───────────────────────────── show_timeline ─────────────────────────────

const showTimeline = defineTool<{ items: { date: string; title: string; detail?: string }[]; title?: string; caption?: string }>({
  name: "show_timeline",
  description: "Show dated events in order in the chat: histories, schedules, itineraries, plans.",
  parameters: {
    type: "object",
    properties: {
      items: {
        type: "array",
        description: "≤ 30, in order.",
        items: {
          type: "object",
          properties: { date: { type: "string", description: "e.g. \"1969\", \"Mar 3\", \"09:30\"." }, title: { type: "string" }, detail: { type: "string" } },
          required: ["title"],
        },
      },
      title: { type: "string" },
      caption: { type: "string" },
    },
    required: ["items"],
  },
  risk: "safe",
  label: () => "Drawing a timeline",
  async run(a) {
    const v = build(() => timelineVisual(a));
    return shown(`Timeline with ${v.items.length} events.`, v);
  },
});

// ───────────────────────────── show_steps ─────────────────────────────

const showSteps = defineTool<{ items: { text: string; detail?: string }[]; style?: string; title?: string; caption?: string }>({
  name: "show_steps",
  description:
    "Show numbered steps or a tickable checklist in the chat: how-tos, recipes, packing or to-do lists.",
  parameters: {
    type: "object",
    properties: {
      items: {
        type: "array",
        description: "≤ 30.",
        items: { type: "object", properties: { text: { type: "string" }, detail: { type: "string" } }, required: ["text"] },
      },
      style: { type: "string", enum: ["steps", "checklist"], description: "Default steps." },
      title: { type: "string" },
      caption: { type: "string" },
    },
    required: ["items"],
  },
  risk: "safe",
  label: (a) => (a.style === "checklist" ? "Making a checklist" : "Laying out the steps"),
  async run(a) {
    const v = build(() => checklistVisual(a));
    return shown(`${v.style === "checklist" ? "Checklist" : "Steps"} with ${v.items.length} items.`, v);
  },
});

// ───────────────────────────── show_diagram ─────────────────────────────

const showDiagram = defineTool<{ nodes: { id: string; label?: string }[]; edges: { from: string; to: string; label?: string }[]; direction?: string; title?: string; caption?: string }>({
  name: "show_diagram",
  description:
    "Show a flow diagram in the chat (boxes and arrows, laid out automatically) for processes, decisions or how parts connect. ≤ 24 short-labelled nodes.",
  parameters: {
    type: "object",
    properties: {
      nodes: { type: "array", items: { type: "object", properties: { id: { type: "string" }, label: { type: "string" } }, required: ["id"] } },
      edges: { type: "array", items: { type: "object", properties: { from: { type: "string" }, to: { type: "string" }, label: { type: "string" } }, required: ["from", "to"] } },
      direction: { type: "string", enum: ["LR", "TB"], description: "LR (default) or TB." },
      title: { type: "string" },
      caption: { type: "string" },
    },
    required: ["nodes", "edges"],
  },
  risk: "safe",
  label: () => "Drawing a diagram",
  async run(a) {
    const v = build(() => diagramVisual(a));
    return shown(`Diagram with ${v.nodes.length} nodes.`, v);
  },
});

// ───────────────────────────── show_quiz ─────────────────────────────

const showQuiz = defineTool<{ question: string; options: string[]; answer: number; explanation?: string; title?: string }>({
  name: "show_quiz",
  description:
    "Show one multiple-choice question the user answers by clicking, when they ask to be quizzed.",
  parameters: {
    type: "object",
    properties: {
      question: { type: "string" },
      options: { type: "array", items: { type: "string" }, description: "2-6." },
      answer: { type: "integer", description: "0-based index of the correct option." },
      explanation: { type: "string", description: "Shown after answering." },
      title: { type: "string" },
    },
    required: ["question", "options", "answer"],
  },
  risk: "safe",
  label: () => "Setting a question",
  async run(a) {
    const v = build(() => quizVisual(a));
    return { text: `Quiz question shown with ${v.options.length} options; the user answers by clicking. Don't reveal the answer in your reply.`, visual: v };
  },
});

export const visualTools: ToolDef[] = [showMap, showChart, showTable, showCard, showTimeline, showSteps, showDiagram, showQuiz] as ToolDef[];
