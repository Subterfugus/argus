/**
 * Leaflet map for MapVisual. Loaded lazily (React.lazy in Visuals.tsx) so Leaflet and its CSS are only
 * fetched when a map is actually on screen. Dark-treated OSM basemap, ice-blue pins and route.
 */
import { useEffect, useMemo, useRef, useState } from "react";
import L from "leaflet";
import "leaflet/dist/leaflet.css";
import type { MapMarker, MapVisual } from "@jarvis/protocol";
import { Bike, Car, ExternalLink, Footprints, ListOrdered } from "lucide-react";
import { cx } from "../ui";
import { openExternal } from "./util";

/**
 * Basemap: OpenStreetMap's standard raster tiles, darkened in CSS (.viz-map .leaflet-tile-pane) to match
 * the UI. (CARTO's dark_all tiles were the first choice, but they now answer keyless requests with an
 * "API KEY REQUIRED" watermark.) OSM tile policy: low volume, visible attribution, no bulk prefetching —
 * one small map per reply fits that. Keep the host in sync with the CSP img-src in tauri.conf.json.
 */
const TILE_URL = "https://tile.openstreetmap.org/{z}/{x}/{y}.png";
const ATTRIBUTION = '© <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> contributors';

const r5 = (n: number) => Math.round(n * 1e5) / 1e5;
const valid = (m: { lat: number; lon: number }) => Number.isFinite(m.lat) && Number.isFinite(m.lon) && Math.abs(m.lat) <= 90 && Math.abs(m.lon) <= 180;

export function fmtDistance(m: number): string {
  // The core already formats in the user's units for the model; the map shows metric + miles compactly.
  return m < 1000 ? `${Math.round(m / 10) * 10} m` : `${(m / 1000).toFixed(m < 10_000 ? 1 : 0)} km`;
}
export function fmtDuration(s: number): string {
  const min = Math.max(1, Math.round(s / 60));
  if (min < 60) return `${min} min`;
  const h = Math.floor(min / 60);
  return min % 60 ? `${h} h ${min % 60} min` : `${h} h`;
}

function mapsUrl(v: MapVisual, selected: MapMarker | undefined): string | null {
  const ms = (v.markers ?? []).filter(valid);
  if (v.route && ms.length >= 2) {
    const o = ms.find((m) => m.role === "origin") ?? ms[0]!;
    const d = ms.find((m) => m.role === "destination") ?? ms[ms.length - 1]!;
    const mode = v.route.mode === "cycling" ? "bicycling" : v.route.mode ?? "driving";
    return `https://www.google.com/maps/dir/?api=1&origin=${r5(o.lat)},${r5(o.lon)}&destination=${r5(d.lat)},${r5(d.lon)}&travelmode=${mode}`;
  }
  const m = selected ?? ms.find((x) => x.role !== "you") ?? ms[0] ?? (v.center ? { lat: v.center.lat, lon: v.center.lon } : null);
  if (!m) return null;
  return `https://www.google.com/maps/search/?api=1&query=${r5(m.lat)},${r5(m.lon)}`;
}

function pinIcon(m: MapMarker, n: number | null): L.DivIcon {
  const role = m.role ?? "place";
  const html = role === "you" ? '<span class="viz-pin__pulse"></span>' : n != null ? `<span>${n}</span>` : "";
  return L.divIcon({ className: `viz-pin viz-pin--${role}`, html, iconSize: [24, 24], iconAnchor: [12, 12], popupAnchor: [0, -12] });
}

const esc = (s: string) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

