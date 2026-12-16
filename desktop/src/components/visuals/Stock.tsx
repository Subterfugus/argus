/**
 * Stock widgets (protocol StockVisual / StocksVisual, from core's stock_analysis). Hand-rolled SVG like the other
 * visuals. Sections are divided by single hairlines; colour only carries meaning: green up, red down, the theme
 * accent for the selected range, and (compare only) one fixed hue per symbol. Every chart has a crosshair readout
 * that follows the mouse or the arrow keys, and a hidden table for screen readers.
 */
import { useEffect, useId, useMemo, useRef, useState, type KeyboardEvent, type ReactNode } from "react";
import type { StockSeries, StocksVisual, StockVisual } from "@jarvis/protocol";
import { cx } from "../ui";
import { openExternal } from "./util";

// ───────────── shared ─────────────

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

const MINUS = "−";
const signed = (n: number, d = 1) => `${n >= 0 ? "+" : MINUS}${Math.abs(n).toFixed(Math.abs(n) >= 100 ? 0 : d)}%`;
const tone = (n: number | undefined) => (n === undefined ? undefined : n >= 0 ? "is-up" : "is-down");

function money(n: number, cur: string, compact = false): string {
  try {
    return new Intl.NumberFormat("en-US", { style: "currency", currency: cur, maximumFractionDigits: compact || Math.abs(n) >= 1000 ? 0 : 2, minimumFractionDigits: compact || Math.abs(n) >= 1000 ? 0 : 2 })
      .format(n)
      .replace("-", MINUS);
  } catch {
    return `${n.toFixed(2)} ${cur}`;
  }
}

function big(n: number, cur: string): string {
  const a = Math.abs(n);
  const [d, u] = a >= 1e12 ? [1e12, "T"] : a >= 1e9 ? [1e9, "B"] : a >= 1e6 ? [1e6, "M"] : [1, ""];
  const v = a / d;
  const s = v.toFixed(v >= 100 ? 0 : v >= 10 ? 1 : 2).replace(/(\.\d*?)0+$/, "$1").replace(/\.$/, "");
  const sym = ({ USD: "$", EUR: "€", GBP: "£", JPY: "¥" } as Record<string, string>)[cur] ?? "";
  return `${n < 0 ? MINUS : ""}${sym}${s}${u}${sym ? "" : ` ${cur}`}`;
}

function niceStep(range: number, target: number) {
  const raw = range / Math.max(1, target);
  const mag = 10 ** Math.floor(Math.log10(raw));
  const f = raw / mag;
  return (f <= 1 ? 1 : f <= 2 ? 2 : f <= 2.5 ? 2.5 : f <= 5 ? 5 : 10) * mag;
}

function ticksFor(lo: number, hi: number, n = 4) {
  if (lo === hi) {
    lo -= 1;
    hi += 1;
  }
  const step = niceStep(hi - lo, n);
  const y0 = Math.floor(lo / step) * step;
  const y1 = Math.ceil(hi / step) * step;
  const t: number[] = [];
  for (let v = y0; v <= y1 + step / 2; v += step) t.push(+v.toFixed(10));
  return { y0, y1, ticks: t, step };
}

const ago = (ms: number) => {
  const m = Math.round((Date.now() - ms) / 60_000);
  if (m < 60) return `${Math.max(1, m)} min ago`;
  if (m < 48 * 60) return `${Math.round(m / 60)} h ago`;
  return new Date(ms).toLocaleDateString(undefined, { month: "short", day: "numeric" });
};

const STATE = { open: "Market open", pre: "Pre-market", post: "After hours", closed: "Market closed" } as const;

function asOfText(ms: number, state?: StockVisual["marketState"]) {
  const d = new Date(ms);
  const today = new Date().toDateString() === d.toDateString();
  const t = d.toLocaleString(undefined, { ...(today ? {} : { month: "short", day: "numeric" }), hour: "numeric", minute: "2-digit" });
  return `${state ? `${STATE[state]} · ` : ""}as of ${t}`;
}

/** A link that opens in the system browser. */
function Ext({ href, children, className }: { href: string; children: ReactNode; className?: string }) {
  return (
    <a
      href={href}
      className={className}
      onClick={(e) => {
        e.preventDefault();
        openExternal(href);
      }}
    >
      {children}
    </a>
  );
}

// ───────────── ranges ─────────────

type RangeKey = "1D" | "5D" | "1M" | "6M" | "YTD" | "1Y" | "5Y";
const RANGES: RangeKey[] = ["1D", "5D", "1M", "6M", "YTD", "1Y", "5Y"];

interface Pts {
  /** Unix seconds per point. */
  t: number[];
  c: number[];
  b?: number[];
  /** The base the range's change is measured from (yesterday's close for 1D, else the first point). */
  base: number;
  bBase?: number;
  intraday: boolean;
}

const times = (s: { start: number; step: number; t: number[] }) => s.t.map((x) => s.start + x * s.step);

/** Cut the series for a range: 1M/6M/YTD from the daily year, keeping one point before the cut as the base. */
function sliceRange(series: StockSeries[], key: RangeKey, asOf: number): Pts | undefined {
  const by = (r: StockSeries["range"]) => series.find((s) => s.range === r);
  const src = key === "1D" ? by("1D") : key === "5D" ? by("5D") : key === "5Y" ? by("5Y") : by("1Y");
  if (!src || src.t.length < 2) return undefined;
  let t = times(src);
  let c = src.c;
  let b = src.b;
  if (key === "1M" || key === "6M" || key === "YTD") {
    const now = new Date(asOf);
    const cut = key === "YTD" ? new Date(now.getFullYear(), 0, 1) : new Date(now.getFullYear(), now.getMonth() - (key === "1M" ? 1 : 6), now.getDate());
    const cs = cut.getTime() / 1000;
    let i = t.findIndex((x) => x >= cs);
    if (i < 0) return undefined;
    if (i > 0) i -= 1;
    t = t.slice(i);
    c = c.slice(i);
    b = b?.slice(i);
  }
  if (c.length < 2) return undefined;
  const base = key === "1D" && src.prevClose ? src.prevClose : c[0]!;
  return { t, c, b, base, bBase: b?.[0], intraday: key === "1D" || key === "5D" };
}

