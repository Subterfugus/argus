import type { CSSProperties } from "react";
import { Orb } from "@/orb/Orb";
import { ORB_PALETTES, useOrbColor } from "@/orb/palettes";
import { cx } from "@/components/ui";
import { patchSettings } from "@/lib/store";
import { SCENE_LIST, useSceneId } from "@/scenes/scenes";
import { LOOKS, setLook, useLook } from "@/looks/look";
import classicArt from "@/looks/art/classic.webp";
import eclipseArt from "@/looks/art/eclipse.webp";
import { Group } from "./Settings";

const ART = { classic: classicArt, eclipse: eclipseArt };

export function AppearanceSection() {
  const current = useOrbColor();
  const scene = useSceneId();
  const look = useLook();
  return (
    <>
      <Group title="Look" description="Choose a look for this window on this PC. Switch back at any time.">
        <div className="look-cards" role="radiogroup" aria-label="Look">
          {LOOKS.map((l) => (
            <label key={l.id} className={cx("look-card", l.id === look && "is-on")}>
              <input type="radio" name="look" value={l.id} checked={l.id === look} onChange={() => setLook(l.id)} />
              <img src={ART[l.id]} alt="" width={480} height={300} />
              <span className="look-card__name">{l.name}</span>
              <span className="look-card__about">{l.about}</span>
            </label>
          ))}
        </div>
      </Group>
      <Group
        title="Theme"
        description={
          look === "eclipse"
            ? "Eclipse has colours of its own. Themes come back when you switch to Classic."
            : "Background and glow for the whole app. Each theme also picks a matching sphere colour."
        }
      >
        <div className="scene-cards" role="radiogroup" aria-label="Theme" hidden={look === "eclipse"}>
          {SCENE_LIST.map((s) => {
            const on = s.id === scene;
            return (
              <button
                key={s.id}
                role="radio"
                aria-checked={on}
                className={cx("scene-card", on && "is-on")}
                style={{ "--card-bg": s.swatch.bg, "--card-glow": s.swatch.glow, "--card-accent": s.swatch.accent } as CSSProperties}
                onClick={() => !on && void patchSettings({ appearance: { scene: s.id, orb: s.orb } })}
              >
                <span className="scene-card__art" aria-hidden>
                  <span className="scene-card__orb" />
                  <span className="scene-card__pill" />
                </span>
                <span className="scene-card__name">{s.name}</span>
              </button>
            );
          })}
        </div>
      </Group>
      <Group title="Sphere colour" description={look === "eclipse" ? "The sphere in the popup and on your phone." : "The sphere on Home, in the popup and on your phone, and the highlight colour on every page."}>
        <div className="orb-swatches" role="radiogroup" aria-label="Sphere colour">
          {ORB_PALETTES.map((p) => {
            const on = p.id === current;
            return (
              <button
                key={p.id}
                role="radio"
                aria-checked={on}
                className={cx("orb-swatch", on && "is-on")}
                onClick={() => !on && void patchSettings({ appearance: { orb: p.id } })}
              >
                <Orb size={112} color={p.id} state="idle" className="orb-swatch__orb" />
                <span className="orb-swatch__name">{p.name}</span>
              </button>
            );
          })}
        </div>
      </Group>
    </>
  );
}
