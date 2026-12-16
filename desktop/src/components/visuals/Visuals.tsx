/**
 * In-chat visuals (protocol `Visual`): rendered under the tool chips of an assistant reply, in
 * Conversations, Home and the overlay alike. Unknown kinds render nothing (forward compatible).
 * Maps lazy-load Leaflet; everything else is plain React + hand-rolled SVG.
 */
import { lazy, memo, Suspense, useEffect, useId, useMemo, useRef, useState, type KeyboardEvent, type ReactNode } from "react";
import { ArrowDownUp, Check, ExternalLink, X } from "lucide-react";
import type {
  CardVisual,
  ChartVisual,
  ChecklistVisual,
  DiagramVisual,
  ImageVisual,
  MapVisual,
  QuizVisual,
  TableVisual,
  TimelineVisual,
  ToolCallView,
  Visual,
} from "@jarvis/protocol";
import { createPortal } from "react-dom";
import { cx } from "../ui";
import { rpcSafe, useJarvis } from "@/lib/store";
import { WeatherView } from "./Weather";
import { StocksView, StockView } from "./Stock";
import { openExternal, safeImageSrc } from "./util";
import "../../styles/visuals.css";

const MapView = lazy(() => import("./MapView"));

/** All visuals produced by a reply's tool calls, in call order. */
export function Visuals({ calls }: { calls?: ToolCallView[] }) {
  const list = calls?.filter((c) => c.status === "done" && c.visual && KNOWN.has(c.visual.kind));
  if (!list?.length) return null;
  return (
    <div className="viz-stack">
      {list.map((c) => (
        <VisualView key={c.id} visual={c.visual!} />
      ))}
    </div>
  );
}

const KNOWN = new Set(["map", "chart", "table", "card", "timeline", "checklist", "diagram", "quiz", "weather", "stock", "stocks", "image"]);

export const VisualView = memo(function VisualView({ visual: v }: { visual: Visual }) {
  let body: ReactNode;
  switch (v.kind) {
    case "map":
      body = <MapFrame v={v} />;
      break;
    case "chart":
      body = <Chart v={v} />;
      break;
    case "table":
      body = <Table v={v} />;
      break;
    case "card":
      return <Card v={v} />;
    case "weather":
      return <WeatherView v={v} />;
    case "stock":
      return <StockView v={v} />;
    case "stocks":
      return <StocksView v={v} />;
    case "timeline":
      body = <Timeline v={v} />;
      break;
    case "checklist":
      body = <Checklist v={v} />;
      break;
    case "diagram":
      body = <Diagram v={v} />;
      break;
    case "quiz":
      body = <Quiz v={v} />;
      break;
    case "image":
      body = <Picture v={v} />;
      break;
    default:
      return null;
  }
  return (
    <figure className={cx("viz", `viz--${v.kind}`)}>
      {v.title && <figcaption className="viz__title">{v.title}</figcaption>}
      {body}
      {v.caption && !(v.kind === "checklist" && v.listId) && <p className="viz__caption">{v.caption}</p>}
    </figure>
  );
});

// ───────────────────────── image (a tool's screenshot) ─────────────────────────

const IMAGE_MIMES = new Set(["image/jpeg", "image/png"]);

