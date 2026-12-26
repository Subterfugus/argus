import type { CSSProperties } from "react";
import { cx } from "@/components/ui";
import { chooseTheme, ECLIPSE_THEMES, useEclipseTheme } from "@/scenes/scenes";
import eclipseArt from "@/looks/art/eclipse.webp";
import { Group } from "./Settings";

export function AppearanceSection() {
  const active = useEclipseTheme();
  return (
    <Group title="Theme" description="Choose how the eclipse lights up as you and Argus speak. Colour themes also set the sphere colour on your phone and in the popup.">
      <div className="scene-cards" role="radiogroup" aria-label="Theme">
        {ECLIPSE_THEMES.map((theme) => {
          const on = theme.orb === active;
          return (
            <button
              key={theme.name}
              role="radio"
              aria-checked={on}
              className={cx("scene-card", on && "is-on")}
              style={{ "--card-accent": theme.colour } as CSSProperties}
              onClick={() => !on && chooseTheme(theme)}
            >
              <span className={cx("scene-card__art", theme.orb && "is-tinted")} aria-hidden>
                <img src={eclipseArt} alt="" width={480} height={300} />
              </span>
              <span className="scene-card__name">{theme.name}</span>
            </button>
          );
        })}
      </div>
    </Group>
  );
}