function fmtTick(sec: number, key: RangeKey): string {
  const d = new Date(sec * 1000);
  if (key === "1D") return d.toLocaleTimeString(undefined, { hour: "numeric", minute: d.getMinutes() ? "2-digit" : undefined });
  if (key === "5D") return d.toLocaleDateString(undefined, { weekday: "short" });
  if (key === "1M") return d.toLocaleDateString(undefined, { month: "short", day: "numeric" });
  if (key === "5Y") return String(d.getFullYear());
  return d.toLocaleDateString(undefined, { month: "short" });
}

function fmtWhen(sec: number, intraday: boolean): string {
  const d = new Date(sec * 1000);
  return intraday
    ? d.toLocaleString(undefined, { weekday: "short", month: "short", day: "numeric", hour: "numeric", minute: "2-digit" })
    : d.toLocaleDateString(undefined, { weekday: "short", month: "short", day: "numeric", year: "numeric" });
}

/** x labels: up to `max` evenly spread points whose label changes. */
function xLabels(t: number[], key: RangeKey, max: number): { i: number; label: string }[] {
  const out: { i: number; label: string }[] = [];
  if (key === "5D") {
    // One label per trading day, at its first bar.
    let last = "";
    t.forEach((x, i) => {
      const l = fmtTick(x, key);
      if (l !== last) out.push({ i, label: l });
      last = l;
    });
    return out.length > max ? out.filter((_, k) => k % Math.ceil(out.length / max) === 0) : out;
  }
  const n = Math.max(2, max);
  let last = "";
  for (let k = 0; k < n; k++) {
    const i = Math.round(((t.length - 1) * (k + 0.5)) / n);
    const l = fmtTick(t[i]!, key);
    if (l !== last) out.push({ i, label: l });
    last = l;
  }
  return out;
}

function RangeButtons({ value, onChange, keys, label }: { value: string; onChange: (k: never) => void; keys: readonly string[]; label: string }) {
  const refs = useRef<(HTMLButtonElement | null)[]>([]);
  const onKey = (e: KeyboardEvent, i: number) => {
    const d = e.key === "ArrowRight" ? 1 : e.key === "ArrowLeft" ? -1 : 0;
    if (!d) return;
    e.preventDefault();
    const j = (i + d + keys.length) % keys.length;
    (onChange as (k: string) => void)(keys[j]!);
    refs.current[j]?.focus();
  };
  return (
    <div className="stk-ranges" role="radiogroup" aria-label={label}>
      {keys.map((k, i) => (
        <button
          key={k}
          ref={(el) => {
            refs.current[i] = el;
          }}
          type="button"
          role="radio"
          aria-checked={value === k}
          tabIndex={value === k ? 0 : -1}
          className={cx("stk-range", value === k && "is-on")}
          onClick={() => (onChange as (k: string) => void)(k)}
          onKeyDown={(e) => onKey(e, i)}
        >
          {k}
        </button>
      ))}
    </div>
  );
}

function Toggle({ on, onChange, children }: { on: boolean; onChange: (v: boolean) => void; children: ReactNode }) {
  return (
    <button type="button" className={cx("stk-toggle", on && "is-on")} aria-pressed={on} onClick={() => onChange(!on)}>
      <span className="stk-toggle__box" aria-hidden />
      {children}
    </button>
  );
}

// ───────────── price chart ─────────────

