/**
 * Normalizers for model-supplied visuals: clamp sizes, drop junk, enforce https links/images, so a
 * sloppy (or malicious) tool call can't produce a widget that breaks the UI or bloats the database.
 * Each returns the clean Visual or throws Error with a message the model can act on.
 */
import type { CardVisual, ChartVisual, ChecklistVisual, DiagramVisual, QuizVisual, TableVisual, TimelineVisual } from "@jarvis/protocol";

export const LIMITS = { points: 60, series: 4, rows: 50, cols: 8, items: 30, nodes: 24, edges: 40, facts: 12, links: 6, options: 6 } as const;

/** Plain single-line text, trimmed and capped. */
export function clean(s: unknown, max = 200): string {
  if (s == null) return "";
  const t = String(s).replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, "").replace(/\s+/g, " ").trim();
  return t.length > max ? t.slice(0, max - 1).trimEnd() + "…" : t;
}
const opt = (s: unknown, max = 200) => clean(s, max) || undefined;

export function safeUrl(u: unknown, { image = false } = {}): string | undefined {
  const s = String(u ?? "").trim();
  if (!s) return undefined;
  try {
    const url = new URL(s);
    if (url.protocol !== "https:" && !(url.protocol === "http:" && !image)) return undefined;
    return url.toString();
  } catch {
    return undefined;
  }
}

function base<T extends { title?: string; caption?: string }>(v: T, a: { title?: unknown; caption?: unknown }): T {
  const title = opt(a.title, 120);
  const caption = opt(a.caption, 200);
  if (title) v.title = title;
  if (caption) v.caption = caption;
  return v;
}

export function chartVisual(a: { title?: string; caption?: string; type?: string; labels?: unknown[]; series?: { name?: unknown; values?: unknown[] }[]; unit?: string; zero?: boolean }): ChartVisual {
  const labels = (a.labels ?? []).slice(0, LIMITS.points).map((l) => clean(l, 24));
  if (labels.length < 1) throw new Error("labels must list at least one x-axis category");
  const series = (a.series ?? [])
    .slice(0, LIMITS.series)
    .map((s, i) => ({
      name: clean(s?.name, 40) || `Series ${i + 1}`,
      values: labels.map((_, k) => {
        const v = s?.values?.[k];
        const n = typeof v === "number" ? v : typeof v === "string" && v.trim() !== "" ? Number(v.replace(/[,%$€£\s]/g, "")) : NaN;
        return Number.isFinite(n) ? n : null;
      }),
    }))
    .filter((s) => s.values.some((v) => v != null));
  if (!series.length) throw new Error("series must contain at least one series with numeric values aligned to labels");
  const type = a.type === "line" || a.type === "area" ? a.type : "bar";
  const v: ChartVisual = { kind: "chart", type, labels, series };
  const unit = opt(a.unit, 12);
  if (unit) v.unit = unit;
  if (typeof a.zero === "boolean") v.zero = a.zero;
  return base(v, a);
}

const NUMERIC = /^[-+−]?[$€£¥]?\s?\d[\d,.\s]*(?:%|[a-zA-Z°]{0,4})?$/;

export function tableVisual(a: { title?: string; caption?: string; columns?: unknown[]; rows?: unknown[][] }): TableVisual {
  const columns = (a.columns ?? []).slice(0, LIMITS.cols).map((c) => clean(c, 40));
  if (!columns.length) throw new Error("columns must list at least one header");
  const rows = (a.rows ?? [])
    .slice(0, LIMITS.rows)
    .map((r) => (Array.isArray(r) ? r : [r]))
    .map((r) => columns.map((_, i) => clean(r[i], 160)))
    .filter((r) => r.some(Boolean));
  if (!rows.length) throw new Error("rows must contain at least one row");
  const align = columns.map((_, i) => {
    const cells = rows.map((r) => r[i]).filter(Boolean);
    return cells.length && cells.every((c) => NUMERIC.test(c)) ? "right" : "left";
  }) as TableVisual["align"];
  return base({ kind: "table", columns, rows, align } as TableVisual, a);
}

