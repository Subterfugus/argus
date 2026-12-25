import { useEffect, useRef } from "react";
import type { VoiceState } from "@jarvis/protocol";
import { levels, useJarvis } from "@/lib/store";
import { FRAG, VERT } from "./shader";
import { bindCurrent, CURRENT_FRAG, CURRENT_VERT, drawCurrent2d } from "./current";
import { cx } from "@/components/ui";
import type { OrbColor } from "@jarvis/protocol";
import { orbPalette, useOrbColor } from "./palettes";

/**
 * The orb. Home draws streams of particles, smaller controls use the original shader.
 *  idle        dim, slow breath
 *  listening   brightens, edge ripples with mic level
 *  thinking    slow internal swirl
 *  speaking    pulses with output level
 * The animation loop only runs while the canvas is on screen and the document is visible.
 */

interface Params {
  energy: number;
  swirl: number;
  ripple: number;
  dim: number;
  speed: number;
}

const STATE_PARAMS: Record<VoiceState | "disconnected", Params> = {
  off: { energy: 0.22, swirl: 0.1, ripple: 0.05, dim: 0.85, speed: 0.35 },
  idle: { energy: 0.4, swirl: 0.18, ripple: 0.12, dim: 0, speed: 0.5 },
  listening: { energy: 0.92, swirl: 0.22, ripple: 1, dim: 0, speed: 1.15 },
  transcribing: { energy: 0.74, swirl: 0.6, ripple: 0.3, dim: 0, speed: 1.0 },
  thinking: { energy: 0.62, swirl: 1, ripple: 0.08, dim: 0, speed: 0.95 },
  speaking: { energy: 0.88, swirl: 0.3, ripple: 0.5, dim: 0, speed: 1.0 },
  disconnected: { energy: 0.2, swirl: 0.08, ripple: 0, dim: 1, speed: 0.25 },
};
/** Idle in always-on listening: a little more awake than idle, slower, and its edge stirs faintly with the room. */
const ALWAYS_IDLE: Params = { energy: 0.52, swirl: 0.14, ripple: 0.28, dim: 0, speed: 0.4 };

export interface OrbProps {
  /** Canvas size before scaling to fit the available space on Home. */
  size: number;
  current?: boolean;
  /** Override the live voice state (previews, onboarding). */
  state?: VoiceState | "disconnected";
  /** Warm tint (awaiting confirmation). */
  warm?: boolean;
  /** Colour scheme; defaults to the one chosen in Settings → Appearance. */
  color?: OrbColor;
  /** Use mic level regardless of state (mic test). */
  micDriven?: boolean;
  /** Pause rendering (e.g. hidden overlay). */
  paused?: boolean;
  /** Always-on listening (1.14): a calmer, attentive idle that answers the room's sound a little. */
  alwaysOn?: boolean;
  className?: string;
  label?: string;
}