function PriceChart({ v, range, bench }: { v: StockVisual; range: RangeKey; bench: boolean }) {
  const [ref, width] = useWidth<HTMLDivElement>(560);
  const [active, setActive] = useState<number | null>(null);
  const p = useMemo(() => sliceRange(v.series, range, v.asOf), [v, range]);
  useEffect(() => setActive(null), [range]);
  if (!p) return <div className="stk-chart stk-chart--empty" ref={ref}>No prices for this range.</div>;
  const narrow = width < 480;
  const H = narrow ? 170 : 220;
  const n = p.c.length;
  const showB = bench && !!p.b && p.bBase;
  const scaledB = showB ? p.b!.map((x) => (x / p.bBase!) * p.c[0]!) : undefined;
  const vals = [...p.c, ...(scaledB ?? []), ...(range === "1D" ? [p.base] : [])];
  const { y0, y1, ticks } = ticksFor(Math.min(...vals), Math.max(...vals), narrow ? 3 : 4);
  const tickLabels = ticks.map((t) => money(t, v.currency, y1 - y0 >= 20));
  const padR = Math.max(...tickLabels.map((t) => t.length)) * 6.4 + 10;
  const padL = 4;
  const padT = 8;
  const padB = 22;
  const pw = Math.max(40, width - padL - padR);
  const ph = H - padT - padB;
  const x = (i: number) => padL + (n === 1 ? pw / 2 : (pw * i) / (n - 1));
  const y = (val: number) => padT + ph - ((val - y0) / (y1 - y0)) * ph;
  const last = p.c[n - 1]!;
  const ch = (last / p.base - 1) * 100;
  const up = ch >= 0;
  const path = p.c.map((c, i) => `${i ? "L" : "M"}${x(i).toFixed(1)},${y(c).toFixed(1)}`).join("");
  const bPath = scaledB?.map((c, i) => `${i ? "L" : "M"}${x(i).toFixed(1)},${y(c).toFixed(1)}`).join("");
  const labels = xLabels(p.t, range, Math.max(2, Math.floor(pw / 90)));

  const onKey = (e: KeyboardEvent) => {
    if (e.key === "ArrowRight" || e.key === "ArrowLeft") {
      e.preventDefault();
      const step = e.shiftKey ? Math.max(1, Math.round(n / 10)) : 1;
      setActive((a) => Math.max(0, Math.min(n - 1, (a ?? (e.key === "ArrowRight" ? -1 : n)) + (e.key === "ArrowRight" ? step : -step))));
    } else if (e.key === "Home") setActive(0);
    else if (e.key === "End") setActive(n - 1);
    else if (e.key === "Escape") setActive(null);
  };
  const a = active;
  const tipLeft = a != null ? Math.min(Math.max(x(a), 86), width - 86) : 0;
  const aCh = a != null ? (p.c[a]! / p.base - 1) * 100 : 0;
  const bCh = a != null && p.b && p.bBase ? (p.b[a]! / p.bBase - 1) * 100 : undefined;

  return (
    <div className="stk-chart" ref={ref}>
      <svg
        width={width}
        height={H}
        role="img"
        tabIndex={0}
        aria-label={`${v.symbol} price over ${range}: ${signed(ch)}. Arrow keys read values.`}
        className="stk-chart__svg"
        onKeyDown={onKey}
        onBlur={() => setActive(null)}
        onMouseMove={(e) => {
          const r = e.currentTarget.getBoundingClientRect();
          const i = Math.round(((e.clientX - r.left - padL) / pw) * (n - 1));
          setActive(i >= 0 && i < n ? i : null);
        }}
        onMouseLeave={() => setActive(null)}
      >
        {ticks.map((t, i) => (
          <g key={i}>
            <line x1={padL} x2={padL + pw} y1={y(t)} y2={y(t)} className="viz-grid" />
            <text x={width - 2} y={y(t)} dy="0.32em" textAnchor="end" className="viz-axis">
              {tickLabels[i]}
            </text>
          </g>
        ))}
        {labels.map((l) => (
          <text key={l.i} x={Math.min(Math.max(x(l.i), padL + 14), padL + pw - 14)} y={H - 5} textAnchor="middle" className="viz-axis">
            {l.label}
          </text>
        ))}
        {range === "1D" && (
          <g>
            <line x1={padL} x2={padL + pw} y1={y(p.base)} y2={y(p.base)} className="stk-prev" />
            <text x={padL + 2} y={y(p.base) - 4} className="viz-axis stk-prev__label">
              Prev close {money(p.base, v.currency)}
            </text>
          </g>
        )}
        {bPath && <path d={bPath} className="stk-bench" />}
        <path d={path} className={cx("stk-line", up ? "is-up" : "is-down")} />
        {a != null && (
          <g>
            <line x1={x(a)} x2={x(a)} y1={padT} y2={padT + ph} className="viz-guide" />
            {scaledB && <circle cx={x(a)} cy={y(scaledB[a]!)} r={3} className="stk-bench-dot" />}
            <circle cx={x(a)} cy={y(p.c[a]!)} r={4} className={cx("stk-dot", up ? "is-up" : "is-down")} />
          </g>
        )}
        {a == null && <circle cx={x(n - 1)} cy={y(last)} r={3} className={cx("stk-dot", up ? "is-up" : "is-down")} />}
      </svg>
      {a != null && (
        <div className="viz-tip-box stk-tip" style={{ left: tipLeft }} role="status">
          <div className="viz-tip-box__label">{fmtWhen(p.t[a]!, p.intraday)}</div>
          <div className="viz-tip-box__row">
            <span className="dim">{v.symbol}</span>
            <strong className="num">{money(p.c[a]!, v.currency)}</strong>
            <span className={cx("num", tone(aCh))}>{signed(aCh)}</span>
          </div>
          {bench && bCh !== undefined && (
            <div className="viz-tip-box__row">
              <span className="dim">{v.benchmark ?? "S&P 500"}</span>
              <span className={cx("num", tone(bCh))}>{signed(bCh)}</span>
            </div>
          )}
        </div>
      )}
      <table className="sr-only">
        <caption>
          {v.symbol} closing prices, {range}
        </caption>
        <tbody>
          {p.c.map((c, i) => (i % Math.max(1, Math.floor(n / 40)) === 0 || i === n - 1 ? (
            <tr key={i}>
              <th>{fmtWhen(p.t[i]!, p.intraday)}</th>
              <td>{money(c, v.currency)}</td>
            </tr>
          ) : null))}
        </tbody>
      </table>
    </div>
  );
}

// ───────────── financial bars ─────────────

const FIN_KEYS = [
  ["revenue", "Revenue"],
  ["netIncome", "Net income"],
  ["fcf", "Free cash flow"],
] as const;

