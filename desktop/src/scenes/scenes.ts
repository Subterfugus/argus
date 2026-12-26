import { useEffect } from "react";
import type { OrbColor, SceneId } from "@jarvis/protocol";
import { patchSettings, useJarvis } from "@/lib/store";
import { setThemedEclipse, useThemedEclipse } from "@/looks/look";
import { orbPalette, useOrbColor } from "@/orb/palettes";

interface Theme {
  name: string;
  orb: OrbColor | null;
  scene?: SceneId;
}

// Every colour has one Eclipse preview. Crimson has no matching popup backdrop.
const choices: Theme[] = [
  { name: "Original Eclipse", orb: null },
  { name: "Void", orb: "ice", scene: "void" },
  { name: "Sakura Night", orb: "rose", scene: "sakura" },
  { name: "Aurora", orb: "aurora", scene: "aurora" },
  { name: "Frost", orb: "silver", scene: "frost" },
  { name: "Embers", orb: "ember", scene: "embers" },
  { name: "Deep Space", orb: "violet", scene: "deepspace" },
  { name: "Crimson", orb: "crimson" },
];

export const ECLIPSE_THEMES = choices.map((choice) => {
  const palette = choice.orb && orbPalette(choice.orb);
  const colour = palette ? `rgb(${palette.accent.map((v) => Math.round(v * 255)).join(", ")})` : "#dad7f8";
  return { ...choice, colour, keyword: palette?.name ?? "original" };
});

export function useEclipseTheme() {
  const themed = useThemedEclipse();
  const orb = useOrbColor();
  return themed ? orb : null;
}

export function chooseTheme({ orb, scene }: Theme) {
  // Restoring the original lighting leaves the phone and popup preferences intact.
  setThemedEclipse(orb !== null);
  if (!orb) return;
  const saved = useJarvis.getState().settings?.appearance;
  if (saved?.orb !== orb || (scene && saved.scene !== scene)) {
    void patchSettings({ appearance: scene ? { scene, orb } : { orb } });
  }
}

/** The popup follows the shared scene. Eclipse keeps a fixed backdrop behind its own lighting. */
export function useSceneAttr(fixed?: SceneId): void {
  const id = useJarvis((s) => fixed ?? s.settings?.appearance?.scene ?? "void");
  useEffect(() => {
    document.documentElement.dataset.scene = id;
  }, [id]);
}