export function cardVisual(a: {
  title?: string;
  subtitle?: string;
  body?: string;
  image_url?: string;
  image_alt?: string;
  facts?: { label?: unknown; value?: unknown }[];
  links?: { label?: unknown; url?: unknown }[];
  caption?: string;
}): CardVisual {
  const title = clean(a.title, 120);
  if (!title) throw new Error("title is required");
  const v: CardVisual = { kind: "card", title };
  const subtitle = opt(a.subtitle, 160);
  if (subtitle) v.subtitle = subtitle;
  const body = a.body ? String(a.body).replace(/\r/g, "").trim().slice(0, 900) : "";
  if (body) v.body = body;
  const img = safeUrl(a.image_url, { image: true });
  if (img) v.image = { url: img, alt: opt(a.image_alt, 120) ?? title };
  const facts = (a.facts ?? [])
    .slice(0, LIMITS.facts)
    .map((f) => ({ label: clean(f?.label, 40), value: clean(f?.value, 120) }))
    .filter((f) => f.label && f.value);
  if (facts.length) v.facts = facts;
  const links = (a.links ?? [])
    .slice(0, LIMITS.links)
    .map((l) => ({ label: clean(l?.label, 40), url: safeUrl(l?.url) ?? "" }))
    .filter((l) => l.url)
    .map((l) => ({ label: l.label || new URL(l.url).hostname.replace(/^www\./, ""), url: l.url }));
  if (links.length) v.links = links;
  if (a.caption) v.caption = clean(a.caption, 200);
  return v;
}

export function timelineVisual(a: { title?: string; caption?: string; items?: { date?: unknown; title?: unknown; detail?: unknown }[] }): TimelineVisual {
  const items = (a.items ?? [])
    .slice(0, LIMITS.items)
    .map((i) => ({ date: clean(i?.date, 40), title: clean(i?.title, 120), detail: opt(i?.detail, 280) }))
    .filter((i) => i.title)
    .map((i) => (i.detail ? i : { date: i.date, title: i.title }));
  if (!items.length) throw new Error("items must contain at least one entry with a title");
  return base({ kind: "timeline", items } as TimelineVisual, a);
}

export function checklistVisual(a: { title?: string; caption?: string; style?: string; items?: ({ text?: unknown; detail?: unknown; done?: unknown } | string)[] }): ChecklistVisual {
  const items = (a.items ?? [])
    .slice(0, LIMITS.items)
    .map((i) => (typeof i === "string" ? { text: i } : i))
    .map((i) => {
      const o: ChecklistVisual["items"][number] = { text: clean(i?.text, 200) };
      const d = opt(i?.detail, 300);
      if (d) o.detail = d;
      if (i?.done === true) o.done = true;
      return o;
    })
    .filter((i) => i.text);
  if (!items.length) throw new Error("items must contain at least one step");
  return base({ kind: "checklist", style: a.style === "checklist" ? "checklist" : "steps", items } as ChecklistVisual, a);
}

export function diagramVisual(a: { title?: string; caption?: string; direction?: string; nodes?: { id?: unknown; label?: unknown }[]; edges?: { from?: unknown; to?: unknown; label?: unknown }[] }): DiagramVisual {
  const nodes: DiagramVisual["nodes"] = [];
  const ids = new Set<string>();
  for (const n of (a.nodes ?? []).slice(0, LIMITS.nodes)) {
    const id = clean(n?.id, 40) || clean(n?.label, 40);
    if (!id || ids.has(id)) continue;
    ids.add(id);
    nodes.push({ id, label: clean(n?.label, 48) || id });
  }
  const edges: DiagramVisual["edges"] = [];
  for (const e of (a.edges ?? []).slice(0, LIMITS.edges)) {
    const from = clean(e?.from, 40);
    const to = clean(e?.to, 40);
    // Allow edges that reference labels the model forgot to declare as nodes.
    for (const id of [from, to]) {
      if (id && !ids.has(id) && nodes.length < LIMITS.nodes) {
        ids.add(id);
        nodes.push({ id, label: id });
      }
    }
    if (!from || !to || !ids.has(from) || !ids.has(to) || from === to) continue;
    const label = opt(e?.label, 30);
    edges.push(label ? { from, to, label } : { from, to });
  }
  if (nodes.length < 2) throw new Error("a diagram needs at least two nodes");
  return base({ kind: "diagram", direction: a.direction === "TB" ? "TB" : "LR", nodes, edges } as DiagramVisual, a);
}

export function quizVisual(a: { title?: string; caption?: string; question?: unknown; options?: unknown[]; answer?: unknown; explanation?: unknown }): QuizVisual {
  const question = clean(a.question, 240);
  if (!question) throw new Error("question is required");
  const options = (a.options ?? []).slice(0, LIMITS.options).map((o) => clean(o, 120)).filter(Boolean);
  if (options.length < 2) throw new Error("options must have 2 to 6 choices");
  const answer = Number(a.answer);
  if (!Number.isInteger(answer) || answer < 0 || answer >= options.length) throw new Error(`answer must be the 0-based index of the correct option (0..${options.length - 1})`);
  const v: QuizVisual = { kind: "quiz", question, options, answer };
  const ex = opt(a.explanation, 400);
  if (ex) v.explanation = ex;
  return base(v, a);
}