export function Orb({ size, current = false, state, warm = false, color, micDriven = false, paused = false, alwaysOn = false, className, label }: OrbProps) {
  const hostRef = useRef<HTMLDivElement>(null);
  const live = useJarvis((s) => s.voiceState);
  const conn = useJarvis((s) => s.conn);
  const effective: VoiceState | "disconnected" = state ?? (conn === "connected" ? live : "disconnected");

  // Mutable inputs read by the render loop without re-creating it.
  const chosen = useOrbColor();
  const palette = orbPalette(color ?? chosen);
  const inputs = useRef({ state: effective, warm, micDriven, paused, palette, alwaysOn });
  inputs.current = { state: effective, warm, micDriven, paused, palette, alwaysOn };

  useEffect(() => {
    const host = hostRef.current;
    if (!host) return;
    // A fresh canvas per mount: a canvas whose GL context was lost can never be reused.
    // Supersample the fine dots even on a 1x display. Resizing Home only scales the canvas.
    const dpr = current ? 1.5 : Math.min(window.devicePixelRatio || 1, 2);
    let canvas = makeCanvas(size, dpr);
    host.appendChild(canvas);
    const fallback = () => {
      canvas.remove();
      canvas = makeCanvas(size, dpr);
      host.appendChild(canvas);
      return create2d(canvas, current);
    };
    let r = createGl(canvas, current) ?? fallback();
    const lost = () => {
      r.dispose();
      r = fallback();
      resume();
    };
    canvas.addEventListener("webglcontextlost", lost, { once: true });

    const motion = matchMedia("(prefers-reduced-motion: reduce)");
    let x = 0, y = 0, targetX = 0, targetY = 0;
    const move = (e: PointerEvent) => {
      if (e.pointerType === "touch") return;
      targetX = (2 * e.clientX) / window.innerWidth - 1;
      targetY = 1 - (2 * e.clientY) / window.innerHeight;
    };
    const leave = () => { targetX = targetY = 0; };
    if (current) {
      window.addEventListener("pointermove", move);
      document.addEventListener("pointerleave", leave);
    }
    const cur: Params & { level: number; warm: number; accent: number[]; deep: number[] } = {
      ...STATE_PARAMS.idle,
      level: 0,
      warm: 0,
      accent: [...inputs.current.palette.accent],
      deep: [...inputs.current.palette.deep],
    };
    let time = current ? 0 : Math.random() * 100;
    let last = performance.now();
    let raf = 0;
    let timer: ReturnType<typeof setTimeout> | 0 = 0;
    let lastDraw = 0;
    let onScreen = true;
    let running = false;

    const frame = (now: number) => {
      raf = 0;
      lastDraw = now;
      const dt = Math.min((now - last) / 1000, 0.1);
      last = now;
      const { state: st, warm: w, micDriven: md, alwaysOn: ao } = inputs.current;
      const attentive = ao && st === "idle";
      const target = attentive ? ALWAYS_IDLE : STATE_PARAMS[st];
      const reduced = motion.matches;
      const still = current && reduced;
      const k = still ? 1 : 1 - Math.exp(-dt * 4.5);
      x += ((still ? 0 : targetX) - x) * k;
      y += ((still ? 0 : targetY) - y) * k;
      cur.energy += (target.energy - cur.energy) * k;
      cur.swirl += (target.swirl - cur.swirl) * k;
      cur.ripple += (target.ripple - cur.ripple) * k;
      cur.dim += (target.dim - cur.dim) * k;
      cur.speed += (target.speed - cur.speed) * k;
      cur.warm += ((w ? 1 : 0) - cur.warm) * k;
      // Colour changes glide rather than snap.
      const pal = inputs.current.palette;
      for (let i = 0; i < 3; i++) {
        cur.accent[i]! += (pal.accent[i]! - cur.accent[i]!) * k;
        cur.deep[i]! += (pal.deep[i]! - cur.deep[i]!) * k;
      }

      // Level source: native levels (Tauri, ~30 Hz) are preferred; core's voice.state level otherwise.
      const nativeFresh = now - levels.nativeAt < 600;
      const voiceFresh = now - levels.voiceAt < 600;
      let lvl = 0;
      if (md) lvl = nativeFresh ? levels.mic : 0;
      else if (st === "listening" || st === "transcribing") lvl = nativeFresh ? levels.mic : voiceFresh ? levels.voice : 0;
      else if (st === "speaking") lvl = nativeFresh && levels.out > 0 ? levels.out : voiceFresh ? levels.voice : 0.35 + 0.25 * Math.sin(now / 160);
      else if (attentive) lvl = nativeFresh ? levels.mic * 0.35 : 0;
      lvl = Math.max(0, Math.min(1, lvl));
      const attack = lvl > cur.level ? 1 - Math.exp(-dt * 28) : 1 - Math.exp(-dt * 7);
      cur.level += (lvl - cur.level) * attack;

      if (!still) time += dt * cur.speed * (reduced ? 0.3 : current ? 1.38 : 1);
      r.draw({
        time, x, y,
        energy: cur.energy,
        swirl: cur.swirl,
        ripple: cur.ripple * (reduced ? 0.25 : 1),
        level: still ? 0 : cur.level,
        warm: cur.warm,
        dim: cur.dim,
        accent: cur.accent,
        deep: cur.deep,
      });
      if (!still) schedule();
    };

    // Full frame rate only while it reacts to a voice; a resting orb drifts slowly and looks the same at
    // 30 fps, and at 15 fps while the window is in the background. Saves most of the GPU on a laptop.
    const frameGap = () => {
      const { state: st, micDriven: md } = inputs.current;
      if (md || st === "listening" || st === "speaking" || st === "transcribing") return 0;
      return document.hasFocus() ? 1000 / 30 : 1000 / 15;
    };
    const schedule = () => {
      const shouldRun = onScreen && !inputs.current.paused && document.visibilityState === "visible";
      running = shouldRun;
      if (!shouldRun || raf || timer) return;
      const wait = frameGap() - (performance.now() - lastDraw);
      if (wait > 4) {
        timer = setTimeout(() => {
          timer = 0;
          if (running && !raf) raf = requestAnimationFrame(frame);
        }, wait);
      } else {
        raf = requestAnimationFrame(frame);
      }
    };
    const resume = () => {
      if (!running) last = performance.now();
      schedule();
    };

    const io = new IntersectionObserver((entries) => {
      onScreen = entries.some((e) => e.isIntersecting);
      resume();
    });
    io.observe(host);
    document.addEventListener("visibilitychange", resume);
    motion.addEventListener("change", resume);
    // Paused flag changes don't re-run the effect; poll it cheaply via a custom event.
    const onPauseChange = () => resume();
    host.addEventListener("orb:resume", onPauseChange);
    resume();
    // Draw one frame immediately so a paused orb is never blank.
    r.draw({ time, x, y, energy: cur.energy, swirl: cur.swirl, ripple: 0, level: 0, warm: 0, dim: cur.dim, accent: cur.accent, deep: cur.deep });

    return () => {
      if (raf) cancelAnimationFrame(raf);
      if (timer) clearTimeout(timer);
      io.disconnect();
      motion.removeEventListener("change", resume);
      window.removeEventListener("pointermove", move);
      document.removeEventListener("pointerleave", leave);
      canvas.removeEventListener("webglcontextlost", lost);
      document.removeEventListener("visibilitychange", resume);
      host.removeEventListener("orb:resume", onPauseChange);
      r.dispose();
      canvas.remove();
    };
  }, [size, current]);

  useEffect(() => {
    hostRef.current?.dispatchEvent(new Event("orb:resume"));
  }, [paused, effective, palette, warm, alwaysOn]);

  return (
    <div
      ref={hostRef}
      className={cx("orb", className)}
      style={{ width: size, height: size }}
      role="img"
      aria-label={label ?? `Argus is ${describe(effective)}`}
    />
  );
}