export default function MapView({ v }: { v: MapVisual }) {
  const host = useRef<HTMLDivElement>(null);
  const mapRef = useRef<L.Map | null>(null);
  const markerRefs = useRef<L.Marker[]>([]);
  const markers = useMemo(() => (v.markers ?? []).filter(valid), [v.markers]);
  // Numbered pins for multi-place results (the list below uses the same numbers).
  const numbered = markers.filter((m) => m.role !== "you" && m.role !== "origin" && m.role !== "destination").length > 1;
  const [selected, setSelected] = useState<number | null>(null);
  const [showSteps, setShowSteps] = useState(false);

  useEffect(() => {
    if (!host.current) return;
    const map = L.map(host.current, {
      zoomControl: true,
      attributionControl: true,
      scrollWheelZoom: false, // never hijack the chat's scrolling; Ctrl+wheel or the buttons zoom
      keyboard: true,
      worldCopyJump: true,
    });
    map.attributionControl.setPrefix(false);
    mapRef.current = map;
    L.tileLayer(TILE_URL, { attribution: ATTRIBUTION, maxZoom: 19, crossOrigin: false }).addTo(map);

    const bounds = L.latLngBounds([]);
    if (v.route?.points?.length) {
      const pts = v.route.points.filter(([a, b]) => Number.isFinite(a) && Number.isFinite(b)) as L.LatLngTuple[];
      const route = getComputedStyle(document.documentElement).getPropertyValue("--accent").trim() || "#8fd3ff";
      L.polyline(pts, { color: route, weight: 9, opacity: 0.16, lineCap: "round", lineJoin: "round", interactive: false }).addTo(map);
      L.polyline(pts, { color: route, weight: 3.5, opacity: 0.95, lineCap: "round", lineJoin: "round", interactive: false }).addTo(map);
      pts.forEach((p) => bounds.extend(p));
    }
    let k = 0;
    markerRefs.current = markers.map((m) => {
      const num = numbered && m.role !== "you" ? ++k : null;
      const mk = L.marker([m.lat, m.lon], { icon: pinIcon(m, num), title: m.label ?? "", alt: m.label ?? "Pin", riseOnHover: true, keyboard: true });
      if (m.label || m.detail) {
        mk.bindPopup(`<strong>${esc(m.label ?? "")}</strong>${m.detail ? `<br><span>${esc(m.detail)}</span>` : ""}`, { closeButton: false, className: "viz-popup", autoPanPadding: [16, 16] });
      }
      if (m.label) mk.bindTooltip(esc(m.label), { direction: "top", offset: [0, -12], className: "viz-tip" });
      mk.addTo(map);
      bounds.extend([m.lat, m.lon]);
      return mk;
    });

    const fit = v.fit ?? (markers.length > 1 || !!v.route);
    if (fit && bounds.isValid()) {
      map.fitBounds(bounds, { padding: [28, 28], maxZoom: 16 });
    } else if (v.center && valid(v.center)) {
      map.setView([v.center.lat, v.center.lon], v.zoom ?? 14);
    } else if (markers[0]) {
      map.setView([markers[0].lat, markers[0].lon], v.zoom ?? 15);
    } else {
      map.setView([20, 0], 2);
    }
    // Ctrl/Cmd + wheel zooms (plain wheel keeps scrolling the chat).
    const el = host.current;
    const onWheel = (e: WheelEvent) => {
      if (!e.ctrlKey && !e.metaKey) return;
      e.preventDefault();
      map.setZoom(map.getZoom() + (e.deltaY < 0 ? 1 : -1));
    };
    el.addEventListener("wheel", onWheel, { passive: false });
    // A link inside the map (the attribution) opens in the user's browser, never in this window.
    const onLink = (e: MouseEvent) => {
      const a = (e.target as Element | null)?.closest?.("a[href]") as HTMLAnchorElement | null;
      if (!a || !/^https?:/i.test(a.href)) return;
      e.preventDefault();
      openExternal(a.href);
    };
    el.addEventListener("click", onLink);
    // The container may be laid out after mount (overlay resize, lazy chunk): re-measure.
    const ro = new ResizeObserver(() => map.invalidateSize({ pan: false }));
    ro.observe(el);
    return () => {
      ro.disconnect();
      el.removeEventListener("wheel", onWheel);
      el.removeEventListener("click", onLink);
      map.remove();
      mapRef.current = null;
    };
  }, [v, markers, numbered]);

  const focusMarker = (i: number) => {
    setSelected(i);
    const map = mapRef.current;
    const m = markers[i];
    if (!map || !m) return;
    map.flyTo([m.lat, m.lon], Math.max(map.getZoom(), 16), { duration: 0.5 });
    markerRefs.current[i]?.openPopup();
  };

  const listed = markers.map((m, i) => ({ m, i })).filter(({ m }) => m.role !== "you" && !v.route);
  const url = mapsUrl(v, selected != null ? markers[selected] : undefined);
  const ModeIcon = v.route?.mode === "walking" ? Footprints : v.route?.mode === "cycling" ? Bike : Car;
  let n = 0;

  return (
    <>
      <div
        ref={host}
        className="viz-map__canvas"
        role="region"
        aria-label={`Map${v.title ? `: ${v.title}` : ""}. Use arrow keys to pan and plus or minus to zoom.`}
      />
      {v.route && (
        <div className="viz-route">
          <ModeIcon size={15} strokeWidth={1.8} className="viz-route__icon" aria-hidden />
          <span className="viz-route__stat num">
            {v.route.durationS != null && <strong>{fmtDuration(v.route.durationS)}</strong>}
            {v.route.distanceM != null && <span className="dim"> · {fmtDistance(v.route.distanceM)}</span>}
          </span>
          {!!v.route.steps?.length && (
            <button className="viz-btn" aria-expanded={showSteps} onClick={() => setShowSteps((s) => !s)}>
              <ListOrdered size={13} strokeWidth={1.8} aria-hidden />
              {showSteps ? "Hide steps" : `${v.route.steps.length} steps`}
            </button>
          )}
          {url && <OpenInMaps url={url} />}
        </div>
      )}
      {v.route && showSteps && (
        <ol className="viz-route__steps selectable">
          {v.route.steps!.map((s, i) => (
            <li key={i}>{s}</li>
          ))}
        </ol>
      )}
      {!v.route && listed.length > 1 && (
        <ol className="viz-places">
          {listed.slice(0, 10).map(({ m, i }) => (
            <li key={i}>
              <button className={cx("viz-place", selected === i && "is-selected")} onClick={() => focusMarker(i)}>
                <span className="viz-place__n num" aria-hidden>
                  {++n}
                </span>
                <span className="viz-place__text">
                  <span className="viz-place__label">{m.label ?? "Pin"}</span>
                  {m.detail && <span className="viz-place__detail">{m.detail}</span>}
                </span>
              </button>
            </li>
          ))}
        </ol>
      )}
      {!v.route && url && (
        <div className="viz-foot">
          {listed.length === 1 && listed[0]?.m.detail && <span className="viz-foot__note dim selectable">{listed[0].m.detail}</span>}
          <OpenInMaps url={url} label={selected != null && listed.length > 1 ? `Open ${markers[selected]?.label ?? "pin"} in Google Maps` : undefined} />
        </div>
      )}
    </>
  );
}

function OpenInMaps({ url, label = "Open in Google Maps" }: { url: string; label?: string }) {
  return (
    <a
      className="viz-btn viz-btn--link"
      href={url}
      onClick={(e) => {
        e.preventDefault();
        openExternal(url);
      }}
    >
      <ExternalLink size={13} strokeWidth={1.8} aria-hidden />
      <span>{label}</span>
    </a>
  );
}