/** A screenshot a tool returned (Argus's Chrome, the screen): inline, full size on a click, Esc or a click closes. */
function Picture({ v }: { v: ImageVisual }) {
  const [open, setOpen] = useState(false);
  useEffect(() => {
    if (!open) return;
    const onKey = (e: globalThis.KeyboardEvent) => e.key === "Escape" && setOpen(false);
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [open]);
  if (!IMAGE_MIMES.has(v.mime) || !/^[A-Za-z0-9+/=]+$/.test(v.base64)) return null;
  const src = `data:${v.mime};base64,${v.base64}`;
  const alt = v.alt ?? v.title ?? "Screenshot";
  return (
    <>
      <button type="button" className="viz-img" onClick={() => setOpen(true)} title="Show full size">
        <img src={src} alt={alt} />
      </button>
      {open &&
        createPortal(
          <div className="viz-img__full" role="dialog" aria-label={alt} onClick={() => setOpen(false)}>
            <img src={src} alt={alt} />
          </div>,
          document.body,
        )}
    </>
  );
}

// ───────────────────────── map ─────────────────────────

function MapFrame({ v }: { v: MapVisual }) {
  return (
    <div className="viz-map">
      <Suspense fallback={<div className="viz-map__canvas viz-map__canvas--loading" aria-label="Loading map" />}>
        <MapView v={v} />
      </Suspense>
    </div>
  );
}

// ───────────────────────── chart ─────────────────────────

function useWidth<T extends HTMLElement>(fallback: number) {
  const ref = useRef<T>(null);
  const [w, setW] = useState(fallback);
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    setW(el.clientWidth || fallback);
    const ro = new ResizeObserver((es) => setW(Math.round(es[0]?.contentRect.width ?? 0) || fallback));
    ro.observe(el);
    return () => ro.disconnect();
  }, [fallback]);
  return [ref, w] as const;
}

function niceStep(range: number, target: number) {
  const raw = range / Math.max(1, target);
  const mag = 10 ** Math.floor(Math.log10(raw));
  const f = raw / mag;
  return (f <= 1 ? 1 : f <= 2 ? 2 : f <= 2.5 ? 2.5 : f <= 5 ? 5 : 10) * mag;
}

export function fmtValue(n: number): string {
  const a = Math.abs(n);
  if (a >= 1e9) return `${+(n / 1e9).toFixed(1)}B`;
  if (a >= 1e6) return `${+(n / 1e6).toFixed(1)}M`;
  if (a >= 1e4) return `${+(n / 1e3).toFixed(1)}k`;
  if (a >= 100 || Number.isInteger(n)) return Math.round(n).toLocaleString();
  return (+n.toFixed(2)).toString();
}
const withUnit = (n: number, unit?: string) => {
  const s = fmtValue(n);
  if (!unit) return s;
  if (/^[$€£¥]$/.test(unit)) return `${n < 0 ? "-" : ""}${unit}${s.replace(/^-/, "")}`;
  return /^[%°]/.test(unit) ? `${s}${unit}` : `${s} ${unit}`;
};