function FinancialBars({ v }: { v: StockVisual }) {
  const [ref, width] = useWidth<HTMLDivElement>(560);
  const [active, setActive] = useState<number | null>(null);
  const years = v.financials!.years;
  const keys = FIN_KEYS.filter(([k]) => years.some((y) => y[k] !== undefined));
  const all = years.flatMap((y) => keys.map(([k]) => y[k]).filter((x): x is number => x !== undefined));
  const { y0, y1, ticks } = ticksFor(Math.min(0, ...all), Math.max(0, ...all), 3);
  const cur = v.currency;
  const tickLabels = ticks.map((t) => big(t, cur));
  const H = 150;
  const padL = Math.max(...tickLabels.map((t) => t.length)) * 6.4 + 8;
  const padT = 6;
  const padB = 20;
  const pw = Math.max(60, width - padL - 4);
  const ph = H - padT - padB;
  const band = pw / years.length;
  // "FY2023" needs ~44 px; in a narrow chat the bands are tighter, so "FY23".
  const yearLabel = (l: string) => (band < 50 ? l.replace(/^FY(\d{2})(\d{2})$/, "FY$2") : l);
  const y = (val: number) => padT + ph - ((val - y0) / (y1 - y0)) * ph;
  const groupW = Math.min(band * 0.7, 22 * keys.length + 4 * (keys.length - 1));
  const barW = (groupW - 2 * (keys.length - 1)) / keys.length;
  const zero = y(0);
  const margins = years.map((yr) => (yr.netIncome !== undefined && yr.revenue ? (yr.netIncome / yr.revenue) * 100 : undefined));
  const fcfM = years.map((yr) => (yr.fcf !== undefined && yr.revenue ? (yr.fcf / yr.revenue) * 100 : undefined));

  return (
    <div className="stk-fin" ref={ref}>
      <ul className="viz-legend stk-legend" aria-hidden>
        {keys.map(([k, label], i) => (
          <li key={k} className={`stk-c${i}`}>
            <span className="viz-legend__sw" />
            {label}
          </li>
        ))}
      </ul>
      <div className="stk-fin__plot">
        <svg width={width} height={H} role="img" aria-label={`Revenue, net income and free cash flow by year, ${years.map((y) => y.label).join(", ")}.`} onMouseLeave={() => setActive(null)}>
          {ticks.map((t, i) => (
            <g key={i}>
              <line x1={padL} x2={padL + pw} y1={y(t)} y2={y(t)} className={cx("viz-grid", t === 0 && "is-zero")} />
              <text x={padL - 6} y={y(t)} dy="0.32em" textAnchor="end" className="viz-axis">
                {tickLabels[i]}
              </text>
            </g>
          ))}
          {years.map((yr, i) => {
            const cx0 = padL + band * (i + 0.5) - groupW / 2;
            return (
              <g key={yr.label} onMouseEnter={() => setActive(i)} onFocus={() => setActive(i)} onBlur={() => setActive(null)} tabIndex={0} role="img" aria-label={`${yr.label}: ${keys.map(([k, l]) => `${l} ${yr[k] === undefined ? "n/a" : big(yr[k]!, cur)}`).join(", ")}`} className="stk-fin__year">
                <rect x={padL + band * i} y={padT} width={band} height={ph} className={cx("stk-fin__hit", active === i && "is-active")} />
                {keys.map(([k], j) => {
                  const val = yr[k];
                  if (val === undefined) return null;
                  const top = Math.min(y(val), zero);
                  const h = Math.max(1, Math.abs(zero - y(val)));
                  return <rect key={k} x={cx0 + j * (barW + 2)} y={top} width={barW} height={h} rx={Math.min(2, barW / 3)} className={cx("stk-bar", `stk-c${j}`)} />;
                })}
                <text x={padL + band * (i + 0.5)} y={H - 5} textAnchor="middle" className={cx("viz-axis", active === i && "is-active")}>
                  {yearLabel(yr.label)}
                </text>
              </g>
            );
          })}
        </svg>
        {active != null && (
          <div className="viz-tip-box" style={{ left: Math.min(Math.max(padL + band * (active + 0.5), 80), width - 80) }} role="status">
            <div className="viz-tip-box__label">{years[active]!.label}</div>
            {keys.map(([k, label], j) => (
              <div key={k} className={cx("viz-tip-box__row", `stk-c${j}`)}>
                <span className="viz-legend__sw" />
                <span className="dim">{label}</span>
                <strong className="num">{years[active]![k] === undefined ? "—" : big(years[active]![k]!, cur)}</strong>
              </div>
            ))}
          </div>
        )}
      </div>
      {/* Margins as figures under each year (one axis per chart: no second scale for percentages). */}
      <div className="stk-margins" style={{ paddingLeft: padL, gridTemplateColumns: `repeat(${years.length}, 1fr)` }}>
        {margins.some((m) => m !== undefined) && (
          <>
            {margins.map((m, i) => (
              <span key={i} className={cx("num", m !== undefined && m < 0 && "is-down")}>
                {m === undefined ? "—" : `${m < 0 ? MINUS : ""}${Math.abs(m).toFixed(0)}%`}
              </span>
            ))}
          </>
        )}
      </div>
      <div className="stk-margins__label" style={{ paddingLeft: padL }}>
        Net margin{fcfM.some((m) => m !== undefined) ? ` · FCF margin ${fcfM.map((m) => (m === undefined ? "—" : `${m < 0 ? MINUS : ""}${Math.abs(m).toFixed(0)}%`)).join(" / ")}` : ""}
      </div>
      <table className="sr-only">
        <thead>
          <tr>
            <th>Year</th>
            {keys.map(([k, l]) => (
              <th key={k}>{l}</th>
            ))}
          </tr>
        </thead>
        <tbody>
          {years.map((yr) => (
            <tr key={yr.label}>
              <th>{yr.label}</th>
              {keys.map(([k]) => (
                <td key={k}>{yr[k] === undefined ? "" : big(yr[k]!, cur)}</td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

// ───────────── valuation ─────────────

const mult = (n: number | null | undefined, unit?: "x" | "%") => (n === null || n === undefined ? "—" : unit === "%" ? `${n < 0 ? MINUS : ""}${Math.abs(n).toFixed(1)}%` : `${n.toFixed(n >= 100 ? 0 : 1)}×`);

/** Where "now" sits in its own past: a low–high line, a median tick and a dot (an arrow when outside). */
function PastRange({ row }: { row: NonNullable<StockVisual["valuation"]>["rows"][number] }) {
  if (row.low === undefined || row.high === undefined || row.now === undefined) return <span className="quiet">—</span>;
  const lo = Math.min(row.low, row.now);
  const hi = Math.max(row.high, row.now);
  const span = hi - lo || 1;
  const pos = (val: number) => `${((val - lo) / span) * 100}%`;
  const cheaper = row.better === "low" ? row.now < row.median! : row.now > row.median!;
  return (
    <span className="stk-past" title={`Own past ${mult(row.low, row.unit)}–${mult(row.high, row.unit)}, median ${mult(row.median, row.unit)}`}>
      <span className="stk-past__track">
        <span className="stk-past__span" style={{ left: pos(row.low), right: `${100 - ((row.high - lo) / span) * 100}%` }} />
        <span className="stk-past__med" style={{ left: pos(row.median!) }} />
        <span className={cx("stk-past__now", cheaper ? "is-up" : "is-down")} style={{ left: pos(row.now) }} />
      </span>
      <span className="stk-past__nums num">
        <span className="stk-past__lo">{mult(row.low, row.unit)} · </span>
        <span className="dim">med {mult(row.median, row.unit)}</span>
        <span className="stk-past__hi"> · {mult(row.high, row.unit)}</span>
      </span>
    </span>
  );
}

function ValuationTable({ v }: { v: StockVisual }) {
  const val = v.valuation!;
  const anyPast = val.rows.some((r) => r.low !== undefined);
  return (
    <div className="stk-val" role="region" aria-label="Valuation" tabIndex={-1}>
      <table>
        <thead>
          <tr>
            <th scope="col" />
            <th scope="col" className="num">
              {v.symbol}
            </th>
            {anyPast && (
              <th scope="col" className="stk-val__past">
                <span className="stk-wide-only">Its own past</span>
                <span className="stk-narrow-only">Past</span>
              </th>
            )}
            {val.peers.map((p) => (
              <th key={p} scope="col" className="num stk-val__peer">
                {p}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {val.rows.map((r) => (
            <tr key={r.label}>
              <th scope="row">{r.label}</th>
              <td className="num stk-val__now">{mult(r.now, r.unit)}</td>
              {anyPast && (
                <td className="stk-val__past">
                  <PastRange row={r} />
                </td>
              )}
              {val.peers.map((p, i) => (
                <td key={p} className="num stk-val__peer">
                  {mult(r.peers?.[i], r.unit)}
                </td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
      {(val.history || val.peers.length > 0) && (
        <p className="stk-note">
          {val.history ? `Own past: ${val.history}.` : ""} {val.peers.length ? `Peers: ${val.peers.join(", ")} (trailing figures).` : ""}
        </p>
      )}
    </div>
  );
}

// ───────────── the single-stock widget ─────────────

function Section({ title, children, className, aside }: { title: string; children: ReactNode; className?: string; aside?: ReactNode }) {
  const id = useId();
  return (
    <section className={cx("stk-sec", className)} aria-labelledby={id}>
      <div className="stk-sec__head">
        <h4 id={id} className="stk-sec__title">
          {title}
        </h4>
        {aside}
      </div>
      {children}
    </section>
  );
}

export function StockView({ v }: { v: StockVisual }) {
  const avail = RANGES.filter((k) => !!sliceRange(v.series, k, v.asOf));
  const [range, setRange] = useState<RangeKey>(avail.includes("1Y") ? "1Y" : (avail[0] ?? "1Y"));
  const [bench, setBench] = useState(false);
  const p = useMemo(() => sliceRange(v.series, range, v.asOf), [v, range]);
  const rangeCh = p ? (p.c[p.c.length - 1]! / p.base - 1) * 100 : undefined;
  const bCh = p?.b && p.bBase ? (p.b[p.b.length - 1]! / p.bBase - 1) * 100 : undefined;
  const meta = [v.symbol, v.exchange, v.sector, v.industry].filter(Boolean);
  const hasBench = !!v.benchmark && v.series.some((s) => s.b);

  return (
    <figure className="viz viz--stock" aria-label={`${v.name} (${v.symbol}) stock analysis`}>
      <header className="stk-head">
        <div className="stk-head__id">
          <span className="stk-name">{v.name}</span>
          <span className="stk-meta">{meta.join(" · ")}</span>
        </div>
        <div className="stk-head__px">
          <span className="stk-price num">{money(v.price, v.currency)}</span>
          {v.changePct !== undefined && (
            <span className={cx("stk-change num", tone(v.changePct))}>
              {v.change! >= 0 ? "+" : MINUS}
              {money(Math.abs(v.change!), v.currency).replace(MINUS, "")} ({signed(v.changePct, 2)}) today
            </span>
          )}
          <span className="stk-asof">{asOfText(v.asOf, v.marketState)}</span>
        </div>
      </header>

      <div className="stk-controls">
        <RangeButtons value={range} onChange={setRange as (k: never) => void} keys={avail} label="Chart range" />
        <div className="stk-controls__right">
          {rangeCh !== undefined && (
            <span className="stk-rangech num">
              <span className={tone(rangeCh)}>{signed(rangeCh)}</span>
              {bench && bCh !== undefined && <span className="dim"> · S&amp;P 500 {signed(bCh)}</span>}
            </span>
          )}
          {hasBench && (
            <Toggle on={bench} onChange={setBench}>
              vs S&amp;P 500
            </Toggle>
          )}
        </div>
      </div>
      {bench && hasBench && (
        <ul className="viz-legend stk-legend" aria-hidden>
          <li className={rangeCh !== undefined && rangeCh < 0 ? "stk-key--down" : "stk-key--up"}>
            <span className="viz-legend__sw" />
            {v.symbol}
          </li>
          <li className="stk-key--bench">
            <span className="viz-legend__sw" />
            S&amp;P 500, rescaled to start at the same price
          </li>
        </ul>
      )}
      <PriceChart v={v} range={range} bench={bench && hasBench} />

      {!!v.returns?.length && (
        <div className="stk-returns" role="list" aria-label="Returns">
          {v.returns.map((r) => (
            <div key={r.label} className="stk-ret" role="listitem">
              <span className="stk-ret__k">{r.label}</span>
              <span className={cx("stk-ret__v num", tone(r.pct))}>{signed(r.pct)}</span>
              {r.bench !== undefined && <span className="stk-ret__b num">S&amp;P {signed(r.bench)}</span>}
            </div>
          ))}
        </div>
      )}

      {v.stats.length > 0 && (
        <Section title="Key stats">
          <dl className="stk-stats">
            {v.stats.map((s) => (
              <div key={s.label} className="stk-stat">
                <dt>{s.label}</dt>
                <dd className={cx("num", s.tone && `is-${s.tone}`)}>{s.value}</dd>
                {s.detail && <dd className="stk-stat__d">{s.detail}</dd>}
              </div>
            ))}
          </dl>
        </Section>
      )}

      {v.financials && v.financials.years.length > 0 && (
        <Section title="Financials" aside={v.financials.note ? <span className="stk-sec__aside">{v.financials.note}</span> : undefined}>
          <FinancialBars v={v} />
        </Section>
      )}

      {v.valuation && (
        <Section title="Valuation">
          <ValuationTable v={v} />
          {v.impliedGrowth && (
            <p className="stk-implied">
              The price implies about <strong className="num">{v.impliedGrowth.pct.toFixed(1)}%</strong> free-cash-flow growth a year for 10 years.
              <span className="stk-note"> {v.impliedGrowth.note}</span>
            </p>
          )}
        </Section>
      )}

      {(v.bull.length > 0 || v.bear.length > 0) && (
        <div className="stk-sec stk-case">
          <section className="stk-case__col" aria-label="Bull case">
            <h4 className="stk-sec__title">
              <span className="stk-mark is-up" aria-hidden>
                ▲
              </span>
              Bull case
            </h4>
            {v.bull.length ? (
              <ul>
                {v.bull.map((b, i) => (
                  <li key={i}>{b}</li>
                ))}
              </ul>
            ) : (
              <p className="quiet">Nothing stands out by the rules.</p>
            )}
          </section>
          <section className="stk-case__col" aria-label="Bear case">
            <h4 className="stk-sec__title">
              <span className="stk-mark is-down" aria-hidden>
                ▼
              </span>
              Bear case
            </h4>
            {v.bear.length ? (
              <ul>
                {v.bear.map((b, i) => (
                  <li key={i}>{b}</li>
                ))}
              </ul>
            ) : (
              <p className="quiet">Nothing stands out by the rules.</p>
            )}
          </section>
        </div>
      )}

      {(!!v.headlines?.length || v.earnings || !!v.filings?.length) && (
        <Section title="News and events">
          {v.earnings && (
            <p className="stk-event">
              <span className="stk-event__k">Next earnings</span>
              <span className="num">{new Date(v.earnings.date).toLocaleDateString(undefined, { weekday: "short", month: "short", day: "numeric", year: "numeric" })}</span>
              {v.earnings.estimate && <span className="quiet"> (estimated)</span>}
            </p>
          )}
          {!!v.headlines?.length && (
            <ul className="stk-news">
              {v.headlines.map((h, i) => (
                <li key={i}>
                  <Ext href={h.url} className="stk-news__link">
                    {h.title}
                  </Ext>
                  <span className="stk-news__src">{[h.outlet, h.time ? ago(h.time) : undefined].filter(Boolean).join(" · ")}</span>
                </li>
              ))}
            </ul>
          )}
          {!!v.filings?.length && (
            <p className="stk-filings">
              <span className="stk-event__k">SEC filings</span>
              {v.filings.map((f, i) => (
                <span key={i}>
                  <Ext href={f.url}>
                    {f.form} {new Date(`${f.date}T12:00:00`).toLocaleDateString(undefined, { month: "short", day: "numeric" })}
                  </Ext>
                  {f.what ? <span className="quiet"> {f.what}</span> : null}
                  {i < v.filings!.length - 1 ? <span className="quiet"> · </span> : null}
                </span>
              ))}
            </p>
          )}
        </Section>
      )}

      <p className="viz__caption stk-caption">
        {v.missing?.length ? <span className="stk-missing">Not available this time: {v.missing.join(", ")}. </span> : null}
        {v.caption}
      </p>
    </figure>
  );
}

// ───────────── compare ─────────────

type CmpKey = "1M" | "6M" | "YTD" | "1Y" | "5Y";
const CMP: CmpKey[] = ["1M", "6M", "YTD", "1Y", "5Y"];

function cmpSlice(v: StocksVisual, key: CmpKey) {
  const s = v.series.find((x) => x.range === (key === "5Y" ? "5Y" : "1Y"));
  if (!s || s.t.length < 2) return undefined;
  let t = times(s);
  let i0 = 0;
  if (key !== "1Y" && key !== "5Y") {
    const now = new Date(v.asOf);
    const cut = key === "YTD" ? new Date(now.getFullYear(), 0, 1) : new Date(now.getFullYear(), now.getMonth() - (key === "1M" ? 1 : 6), now.getDate());
    i0 = Math.max(0, t.findIndex((x) => x >= cut.getTime() / 1000) - 1);
  }
  t = t.slice(i0);
  const norm = (l: (number | null)[]) => {
    const part = l.slice(i0);
    const base = part.find((x) => x !== null);
    return part.map((x) => (x === null || !base ? null : (x / base - 1) * 100));
  };
  return { t, lines: s.lines.map(norm), b: s.b ? norm(s.b) : undefined };
}

function CompareChart({ v, range, bench }: { v: StocksVisual; range: CmpKey; bench: boolean }) {
  const [ref, width] = useWidth<HTMLDivElement>(560);
  const [active, setActive] = useState<number | null>(null);
  const d = useMemo(() => cmpSlice(v, range), [v, range]);
  if (!d) return <div className="stk-chart stk-chart--empty" ref={ref}>No prices for this range.</div>;
  const narrow = width < 480;
  const H = narrow ? 180 : 230;
  const n = d.t.length;
  const showB = bench && !!d.b;
  const vals = [...d.lines.flat(), ...(showB ? d.b! : [])].filter((x): x is number => x !== null);
  const { y0, y1, ticks } = ticksFor(Math.min(0, ...vals), Math.max(0, ...vals), narrow ? 3 : 4);
  const tl = ticks.map((t) => signed(t, 0));
  // Room on the right for the end labels (the symbols), so identity never rests on colour alone.
  const endW = Math.max(...v.items.map((i) => i.symbol.length)) * 7 + 12;
  const padL = Math.max(...tl.map((t) => t.length)) * 6.4 + 8;
  const padR = endW;
  const padT = 8;
  const padB = 22;
  const pw = Math.max(40, width - padL - padR);
  const ph = H - padT - padB;
  const x = (i: number) => padL + (pw * i) / (n - 1);
  const y = (val: number) => padT + ph - ((val - y0) / (y1 - y0)) * ph;
  const pathOf = (l: (number | null)[]) => {
    let s = "";
    let pen = false;
    l.forEach((val, i) => {
      if (val === null) {
        pen = false;
        return;
      }
      s += `${pen ? "L" : "M"}${x(i).toFixed(1)},${y(val).toFixed(1)}`;
      pen = true;
    });
    return s;
  };
  // End labels, nudged apart so they don't overlap.
  const ends = d.lines
    .map((l, k) => ({ k, val: [...l].reverse().find((x) => x !== null) ?? 0 }))
    .map((e) => ({ ...e, y: y(e.val) }))
    .sort((a, b) => a.y - b.y);
  for (let i = 1; i < ends.length; i++) if (ends[i]!.y - ends[i - 1]!.y < 13) ends[i]!.y = ends[i - 1]!.y + 13;
  const labels = xLabels(d.t, range === "5Y" ? "5Y" : range === "1M" ? "1M" : "1Y", Math.max(2, Math.floor(pw / 90)));
  const onKey = (e: KeyboardEvent) => {
    if (e.key === "ArrowRight" || e.key === "ArrowLeft") {
      e.preventDefault();
      setActive((a) => Math.max(0, Math.min(n - 1, (a ?? (e.key === "ArrowRight" ? -1 : n)) + (e.key === "ArrowRight" ? 1 : -1))));
    } else if (e.key === "Escape") setActive(null);
  };
  const a = active;
  const rows =
    a == null
      ? []
      : [
          ...v.items.map((it, k) => ({ key: it.symbol, k, val: d.lines[k]![a] })),
          ...(showB ? [{ key: v.benchmark ?? "S&P 500", k: -1, val: d.b![a] }] : []),
        ].sort((p, q) => (q.val ?? -1e9) - (p.val ?? -1e9));

  return (
    <div className="stk-chart" ref={ref}>
      <svg
        width={width}
        height={H}
        role="img"
        tabIndex={0}
        aria-label={`Performance over ${range}: ${v.items.map((it, k) => `${it.symbol} ${signed(d.lines[k]!.filter((x) => x !== null).at(-1) ?? 0)}`).join(", ")}. Arrow keys read values.`}
        className="stk-chart__svg"
        onKeyDown={onKey}
        onBlur={() => setActive(null)}
        onMouseMove={(e) => {
          const r = e.currentTarget.getBoundingClientRect();
          const i = Math.round(((e.clientX - r.left - padL) / pw) * (n - 1));
          setActive(i >= 0 && i < n ? i : null);
        }}
        onMouseLeave={() => setActive(null)}
      >
        {ticks.map((t, i) => (
          <g key={i}>
            <line x1={padL} x2={padL + pw} y1={y(t)} y2={y(t)} className={cx("viz-grid", t === 0 && "is-zero")} />
            <text x={padL - 6} y={y(t)} dy="0.32em" textAnchor="end" className="viz-axis">
              {tl[i]}
            </text>
          </g>
        ))}
        {labels.map((l) => (
          <text key={l.i} x={Math.min(Math.max(x(l.i), padL + 14), padL + pw - 14)} y={H - 5} textAnchor="middle" className="viz-axis">
            {l.label}
          </text>
        ))}
        {showB && <path d={pathOf(d.b!)} className="stk-bench" />}
        {d.lines.map((l, k) => (
          <path key={k} d={pathOf(l)} className={cx("stk-cline", `stk-c${k}`)} />
        ))}
        {ends.map((e) => (
          <text key={e.k} x={padL + pw + 6} y={e.y} dy="0.32em" className={cx("stk-endlabel", `stk-c${e.k}`)}>
            {v.items[e.k]!.symbol}
          </text>
        ))}
        {a != null && (
          <g>
            <line x1={x(a)} x2={x(a)} y1={padT} y2={padT + ph} className="viz-guide" />
            {d.lines.map((l, k) => (l[a] === null ? null : <circle key={k} cx={x(a)} cy={y(l[a]!)} r={3.5} className={cx("stk-cdot", `stk-c${k}`)} />))}
          </g>
        )}
      </svg>
      {a != null && (
        <div className="viz-tip-box stk-tip" style={{ left: Math.min(Math.max(x(a), 90), width - 90) }} role="status">
          <div className="viz-tip-box__label">{fmtWhen(d.t[a]!, false)}</div>
          {rows.map((r) => (
            <div key={r.key} className={cx("viz-tip-box__row", r.k >= 0 ? `stk-c${r.k}` : "stk-key--bench")}>
              <span className="viz-legend__sw" />
              <span className="dim">{r.key}</span>
              <strong className={cx("num", tone(r.val ?? undefined))}>{r.val === null || r.val === undefined ? "—" : signed(r.val)}</strong>
            </div>
          ))}
        </div>
      )}
      <table className="sr-only">
        <caption>Change since the start of {range}, percent</caption>
        <thead>
          <tr>
            <th>Date</th>
            {v.items.map((it) => (
              <th key={it.symbol}>{it.symbol}</th>
            ))}
          </tr>
        </thead>
        <tbody>
          {d.t.map((t, i) =>
            i % Math.max(1, Math.floor(n / 30)) === 0 || i === n - 1 ? (
              <tr key={i}>
                <th>{fmtWhen(t, false)}</th>
                {d.lines.map((l, k) => (
                  <td key={k}>{l[i] === null ? "" : signed(l[i]!)}</td>
                ))}
              </tr>
            ) : null,
          )}
        </tbody>
      </table>
    </div>
  );
}

export function StocksView({ v }: { v: StocksVisual }) {
  const avail = CMP.filter((k) => !!cmpSlice(v, k));
  const [range, setRange] = useState<CmpKey>(avail.includes("1Y") ? "1Y" : (avail[0] ?? "1Y"));
  const [bench, setBench] = useState(false);
  const hasBench = !!v.benchmark && v.series.some((s) => s.b);
  const sections = [...new Set(v.metrics.map((m) => m.section ?? ""))];
  return (
    <figure className="viz viz--stock viz--stocks" aria-label={`Comparing ${v.items.map((i) => i.symbol).join(", ")}`}>
      <header className="stk-items" style={{ gridTemplateColumns: `repeat(${v.items.length}, minmax(0, 1fr))` }}>
        {v.items.map((it, k) => (
          <div key={it.symbol} className="stk-item">
            <span className={cx("stk-item__sym", `stk-c${k}`)}>
              <span className="stk-item__sw" aria-hidden />
              {it.symbol}
            </span>
            <span className="stk-item__name">{it.name}</span>
            <span className="stk-item__px num">{money(it.price, it.currency)}</span>
            {it.changePct !== undefined && <span className={cx("stk-item__ch num", tone(it.changePct))}>{signed(it.changePct, 2)} today</span>}
          </div>
        ))}
      </header>
      <div className="stk-controls">
        <RangeButtons value={range} onChange={setRange as (k: never) => void} keys={avail} label="Chart range" />
        <div className="stk-controls__right">
          {hasBench && (
            <Toggle on={bench} onChange={setBench}>
              vs S&amp;P 500
            </Toggle>
          )}
        </div>
      </div>
      <ul className="viz-legend stk-legend" aria-hidden>
        {v.items.map((it, k) => (
          <li key={it.symbol} className={`stk-c${k}`}>
            <span className="viz-legend__sw" />
            {it.symbol}
          </li>
        ))}
        {bench && hasBench && (
          <li className="stk-key--bench">
            <span className="viz-legend__sw" />
            S&amp;P 500
          </li>
        )}
        <li className="stk-legend__note">change since the start of the range</li>
      </ul>
      <CompareChart v={v} range={range} bench={bench && hasBench} />
      <div className="stk-sec stk-cmp" role="region" aria-label="Side by side" tabIndex={-1}>
        <table>
          <thead>
            <tr>
              <th scope="col">
                <span className="sr-only">Metric</span>
              </th>
              {v.items.map((it, k) => (
                <th key={it.symbol} scope="col" className={cx("num", `stk-c${k}`)}>
                  <span className="stk-item__sw" aria-hidden />
                  <span className="stk-cmp__sym">{it.symbol}</span>
                </th>
              ))}
            </tr>
          </thead>
          {sections.map((sec) => (
            <tbody key={sec}>
              {sec && (
                <tr className="stk-cmp__sec">
                  <th scope="rowgroup" colSpan={v.items.length + 1}>
                    {sec}
                  </th>
                </tr>
              )}
              {v.metrics
                .filter((m) => (m.section ?? "") === sec)
                .map((m) => (
                  <tr key={m.label}>
                    <th scope="row">{m.label}</th>
                    {m.values.map((val, i) => (
                      <td key={i} className={cx("num", m.best === i && "is-best")}>
                        {val ?? <span className="quiet">—</span>}
                        {m.best === i && <span className="sr-only"> (best)</span>}
                      </td>
                    ))}
                  </tr>
                ))}
            </tbody>
          ))}
        </table>
      </div>
      <p className="viz__caption stk-caption">
        {v.missing?.length ? <span className="stk-missing">Not available this time: {v.missing.join("; ")}. </span> : null}
        <span className="stk-bestkey" aria-hidden>
          <span className="stk-bestkey__mark" /> best in its row.{" "}
        </span>
        {v.caption?.replace(/ ?Best value per row marked\./, "")}
      </p>
    </figure>
  );
}
