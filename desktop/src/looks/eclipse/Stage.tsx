/**
 * Eclipse behind the main window: one canvas under every page. The page decides where the disc hangs (Home's round
 * button, today in the Calendar, a row in Activity...), the voice decides how it looks, and a change of page is a
 * flight. While Argus is in use it draws every frame the screen can show; 60 a second on battery or when nobody has
 * touched it for a while, 30 behind other windows, none when hidden, minimised or under the Browser page. A PC that
 * can't keep up gets a coarser drawing, step by step, and at the end (or with no graphics card at all) the plain disc
 * and glow of `.ecl-flat`.
 */
import { useEffect, useRef, useState } from "react";
import { cx } from "@/components/ui";
import { native } from "@/lib/native";
import { levels, useJarvis } from "@/lib/store";
import { orbPalette, useOrbColor } from "@/orb/palettes";
import type { ViewId } from "@/dashboard/Dashboard";
import type { Bead, EclipseScene, Pose } from "./scene";
import { Beat, beadAt, blend, clamp, fly, limbX, Pace, placeOf, poseFor, QUALITY_STEPS, smooth, stateWeights, VoiceTrail, type Place, type Spot } from "./motion";

/** Seconds: from page to page, and the way in when the scene has loaded. */
const FLIGHT = 1.7, ARRIVE = 3.2;
const PLACES: Place[] = ["home", "chat", "calendar", "activity", "aside", "strip"];
/** After falling back to the simple version because the PC was busy, look again this much later, then twice as long each time. */
const AGAIN = 10 * 60_000, AT_MOST = 3 * 3_600_000;
/** This long without a mouse, a key or a voice, 60 frames a second will do. */
const AWAY = 3 * 60_000;
const LIVELY = new Set(["listening", "transcribing", "speaking"]);
/** The browser preview can ask for the simple version, or for one step of quality (screenshots). */
const preview = new URLSearchParams(location.search);

