import { useEffect } from "react";
import type { OrbColor } from "@jarvis/protocol";
import { useJarvis } from "@/lib/store";

export interface OrbPalette {
  id: OrbColor;
  name: string;
  /** Rim, glow and swirl colour (0..1 RGB). */
  accent: [number, number, number];
  /** Body colour: the dark glass the swirl sits in (0..1 RGB). */
  deep: [number, number, number];
}

const hex = (h: string): [number, number, number] => [0, 2, 4].map((i) => parseInt(h.slice(1 + i, 3 + i), 16) / 255) as [number, number, number];

export const ORB_PALETTES: OrbPalette[] = [
  { id: "ice", name: "Ice", accent: hex("#8fd3ff"), deep: [0.028, 0.06, 0.092] },
  { id: "aurora", name: "Aurora", accent: hex("#7cf2c8"), deep: [0.02, 0.07, 0.058] },
  { id: "violet", name: "Violet", accent: hex("#b49dff"), deep: [0.05, 0.036, 0.1] },
  { id: "rose", name: "Rose", accent: hex("#ff92bd"), deep: [0.09, 0.03, 0.06] },
  { id: "ember", name: "Ember", accent: hex("#ffa463"), deep: [0.09, 0.045, 0.02] },
  { id: "crimson", name: "Crimson", accent: hex("#ff6b6b"), deep: [0.09, 0.022, 0.026] },
  { id: "silver", name: "Silver", accent: hex("#e3e8ef"), deep: [0.05, 0.055, 0.066] },
];

export function orbPalette(id: OrbColor | undefined): OrbPalette {
  return ORB_PALETTES.find((p) => p.id === id) ?? ORB_PALETTES[0]!;
}

export function useOrbColor(): OrbColor {
  return useJarvis((s) => s.settings?.appearance?.orb ?? "ice");
}

/**
 * Mirrors the chosen sphere colour into CSS. --orb/--orb-rgb drive the dial and glows; --accent/--accent-rgb
 * make every page, button and highlight follow the sphere too (a red sphere with a blue app read as two
 * products). Eclipse can keep its fixed controls while the disc follows the sphere.
 */
export function useOrbCssVars(fixedAccent?: OrbPalette["accent"], themedOrb = false): void {
  const color = useOrbColor();
  useEffect(() => {
    const rgb = (accent: OrbPalette["accent"]) => accent.map((v) => Math.round(v * 255)).join(", ");
    const chosen = rgb(orbPalette(color).accent);
    const accent = fixedAccent ? rgb(fixedAccent) : chosen;
    const orb = themedOrb ? chosen : accent;
    const root = document.documentElement.style;
    root.setProperty("--orb", `rgb(${orb})`);
    root.setProperty("--orb-rgb", orb);
    root.setProperty("--accent", `rgb(${accent})`);
    root.setProperty("--accent-rgb", accent);
  }, [color, fixedAccent, themedOrb]);
}