export function describe(s: VoiceState | "disconnected") {
  switch (s) {
    case "off":
      return "not listening";
    case "idle":
      return "ready";
    case "listening":
      return "listening";
    case "transcribing":
      return "transcribing";
    case "thinking":
      return "thinking";
    case "speaking":
      return "speaking";
    case "disconnected":
      return "offline";
  }
}

// ───────────────────────── renderers ─────────────────────────

interface Uniforms {
  time: number;
  x: number;
  y: number;
  energy: number;
  swirl: number;
  ripple: number;
  level: number;
  warm: number;
  dim: number;
  accent: number[];
  deep: number[];
}
interface Renderer {
  draw(u: Uniforms): void;
  dispose(): void;
}

function makeCanvas(size: number, dpr: number) {
  const c = document.createElement("canvas");
  c.width = Math.round(size * dpr);
  c.height = Math.round(size * dpr);
  c.style.width = `${size}px`;
  c.style.height = `${size}px`;
  c.style.display = "block";
  c.setAttribute("aria-hidden", "true");
  return c;
}

function createGl(canvas: HTMLCanvasElement, current: boolean): Renderer | null {
  const gl = canvas.getContext("webgl", { premultipliedAlpha: true, alpha: true, antialias: false });
  if (!gl) return null;
  const compile = (type: number, src: string) => {
    const s = gl.createShader(type)!;
    gl.shaderSource(s, src);
    gl.compileShader(s);
    if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) {
      console.warn("orb shader:", gl.getShaderInfoLog(s));
      return null;
    }
    return s;
  };
  const vs = compile(gl.VERTEX_SHADER, current ? CURRENT_VERT : VERT);
  const fs = compile(gl.FRAGMENT_SHADER, current ? CURRENT_FRAG : FRAG);
  if (!vs || !fs) return null;
  const prog = gl.createProgram()!;
  gl.attachShader(prog, vs);
  gl.attachShader(prog, fs);
  gl.linkProgram(prog);
  if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) return null;
  gl.useProgram(prog);
  const buf = gl.createBuffer();
  gl.bindBuffer(gl.ARRAY_BUFFER, buf);
  const particles = current ? bindCurrent(gl, prog) : null;
  if (!particles) {
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 3, -1, -1, 3]), gl.STATIC_DRAW);
    const loc = gl.getAttribLocation(prog, "a_pos");
    gl.enableVertexAttribArray(loc);
    gl.vertexAttribPointer(loc, 2, gl.FLOAT, false, 0, 0);
  }
  const u = (n: string) => gl.getUniformLocation(prog, n);
  const U = {
    res: u("u_res"),
    time: u("u_time"),
    energy: u("u_energy"),
    swirl: u("u_swirl"),
    ripple: u("u_ripple"),
    level: u("u_level"),
    warm: u("u_warm"),
    dim: u("u_dim"),
    accent: u("u_accent"),
    deep: u("u_deep"),
  };
  return {
    draw(v) {
      gl.viewport(0, 0, canvas.width, canvas.height);
      gl.uniform2f(U.res, canvas.width, canvas.height);
      gl.uniform1f(U.time, v.time);
      gl.uniform1f(U.energy, v.energy);
      gl.uniform1f(U.swirl, v.swirl);
      gl.uniform1f(U.ripple, v.ripple);
      gl.uniform1f(U.level, v.level);
      gl.uniform1f(U.warm, v.warm);
      gl.uniform1f(U.dim, v.dim);
      gl.uniform3f(U.accent, v.accent[0]!, v.accent[1]!, v.accent[2]!);
      gl.uniform3f(U.deep, v.deep[0]!, v.deep[1]!, v.deep[2]!);
      gl.clearColor(0, 0, 0, 0);
      gl.clear(gl.COLOR_BUFFER_BIT);
      if (particles) particles(v.x, v.y);
      else gl.drawArrays(gl.TRIANGLES, 0, 3);
    },
    dispose() {
      gl.deleteProgram(prog);
      gl.deleteShader(vs);
      gl.deleteShader(fs);
      gl.deleteBuffer(buf);
      gl.getExtension("WEBGL_lose_context")?.loseContext();
    },
  };
}

