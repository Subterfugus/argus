import { useEffect } from "react";
import type { OrbColor, SceneId } from "@jarvis/protocol";
import { useJarvis } from "@/lib/store";

export interface Scene {
  id: SceneId;
  name: string;
  /** Sphere colour that belongs with this scene; picking the scene sets it (the user can change it after). */
  orb: OrbColor;
  /** Preview card: base colour and a backdrop gradient (the real palette lives in scenes.css). */
  swatch: { bg: string; glow: string; accent: string };
}

export const SCENE_LIST: Scene[] = [
  { id: "void", name: "Void", orb: "ice", swatch: { bg: "#06080c", glow: "rgba(143,211,255,.16)", accent: "#8fd3ff" } },
  { id: "sakura", name: "Sakura Night", orb: "rose", swatch: { bg: "#120a0e", glow: "rgba(255,143,187,.16)", accent: "#ff8fbb" } },
  { id: "aurora", name: "Aurora", orb: "aurora", swatch: { bg: "#050b0b", glow: "rgba(124,242,200,.14)", accent: "#7cf2c8" } },
  { id: "frost", name: "Frost", orb: "silver", swatch: { bg: "#080c13", glow: "rgba(169,216,255,.14)", accent: "#a9d8ff" } },
  { id: "embers", name: "Embers", orb: "ember", swatch: { bg: "#100a07", glow: "rgba(255,164,99,.16)", accent: "#ffa463" } },
  { id: "deepspace", name: "Deep Space", orb: "violet", swatch: { bg: "#08060f", glow: "rgba(180,157,255,.16)", accent: "#b49dff" } },
];

export function sceneOf(id: SceneId | undefined): Scene {
  return SCENE_LIST.find((s) => s.id === id) ?? SCENE_LIST[0]!;
}

export function useSceneId(): SceneId {
  return useJarvis((s) => s.settings?.appearance?.scene ?? "void");
}

/** Puts the scene on <html data-scene>, which swaps the palette tokens in scenes.css. `fixed`: a look that has no themes. */
export function useSceneAttr(fixed?: SceneId): Scene {
  const chosen = useSceneId();
  const id = fixed ?? chosen;
  useEffect(() => {
    document.documentElement.dataset.scene = id;
  }, [id]);
  return sceneOf(id);
}