function Chart({ v }: { v: ChartVisual }) {
  const [ref, width] = useWidth<HTMLDivElement>(560);
  const [active, setActive] = useState<number | null>(null);
  const id = useId();
  const n = v.labels.length;
  const series = v.series.slice(0, 4);
  const H = width < 480 ? 150 : 180;
  const all = series.flatMap((s) => s.values).filter((x): x is number => x != null && Number.isFinite(x));
  const zero = v.zero ?? v.type === "bar";
  let lo = Math.min(...all);
  let hi = Math.max(...all);
  if (zero) {
    lo = Math.min(0, lo);
    hi = Math.max(0, hi);
  }
  if (lo === hi) {
    lo -= 1;
    hi += 1;
  }
  const step = niceStep(hi - lo, 4);
  const y0 = Math.floor(lo / step) * step;
  const y1 = Math.ceil(hi / step) * step;
  const ticks: number[] = [];
  for (let t = y0; t <= y1 + step / 2; t += step) ticks.push(+t.toFixed(10));
  const tickLabels = ticks.map((t) => withUnit(t, v.unit));
  const padL = Math.max(...tickLabels.map((t) => t.length)) * 6.6 + 12;
  const padR = 10;
  const padT = 10;
  const padB = 24;
  const pw = Math.max(40, width - padL - padR);
  const ph = H - padT - padB;
  const y = (val: number) => padT + ph - ((val - y0) / (y1 - y0)) * ph;
  const band = pw / n;
  const x = (i: number) => (v.type === "bar" ? padL + band * (i + 0.5) : padL + (n === 1 ? pw / 2 : (pw * i) / (n - 1)));
  const maxLabel = Math.max(...v.labels.map((l) => l.length));
  const every = Math.max(1, Math.ceil(n / Math.max(1, Math.floor(pw / (maxLabel * 6.4 + 12)))));
  const groupW = Math.min(band * 0.72, 18 * series.length + 6);
  const barW = Math.max(2, groupW / series.length - (series.length > 1 ? 2 : 0));

  const onKey = (e: KeyboardEvent) => {
    if (e.key === "ArrowRight" || e.key === "ArrowLeft") {
      e.preventDefault();
      setActive((a) => Math.max(0, Math.min(n - 1, (a ?? (e.key === "ArrowRight" ? -1 : n)) + (e.key === "ArrowRight" ? 1 : -1))));
    } else if (e.key === "Home") setActive(0);
    else if (e.key === "End") setActive(n - 1);
    else if (e.key === "Escape") setActive(null);
  };
  const onMove = (clientX: number, rect: DOMRect) => {
    const px = clientX - rect.left;
    const i = v.type === "bar" ? Math.floor((px - padL) / band) : Math.round(((px - padL) / pw) * (n - 1));
    setActive(i >= 0 && i < n ? i : null);
  };

  const summary = `${v.type} chart${v.title ? ` of ${v.title}` : ""}: ${series.map((s) => s.name).join(", ")} over ${n} points. Use left and right arrow keys to read values.`;
  const tipLeft = active != null ? Math.min(Math.max(x(active), 70), width - 70) : 0;

  return (
    <div className="viz-chart" ref={ref}>
      {series.length > 1 && (
        <ul className="viz-legend" aria-hidden>
          {series.map((s, k) => (
            <li key={k} className={`viz-s${k}`}>
              <span className="viz-legend__sw" />
              {s.name}
            </li>
          ))}
        </ul>
      )}
      <div className="viz-chart__plot">
        <svg
          width={width}
          height={H}
          role="img"
          aria-label={summary}
          tabIndex={0}
          className="viz-chart__svg"
          onKeyDown={onKey}
          onBlur={() => setActive(null)}
          onMouseMove={(e) => onMove(e.clientX, e.currentTarget.getBoundingClientRect())}
          onMouseLeave={() => setActive(null)}
        >
          <defs>
            {series.map((_, k) => (
              <linearGradient key={k} id={`${id}-g${k}`} x1="0" x2="0" y1="0" y2="1">
                <stop offset="0%" className={`viz-s${k}`} stopColor="currentColor" stopOpacity={0.28} />
                <stop offset="100%" className={`viz-s${k}`} stopColor="currentColor" stopOpacity={0} />
              </linearGradient>
            ))}
          </defs>
          {ticks.map((t, i) => (
            <g key={i}>
              <line x1={padL} x2={width - padR} y1={y(t)} y2={y(t)} className={cx("viz-grid", t === 0 && "is-zero")} />
              <text x={padL - 8} y={y(t)} dy="0.32em" textAnchor="end" className="viz-axis">
                {tickLabels[i]}
              </text>
            </g>
          ))}
          {v.labels.map((l, i) =>
            i % every === 0 ? (
              <text key={i} x={x(i)} y={H - 6} textAnchor="middle" className={cx("viz-axis", active === i && "is-active")}>
                {l}
              </text>
            ) : null,
          )}
          {active != null && v.type !== "bar" && <line x1={x(active)} x2={x(active)} y1={padT} y2={padT + ph} className="viz-guide" />}
          {active != null && v.type === "bar" && <rect x={padL + band * active} y={padT} width={band} height={ph} className="viz-band" />}
          {series.map((s, k) => {
            if (v.type === "bar") {
              const base = y(Math.max(y0, Math.min(0, y1)));
              return (
                <g key={k} className={`viz-s${k}`}>
                  {s.values.map((val, i) => {
                    if (val == null) return null;
                    const bx = x(i) - groupW / 2 + k * (groupW / series.length) + (series.length > 1 ? 1 : 0);
                    const top = Math.min(y(val), base);
                    const h = Math.max(1, Math.abs(base - y(val)));
                    return <rect key={i} x={bx} y={top} width={barW} height={h} rx={Math.min(3, barW / 2)} className="viz-bar" />;
                  })}
                </g>
              );
            }
            const segs: string[] = [];
            let cur = "";
            s.values.forEach((val, i) => {
              if (val == null) {
                if (cur) segs.push(cur);
                cur = "";
                return;
              }
              cur += `${cur ? "L" : "M"}${x(i).toFixed(1)},${y(val).toFixed(1)}`;
            });
            if (cur) segs.push(cur);
            const floor = y(Math.max(y0, Math.min(0, y1)));
            return (
              <g key={k} className={`viz-s${k}`}>
                {v.type === "area" &&
                  segs.map((d, j) => {
                    const xs = [...d.matchAll(/[ML]([\d.-]+),/g)].map((m) => m[1]);
                    return <path key={`a${j}`} d={`${d}L${xs[xs.length - 1]},${floor}L${xs[0]},${floor}Z`} fill={`url(#${id}-g${k})`} stroke="none" />;
                  })}
                {segs.map((d, j) => (
                  <path key={j} d={d} className="viz-line" />
                ))}
                {n <= 24 &&
                  s.values.map((val, i) => (val == null ? null : <circle key={i} cx={x(i)} cy={y(val)} r={active === i ? 4 : 2.2} className="viz-dot" />))}
                {n > 24 && active != null && s.values[active] != null && <circle cx={x(active)} cy={y(s.values[active]!)} r={4} className="viz-dot" />}
              </g>
            );
          })}
        </svg>
        {active != null && (
          <div className="viz-tip-box" style={{ left: tipLeft }} role="status">
            <div className="viz-tip-box__label">{v.labels[active]}</div>
            {series.map((s, k) => (
              <div key={k} className={cx("viz-tip-box__row", `viz-s${k}`)}>
                {series.length > 1 && <span className="viz-legend__sw" />}
                {series.length > 1 && <span className="dim">{s.name}</span>}
                <strong className="num">{s.values[active] == null ? "—" : withUnit(s.values[active]!, v.unit)}</strong>
              </div>
            ))}
          </div>
        )}
      </div>
      <table className="sr-only">
        <thead>
          <tr>
            <th>Label</th>
            {series.map((s, k) => (
              <th key={k}>{s.name}</th>
            ))}
          </tr>
        </thead>
        <tbody>
          {v.labels.map((l, i) => (
            <tr key={i}>
              <th>{l}</th>
              {series.map((s, k) => (
                <td key={k}>{s.values[i] ?? ""}</td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

// ───────────────────────── table ─────────────────────────

const numOf = (s: string) => {
  const n = Number(s.replace(/[^\d.eE+-]/g, ""));
  return s.trim() && Number.isFinite(n) && /\d/.test(s) ? n : null;
};

function Table({ v }: { v: TableVisual }) {
  const [sort, setSort] = useState<{ col: number; dir: 1 | -1 } | null>(null);
  const rows = useMemo(() => {
    if (!sort) return v.rows;
    const { col, dir } = sort;
    return [...v.rows].sort((a, b) => {
      const na = numOf(a[col] ?? "");
      const nb = numOf(b[col] ?? "");
      if (na != null && nb != null) return (na - nb) * dir;
      return (a[col] ?? "").localeCompare(b[col] ?? "", undefined, { numeric: true }) * dir;
    });
  }, [v.rows, sort]);
  return (
    <div className="viz-table" tabIndex={0} role="region" aria-label={v.title ?? "Table"}>
      <table>
        <thead>
          <tr>
            {v.columns.map((c, i) => (
              <th
                key={i}
                style={{ textAlign: v.align?.[i] ?? "left" }}
                aria-sort={sort?.col === i ? (sort.dir === 1 ? "ascending" : "descending") : undefined}
              >
                <button
                  className="viz-th"
                  onClick={() => setSort((s) => (s?.col === i ? (s.dir === 1 ? { col: i, dir: -1 } : null) : { col: i, dir: 1 }))}
                  title="Sort"
                >
                  {c}
                  <ArrowDownUp size={11} strokeWidth={2} className={cx("viz-th__icon", sort?.col === i && "is-on")} aria-hidden />
                </button>
              </th>
            ))}
          </tr>
        </thead>
        <tbody className="selectable">
          {rows.map((r, i) => (
            <tr key={i}>
              {v.columns.map((_, k) => (
                <td key={k} style={{ textAlign: v.align?.[k] ?? "left" }} className={v.align?.[k] === "right" ? "num" : undefined}>
                  {r[k] ?? ""}
                </td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

// ───────────────────────── card ─────────────────────────

function Card({ v }: { v: CardVisual }) {
  const [imgOk, setImgOk] = useState(true);
  const src = safeImageSrc(v.image?.url);
  // Only a title and several links (the briefing's headlines): read as a list, one wrapping row per link.
  const list = !src && !v.body && !v.facts?.length && (v.links?.length ?? 0) > 1;
  // A body of several lines (a briefing section's written version) shows every line, not a clamped paragraph.
  const lines = !!v.body && v.body.includes("\n");
  return (
    <article className={cx("viz viz--card", src && imgOk && "has-image", list && "is-list", lines && "has-lines")}>
      {src && imgOk && <img className="viz-card__img" src={src} alt={v.image?.alt ?? ""} loading="lazy" referrerPolicy="no-referrer" onError={() => setImgOk(false)} />}
      <div className="viz-card__main">
        <h4 className="viz-card__title selectable">{v.title}</h4>
        {v.subtitle && <p className="viz-card__sub selectable">{v.subtitle}</p>}
        {v.body && <p className="viz-card__body selectable">{v.body}</p>}
        {!!v.facts?.length && (
          <dl className="viz-facts selectable">
            {v.facts.map((f, i) => (
              <div key={i} className="viz-facts__row">
                <dt>{f.label}</dt>
                <dd className="num">{f.value}</dd>
              </div>
            ))}
          </dl>
        )}
        {!!v.links?.length && (
          <div className="viz-links">
            {v.links.map((l, i) => (
              <a
                key={i}
                className="viz-btn viz-btn--link"
                href={l.url}
                onClick={(e) => {
                  e.preventDefault();
                  openExternal(l.url);
                }}
              >
                <ExternalLink size={13} strokeWidth={1.8} aria-hidden />
                {l.detail ? (
                  <span className="viz-link__text">
                    <span>{l.label}</span>
                    <span className="viz-link__detail">{l.detail}</span>
                  </span>
                ) : (
                  <span>{l.label}</span>
                )}
              </a>
            ))}
          </div>
        )}
        {v.caption && <p className="viz__caption">{v.caption}</p>}
      </div>
    </article>
  );
}

// ───────────────────────── timeline ─────────────────────────

function Timeline({ v }: { v: TimelineVisual }) {
  return (
    <ol className="viz-timeline selectable">
      {v.items.map((it, i) => (
        <li key={i} className="viz-timeline__item">
          <span className="viz-timeline__dot" aria-hidden />
          {it.date && <span className="viz-timeline__date num">{it.date}</span>}
          <span className="viz-timeline__title">{it.title}</span>
          {it.detail && <span className="viz-timeline__detail">{it.detail}</span>}
        </li>
      ))}
    </ol>
  );
}

// ───────────────────────── steps / checklist ─────────────────────────

/** A saved list (v.listId): shows the list as it is now and ticks it for real. Falls back to the snapshot
 *  (ticks local) when the list is gone or the core is older. */
function LiveChecklist({ v }: { v: ChecklistVisual }) {
  const live = useJarvis((s) => s.lists?.find((l) => l.id === v.listId));
  if (!live) return <Checklist v={v} snapshot />;
  const done = live.items.filter((i) => i.done).length;
  const shown = live.items.slice(0, 60);
  return (
    <>
      <ul className="viz-check">
        {shown.map((it) => (
          <li key={it.id}>
            <label className={cx("viz-check__item", it.done && "is-done")}>
              <input type="checkbox" checked={it.done} onChange={() => void rpcSafe("lists.update", { list: live.id, itemId: it.id, done: !it.done }, "Couldn't tick that")} />
              <span className="viz-check__box" aria-hidden>
                {it.done && <Check size={12} strokeWidth={2.6} />}
              </span>
              <span className="viz-check__text">
                <span>{it.text}</span>
              </span>
            </label>
          </li>
        ))}
      </ul>
      <p className="viz__caption num" aria-live="polite">
        {live.items.length ? `${done} of ${live.items.length} done` : "Empty"}
        {live.items.length > shown.length ? ` · +${live.items.length - shown.length} more` : ""}
      </p>
    </>
  );
}

function Checklist({ v, snapshot }: { v: ChecklistVisual; snapshot?: boolean }) {
  const [done, setDone] = useState<boolean[]>(() => v.items.map((i) => !!i.done));
  if (v.listId && v.style === "checklist" && !snapshot) return <LiveChecklist v={v} />;
  if (v.style === "checklist") {
    const count = done.filter(Boolean).length;
    return (
      <>
        <ul className="viz-check">
          {v.items.map((it, i) => (
            <li key={i}>
              <label className={cx("viz-check__item", done[i] && "is-done")}>
                <input type="checkbox" checked={done[i]} onChange={() => setDone((d) => d.map((x, k) => (k === i ? !x : x)))} />
                <span className="viz-check__box" aria-hidden>
                  {done[i] && <Check size={12} strokeWidth={2.6} />}
                </span>
                <span className="viz-check__text">
                  <span>{it.text}</span>
                  {it.detail && <span className="viz-check__detail">{it.detail}</span>}
                </span>
              </label>
            </li>
          ))}
        </ul>
        <p className="viz__caption num" aria-live="polite">
          {count} of {v.items.length} done
        </p>
      </>
    );
  }
  return (
    <ol className="viz-steps selectable">
      {v.items.map((it, i) => (
        <li key={i} className="viz-steps__item">
          <span className="viz-steps__n num" aria-hidden>
            {i + 1}
          </span>
          <span className="viz-steps__text">
            <span>{it.text}</span>
            {it.detail && <span className="viz-steps__detail">{it.detail}</span>}
          </span>
        </li>
      ))}
    </ol>
  );
}

// ───────────────────────── diagram ─────────────────────────

interface LaidNode {
  id: string;
  label: string;
  x: number;
  y: number;
  w: number;
  h: number;
}

export function layoutDiagram(v: DiagramVisual, direction: DiagramVisual["direction"] = v.direction) {
  const ids = v.nodes.map((n) => n.id);
  const out = new Map<string, string[]>(ids.map((id) => [id, []]));
  const inc = new Map<string, string[]>(ids.map((id) => [id, []]));
  for (const e of v.edges) {
    if (!out.has(e.from) || !out.has(e.to)) continue;
    out.get(e.from)!.push(e.to);
    inc.get(e.to)!.push(e.from);
  }
  // Longest-path layering; back edges (cycles) are ignored via the DFS "visiting" set.
  const layer = new Map<string, number>();
  const visiting = new Set<string>();
  const depth = (id: string): number => {
    if (layer.has(id)) return layer.get(id)!;
    visiting.add(id);
    let d = 0;
    for (const p of inc.get(id) ?? []) if (!visiting.has(p)) d = Math.max(d, depth(p) + 1);
    visiting.delete(id);
    layer.set(id, d);
    return d;
  };
  ids.forEach(depth);
  const layers: string[][] = [];
  for (const id of ids) (layers[layer.get(id)!] ??= []).push(id);
  // One barycentre pass to reduce crossings.
  const pos = new Map<string, number>();
  layers.forEach((l, li) => {
    if (li > 0) {
      const bc = (id: string) => {
        const ps = (inc.get(id) ?? []).filter((p) => pos.has(p));
        return ps.length ? ps.reduce((s, p) => s + pos.get(p)!, 0) / ps.length : Infinity;
      };
      l.sort((a, b) => bc(a) - bc(b));
    }
    l.forEach((id, i) => pos.set(id, i));
  });
  const LR = direction !== "TB";
  const H = 34;
  const label = new Map(v.nodes.map((n) => [n.id, n.label]));
  const wOf = (id: string) => Math.max(72, Math.min(176, label.get(id)!.length * 6.9 + 28));
  const nodes: LaidNode[] = [];
  // Labelled edges sit in the gap after their source layer, so widen just that gap to fit the label.
  const gapAfter = (li: number) => {
    const longest = Math.max(0, ...v.edges.filter((e) => layer.get(e.from) === li).map((e) => e.label?.length ?? 0));
    return LR ? Math.max(54, longest ? longest * 6.4 + 40 : 0) : Math.max(46, longest ? 50 : 0);
  };
  const GAP_CROSS = LR ? 14 : 16;
  let main = 0;
  const crossSize = layers.map((l) => (LR ? l.length * H + (l.length - 1) * GAP_CROSS : l.reduce((s, id) => s + wOf(id), 0) + (l.length - 1) * GAP_CROSS));
  const maxCross = Math.max(...crossSize);
  layers.forEach((l, li) => {
    const thick = LR ? Math.max(...l.map(wOf)) : H;
    let c = (maxCross - (crossSize[li] ?? 0)) / 2;
    for (const id of l) {
      const w = wOf(id);
      if (LR) {
        nodes.push({ id, label: label.get(id)!, x: main + (thick - w) / 2, y: c, w, h: H });
        c += H + GAP_CROSS;
      } else {
        nodes.push({ id, label: label.get(id)!, x: c, y: main, w, h: H });
        c += w + GAP_CROSS;
      }
    }
    main += thick + gapAfter(li);
  });
  main -= gapAfter(layers.length - 1);
  return { nodes, width: LR ? main : maxCross, height: LR ? maxCross : main, LR };
}

function Diagram({ v }: { v: DiagramVisual }) {
  const id = useId();
  const pad = 6;
  const [box, avail] = useWidth<HTMLDivElement>(600);
  const asked = useMemo(() => layoutDiagram(v), [v]);
  const turned = useMemo(() => (asked.LR ? layoutDiagram(v, "TB") : null), [v, asked]);
  // A left-to-right flow that doesn't fit the card turns top-to-bottom instead of running off the edge.
  const L = asked.width + pad * 2 > avail && turned && turned.width < asked.width ? turned : asked;
  const byId = new Map(L.nodes.map((n) => [n.id, n]));
  const natW = L.width + pad * 2;
  const natH = L.height + pad * 2;
  // Whatever is still too wide shrinks to fit (text stays legible down to ~60%); only beyond that does it scroll.
  const fit = natW > avail ? Math.max(avail / natW, 0.6) : 1;
  const desc = `Diagram: ${v.edges.map((e) => `${byId.get(e.from)?.label} to ${byId.get(e.to)?.label}${e.label ? ` (${e.label})` : ""}`).join("; ")}`;
  return (
    <div ref={box} className="viz-diagram" tabIndex={0} role="region" aria-label={v.title ?? "Diagram"}>
      <svg width={natW * fit} height={natH * fit} viewBox={`${-pad} ${-pad} ${natW} ${natH}`} role="img" aria-label={desc}>
        <defs>
          <marker id={`${id}-arrow`} viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse">
            <path d="M0,0 L10,5 L0,10 z" className="viz-diagram__arrow" />
          </marker>
        </defs>
        {v.edges.map((e, i) => {
          const a = byId.get(e.from);
          const b = byId.get(e.to);
          if (!a || !b) return null;
          let x1, y1, x2, y2, d;
          const back = L.LR ? b.x <= a.x : b.y <= a.y;
          if (L.LR && !back) {
            [x1, y1, x2, y2] = [a.x + a.w, a.y + a.h / 2, b.x - 2, b.y + b.h / 2];
            const mx = (x1 + x2) / 2;
            d = `M${x1},${y1} C${mx},${y1} ${mx},${y2} ${x2},${y2}`;
          } else if (!L.LR && !back) {
            [x1, y1, x2, y2] = [a.x + a.w / 2, a.y + a.h, b.x + b.w / 2, b.y - 2];
            const my = (y1 + y2) / 2;
            d = `M${x1},${y1} C${x1},${my} ${x2},${my} ${x2},${y2}`;
          } else {
            // back edge: loop around outside
            [x1, y1, x2, y2] = L.LR ? [a.x + a.w / 2, a.y + a.h, b.x + b.w / 2, b.y + b.h + 2] : [a.x + a.w, a.y + a.h / 2, b.x + b.w + 2, b.y + b.h / 2];
            d = L.LR
              ? `M${x1},${y1} C${x1},${y1 + 34} ${x2},${y2 + 34} ${x2},${y2}`
              : `M${x1},${y1} C${x1 + 40},${y1} ${x2 + 40},${y2} ${x2},${y2}`;
          }
          const lx = (x1 + x2) / 2;
          const ly = (y1 + y2) / 2 + (back ? (L.LR ? 26 : 0) : 0);
          return (
            <g key={i}>
              <path d={d} className="viz-diagram__edge" markerEnd={`url(#${id}-arrow)`} />
              {e.label && (
                <g transform={`translate(${lx + (back && !L.LR ? 30 : 0)},${ly})`}>
                  <rect x={-(e.label.length * 3.2 + 6)} y={-9} width={e.label.length * 6.4 + 12} height={18} rx={9} className="viz-diagram__elabel-bg" />
                  <text textAnchor="middle" dy="0.34em" className="viz-diagram__elabel">
                    {e.label}
                  </text>
                </g>
              )}
            </g>
          );
        })}
        {L.nodes.map((n) => (
          <g key={n.id} transform={`translate(${n.x},${n.y})`}>
            <rect width={n.w} height={n.h} rx={9} className="viz-diagram__node" />
            <text x={n.w / 2} y={n.h / 2} dy="0.34em" textAnchor="middle" className="viz-diagram__label">
              {n.label.length > 24 ? n.label.slice(0, 23) + "…" : n.label}
            </text>
          </g>
        ))}
      </svg>
    </div>
  );
}

// ───────────────────────── quiz ─────────────────────────

function Quiz({ v }: { v: QuizVisual }) {
  const [picked, setPicked] = useState<number | null>(null);
  const answered = picked != null;
  return (
    <div className="viz-quiz">
      <p className="viz-quiz__q selectable">{v.question}</p>
      <div className="viz-quiz__opts" role="group" aria-label="Choices">
        {v.options.map((o, i) => {
          const right = answered && i === v.answer;
          const wrong = answered && i === picked && i !== v.answer;
          return (
            <button
              key={i}
              className={cx("viz-quiz__opt", right && "is-right", wrong && "is-wrong", answered && !right && !wrong && "is-muted")}
              disabled={answered}
              aria-pressed={picked === i}
              onClick={() => setPicked(i)}
            >
              <span className="viz-quiz__key num" aria-hidden>
                {right ? <Check size={12} strokeWidth={2.6} /> : wrong ? <X size={12} strokeWidth={2.6} /> : String.fromCharCode(65 + i)}
              </span>
              <span>{o}</span>
            </button>
          );
        })}
      </div>
      {answered && (
        <p className={cx("viz-quiz__result", picked === v.answer ? "is-right" : "is-wrong")} role="status">
          <strong>{picked === v.answer ? "Correct." : `Not quite — it's ${String.fromCharCode(65 + v.answer)}.`}</strong>
          {v.explanation && <span className="dim"> {v.explanation}</span>}
        </p>
      )}
    </div>
  );
}