function create2d(canvas: HTMLCanvasElement, current: boolean): Renderer {
  const ctx = canvas.getContext("2d");
  if (!ctx) return { draw() {}, dispose() {} };
  if (current) return { draw: (v) => drawCurrent2d(ctx, v), dispose() {} };
  return {
    draw(v) {
      const w = canvas.width;
      const c = w / 2;
      const R = w * 0.28 * (1 + 0.015 * Math.sin(v.time * 1.1) + v.level * 0.08 * v.ripple);
      ctx.clearRect(0, 0, w, w);
      const a = 0.25 + 0.6 * v.energy;
      const rgb = v.warm > 0.5 ? "244,201,135" : v.accent.map((c) => Math.round(c * 255)).join(",");
      const glow = ctx.createRadialGradient(c, c, R * 0.9, c, c, R * 1.8);
      glow.addColorStop(0, `rgba(${rgb},${0.35 * a})`);
      glow.addColorStop(1, `rgba(${rgb},0)`);
      ctx.fillStyle = glow;
      ctx.fillRect(0, 0, w, w);
      const body = ctx.createRadialGradient(c - R * 0.3, c - R * 0.35, R * 0.1, c, c, R);
      body.addColorStop(0, `rgba(${rgb},${0.35 * a})`);
      body.addColorStop(0.75, "rgba(10,22,32,1)");
      body.addColorStop(1, `rgba(${rgb},${0.9 * a})`);
      ctx.fillStyle = body;
      ctx.beginPath();
      ctx.arc(c, c, R, 0, Math.PI * 2);
      ctx.fill();
    },
    dispose() {},
  };
}