export default function Stage({ view, themed }: { view: ViewId; themed: boolean }) {
  const conn = useJarvis((s) => s.conn);
  const voice = useJarvis((s) => s.voiceState);
  const ptt = useJarvis((s) => s.pttDown);
  const alwaysOn = useJarvis((s) => s.alwaysOn);
  const warm = useJarvis((s) => s.confirms.length > 0);
  const accent = orbPalette(useOrbColor()).accent;
  const state = conn !== "connected" ? "disconnected" : ptt && voice === "idle" ? "listening" : voice;
  const [flat, setFlat] = useState(preview.get("ecl") === "flat");
  const [attempt, setAttempt] = useState(0);
  const host = useRef<HTMLDivElement>(null);
  const kick = useRef(() => {});
  const again = useRef(0), wait = useRef(AGAIN);
  useEffect(() => () => clearTimeout(again.current), []);
  const inputs = useRef({ view, state, alwaysOn, warm, accent, themed });
  inputs.current = { view, state, alwaysOn, warm, accent, themed };

  useEffect(() => kick.current(), [view, state, alwaysOn, warm, accent, themed]);

  // The voice's level comes from the desktop app only while someone asks for it.
  const hearing = LIVELY.has(state) || view === "home" || alwaysOn;
  useEffect(() => {
    const sync = () => void native.setLevelStream(hearing && !document.hidden);
    sync();
    document.addEventListener("visibilitychange", sync);
    return () => {
      document.removeEventListener("visibilitychange", sync);
      void native.setLevelStream(false);
    };
  }, [hearing, view]);

  useEffect(() => {
    const root = host.current!;
    let gone = false, scene: EclipseScene | null = null, canvas: HTMLCanvasElement | null = null;

    const motion = matchMedia("(prefers-reduced-motion: reduce)");
    const trail = new VoiceTrail();
    const pace = new Pace(Number(preview.get("eclq")) || 0);
    const beat = new Beat();
    let touched = performance.now(), battery = false, soon = false, ratio = devicePixelRatio;
    let W = root.clientWidth, H = root.clientHeight;
    let clock = 0, last = performance.now(), asked = 0, raf = 0, timer = 0, running = false;
    let x = 0, y = 0, tx = 0, ty = 0, level = 0, power = 0.3, glow = 0, show = 0, settled = true;
    const w = stateWeights(inputs.current.state, false);
    const light: [number, number, number] = [...inputs.current.accent];
    let theme = Number(inputs.current.themed);
    let place = (root.dataset.place = placeOf(inputs.current.view, W)) as Place;
    let pose: Pose | null = null, from: Pose | null = null, progress = 1;
    let rows: HTMLElement[] = [], rowsAt = -1e9, hot: Element | null = null, shown = 0;
    const lift = new WeakMap<Element, number>(), limbs = new WeakMap<Element, number>();
    let vars = "";

    // The same anchors are queried on every frame. Keep the live element
    // until React replaces it, but always read its actual animated bounds.
    let anchor: Element | null = null;
    const bounds = (selector: string) => {
      if (!anchor?.isConnected || !anchor.matches(selector)) anchor = document.querySelector(selector);
      return anchor?.getBoundingClientRect();
    };
    const measure = (): Spot => {
      const spot: Spot = {};
      if (place === "home") {
        const b = bounds(".home__core");
        if (b?.width) spot.core = { x: b.left + b.width / 2, y: b.top + b.height / 2, size: b.width };
      } else if (place === "chat") {
        spot.threadRight = bounds(".chat .thread")?.right;
      } else if (place === "strip" && (inputs.current.view === "settings" || inputs.current.view === "guide")) {
        spot.stripX = W * 0.79;
      } else if (place === "calendar") {
        const head = document.querySelector(".cw-head, .cw-month-head")?.getBoundingClientRect();
        const day = document.querySelector(".cw-head .cw-today")?.getBoundingClientRect();
        if (head) spot.today = { x: day ? day.left + day.width / 2 : head.left + head.width / 2, top: head.top };
      }
      const next = `${Math.round(spot.threadRight ?? 0)}|${Math.round(spot.today?.top ?? 0)}`;
      if (next !== vars) {
        vars = next;
        if (spot.threadRight) root.style.setProperty("--ecl-thread", `${Math.round(spot.threadRight)}px`);
        if (spot.today) root.style.setProperty("--ecl-days", `${Math.round(spot.today.top)}px`);
      }
      return spot;
    };

    /** One bead on the disc's edge beside each row of the history, with the line that joins them (activity's CSS). */
    const beads = (p: Pose, now: number, dt: number): Bead[] => {
      if (place !== "activity" || shown < 0.02) return [];
      const pane = document.querySelector<HTMLElement>(".activity__pane:not([hidden])");
      if (!pane) return [];
      if (now - rowsAt > 250) {
        rowsAt = now;
        rows = [...pane.querySelectorAll<HTMLElement>(".history-row")];
      }
      const box = pane.getBoundingClientRect(), out: Bead[] = [], write: [HTMLElement, number][] = [];
      for (const row of rows) {
        const b = row.getBoundingClientRect();
        if (b.bottom < box.top || !b.height) continue;
        if (b.top > box.bottom || out.length >= 24) break;
        const at = b.top + Math.min(b.height / 2, row.classList.contains("is-priority") ? 34 : 21);
        const limb = Math.round(b.left - limbX(p, at));
        if (limbs.get(row) !== limb) write.push([row, limb]);
        const up = (lift.get(row) ?? 0) + ((hot === row ? 1 : 0) - (lift.get(row) ?? 0)) * (1 - Math.exp(-dt * 12));
        lift.set(row, up);
        const ember = row.matches(".is-warning, .is-error");
        const base = ember ? 0.95 : row.classList.contains("is-priority") ? 0.75 : 0.5;
        const beat = ember && !motion.matches ? 0.12 * Math.sin(clock * 2.1) : 0;
        const inside = clamp((at - box.top + 4) / 18) * clamp((box.bottom - at) / 24);
        const arrive = clamp((shown - 0.1 - out.length * 0.03) / 0.3);
        out.push(beadAt(p, at, (base + beat + 0.4 * up) * inside * arrive, ember));
      }
      for (const [row, limb] of write) {
        limbs.set(row, limb);
        row.style.setProperty("--limb", `${limb}px`);
      }
      return out;
    };

    const hear = (now: number, st: string, attentive: boolean, dt: number) => {
      const own = now - levels.nativeAt < 600, core = now - levels.voiceAt < 600;
      let v = 0;
      if (st === "listening" || st === "transcribing") v = own ? levels.mic : core ? levels.voice : 0;
      else if (st === "speaking") v = own && levels.out > 0 ? levels.out : core ? levels.voice : 0.35 + 0.25 * Math.sin(now / 160);
      else if (attentive) v = own ? levels.mic * 0.35 : 0;
      v = clamp(v);
      level += (v - level) * (1 - Math.exp(-dt * (v > level ? 28 : 7)));
    };

    const tick = (now: number) => {
      raf = 0;
      if (gone) return;
      if (!soon && !beat.due(now, last, asked)) return schedule();
      soon = false;
      if (ratio !== devicePixelRatio) {
        ratio = devicePixelRatio; // moved to a screen with another scale, its own size unchanged
        scene?.resize();
      }
      frame(now);
    };
    const frame = (now: number) => {
      const gap = now - last, dt = Math.min(gap / 1000, 0.1), still = motion.matches;
      last = now;
      if (scene && !still && !preview.has("eclq") && pace.frame(gap, asked)) {
        if (pace.step >= QUALITY_STEPS) {
          again.current = window.setTimeout(() => setFlat(false), wait.current);
          wait.current = Math.min(wait.current * 2, AT_MOST);
          return setFlat(true);
        }
        scene.setQuality(pace.step);
      }
      const { view: v, state: st, alwaysOn: ao, warm: wm } = inputs.current;
      const attentive = ao && st === "idle", ease = (rate: number) => (still ? 1 : 1 - Math.exp(-dt * rate));
      if (!still) clock += dt;

      const to = placeOf(v, W);
      if (to !== place) {
        place = root.dataset.place = to;
        anchor = null;
        rowsAt = -1e9;
        shown = 0;
        if (pose && !still) [from, progress] = [pose, 0];
      }
      const goal = poseFor(place, W, H, measure());
      if (from) {
        progress += dt / FLIGHT;
        pose = fly(from, goal, progress);
        if (progress >= 1) from = null;
      } else {
        const k = ease(11);
        settled = !pose || Math.abs(pose.cx - goal.cx) + Math.abs(pose.cy - goal.cy) + Math.abs(pose.r - goal.r) < 0.4;
        pose = !pose || settled || still ? goal : blend(pose, goal, k);
      }
      shown = still ? 1 : Math.min(1, shown + dt / (from ? FLIGHT : 0.6));

      hear(now, st, attentive, still ? 0 : dt);
      trail.push(level, dt);
      const goalW = stateWeights(st, attentive), kw = ease(5.5);
      for (let i = 0; i < w.length; i++) w[i] = w[i]! + (goalW[i]! - w[i]!) * kw;
      power += ((st === "disconnected" ? 0 : st === "off" ? 0.55 : 1) - power) * ease(2.5);
      if (scene) show = still ? 1 : Math.min(1, show + dt / ARRIVE);
      glow += ((wm ? 1 : 0) - glow) * ease(3.5);
      x += ((still ? 0 : tx) - x) * ease(3.2);
      y += ((still ? 0 : ty) - y) * ease(3.2);
      const give = place === "home" ? 1 : 0.45;

      if (scene) {
        const fade = ease(8);
        const target = Number(inputs.current.themed);
        theme = Math.abs(target - theme) < 0.001 ? target : theme + (target - theme) * fade;
        for (const c of [0, 1, 2] as const) light[c] += (inputs.current.accent[c] - light[c]) * fade;
        scene.draw({ t: clock, drift: clock * 0.42, w, level, voice: trail.at, power, show: smooth(show), warm: glow, theme, accent: light, pose, beads: beads(pose, now, dt), bead: 7.75 - clock * 1.15, x: x * give, y: y * give });
        if (canvas && !canvas.classList.contains("is-up")) canvas.classList.add("is-up");
      } else {
        beads(pose, now, dt); // the lines beside Activity's rows still meet the edge
        const disc = root.querySelector<HTMLElement>(".ecl-flat");
        if (disc) {
          disc.style.transform = `translate(${pose.cx}px, ${pose.cy}px) scale(${pose.r / 100})`;
          disc.style.setProperty("--ecl-level", String(Math.round((0.55 * power + 0.45 * level) * 50) / 50));
        }
      }
      schedule();
    };

    const wanted = () => {
      if (motion.matches) return 400;
      const busy = from || !settled || LIVELY.has(inputs.current.state);
      if (!scene) return busy ? 1000 / 60 : 100;
      if (!document.hasFocus()) return busy ? 1000 / 60 : 1000 / 30;
      return battery || (!busy && performance.now() - touched > AWAY) ? 1000 / 60 : 0; // 0: every frame the screen shows
    };
    const schedule = () => {
      running = !gone && document.visibilityState === "visible" && inputs.current.view !== "browser" && (!!scene || flat);
      if (running) asked = wanted();
      if (!running || raf || timer) return;
      // Timers can be 16 ms late, so the last stretch goes by the screen's own frames.
      const wait = soon ? 0 : asked - (performance.now() - last);
      if (wait > 24) timer = window.setTimeout(() => ((timer = 0), running && !raf && (raf = requestAnimationFrame(tick))), wait - 20);
      else raf = requestAnimationFrame(tick);
    };
    const touch = () => void (touched = performance.now());
    const resume = () => {
      touch();
      soon = true;
      if (timer) {
        clearTimeout(timer);
        timer = 0;
      }
      if (!running) {
        last = performance.now();
        pace.rest();
        if (clock > 3600) clock = 0; // keeps the shaders' numbers small in a window that stays open for days
      }
      schedule();
    };
    kick.current = resume;

    const resized = new ResizeObserver(() => {
      if (!root.clientWidth || (root.clientWidth === W && root.clientHeight === H)) return;
      W = root.clientWidth;
      H = root.clientHeight;
      scene?.resize();
      if (!from) pose = null;
      if (scene && running) {
        if (raf) cancelAnimationFrame(raf);
        raf = 0;
        frame(performance.now()); // before the window paints, so it never shows stretched
      }
    });
    resized.observe(root);
    const move = (e: PointerEvent) => {
      touch();
      if (e.pointerType === "touch") return;
      tx = (2 * e.clientX) / W - 1;
      ty = 1 - (2 * e.clientY) / H;
      hot = place === "activity" ? ((e.target as Element | null)?.closest?.(".history-row") ?? null) : null;
    };
    const leave = () => ((tx = ty = 0), (hot = null));
    window.addEventListener("pointermove", move, { passive: true });
    document.addEventListener("pointerleave", leave);
    document.addEventListener("visibilitychange", resume);
    window.addEventListener("focus", resume);
    window.addEventListener("blur", resume);
    window.addEventListener("keydown", touch, { passive: true });
    motion.addEventListener("change", resume);

    type Battery = EventTarget & { charging: boolean };
    let supply: Battery | null = null;
    const charge = () => void (battery = !!supply && !supply.charging);
    void (navigator as { getBattery?: () => Promise<Battery> }).getBattery?.().then((b) => {
      if (gone) return;
      supply = b;
      charge();
      b.addEventListener("chargingchange", charge);
    }, () => {});

    let retry = 0;
    const lost = () => {
      if (gone) return;
      scene = null;
      canvas?.classList.remove("is-up");
      // The graphics driver restarted: try once more, then settle for the simple version.
      if (attempt >= 1) setFlat(true);
      else retry = window.setTimeout(() => setAttempt((n) => n + 1), 1500);
    };
    if (!flat) {
      canvas = document.createElement("canvas");
      canvas.setAttribute("aria-hidden", "true");
      root.prepend(canvas);
      const mine = canvas;
      void import("./scene")
        .then(async ({ createScene }) => {
          if (gone) return;
          const made = createScene(mine);
          if (!made) return setFlat(true);
          mine.addEventListener("webglcontextlost", lost);
          made.setQuality(pace.step);
          await made.ready();
          if (gone) return made.dispose();
          made.resize(); // the window may have changed while it loaded
          scene = made;
          if (import.meta.env.DEV) Object.assign(window, { eclipse: made }); // dev/eclipse-shots.mjs
          last = performance.now();
          resume();
        })
        .catch((e) => {
          console.warn("eclipse:", e);
          if (!gone) setFlat(true);
        });
    }
    resume();

    return () => {
      gone = true;
      if (raf) cancelAnimationFrame(raf);
      if (timer) clearTimeout(timer);
      clearTimeout(retry);
      resized.disconnect();
      window.removeEventListener("pointermove", move);
      document.removeEventListener("pointerleave", leave);
      document.removeEventListener("visibilitychange", resume);
      window.removeEventListener("focus", resume);
      window.removeEventListener("blur", resume);
      window.removeEventListener("keydown", touch);
      supply?.removeEventListener("chargingchange", charge);
      motion.removeEventListener("change", resume);
      canvas?.removeEventListener("webglcontextlost", lost);
      scene?.dispose();
      canvas?.remove();
    };
  }, [flat, attempt]);

  return (
    <div className={cx("ecl", flat && "is-flat")} ref={host} aria-hidden="true">
      {flat && <div className={cx("ecl-flat", warm && "is-warm")} />}
      {PLACES.map((p) => (
        <div key={p} className={`ecl-shade ecl-shade--${p}`} />
      ))}
    </div>
  );
}
