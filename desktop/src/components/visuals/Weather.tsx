/**
 * Weather widget (protocol WeatherVisual): the temperature now, today's range, the next hours with a
 * temperature line, and the next few days as range bars on one shared scale. The big temperature is the
 * one loud element; a soft sky-tinted glow behind it hints at the conditions.
 */
import { Cloud, CloudDrizzle, CloudFog, CloudLightning, CloudMoon, CloudRain, CloudSnow, CloudSun, Droplets, Moon, Sun, Sunset, TriangleAlert, Umbrella, Wind, type LucideIcon } from "lucide-react";
import type { WeatherVisual } from "@jarvis/protocol";
import { cx } from "../ui";

type Tone = "clear" | "cloud" | "rain" | "snow" | "storm" | "night";

/** WMO weather code → icon and a coarse sky, used for the glow behind the temperature. */
function sky(code: number, isDay = true): { Icon: LucideIcon; tone: Tone } {
  if (code >= 95) return { Icon: CloudLightning, tone: "storm" };
  if ((code >= 71 && code <= 77) || code === 85 || code === 86) return { Icon: CloudSnow, tone: "snow" };
  if ((code >= 61 && code <= 67) || (code >= 80 && code <= 82)) return { Icon: CloudRain, tone: "rain" };
  if (code >= 51 && code <= 57) return { Icon: CloudDrizzle, tone: "rain" };
  if (code === 45 || code === 48) return { Icon: CloudFog, tone: "cloud" };
  if (code === 3) return { Icon: Cloud, tone: isDay ? "cloud" : "night" };
  if (code === 1 || code === 2) return isDay ? { Icon: CloudSun, tone: "clear" } : { Icon: CloudMoon, tone: "night" };
  return isDay ? { Icon: Sun, tone: "clear" } : { Icon: Moon, tone: "night" };
}

/** A temperature with a real minus sign ("−4", not "-4"). */
const t = (n: number) => (n < 0 ? `−${Math.abs(n)}` : String(n));
/** Rain chances under this aren't worth a label. */
const RAIN_SHOWN = 20;

export function WeatherView({ v }: { v: WeatherVisual }) {
  const now = sky(v.now.code, v.now.isDay);
  const feels = v.now.feels !== undefined && v.now.feels !== v.now.temp ? v.now.feels : undefined;
  const hasFacts = feels !== undefined || !!v.now.wind || v.now.humidity !== undefined;

  return (
    <figure className={cx("viz", "viz--weather", `wx--${now.tone}`)} aria-label={`Weather in ${v.place}`}>
      <div className="wx-now">
        <div className="wx-now__main">
          <span className="wx-place">{v.place}</span>
          <span className="wx-temp num">
            {t(v.now.temp)}
            <span className="wx-temp__unit">{v.unit}</span>
          </span>
          <span className="wx-cond">{v.now.condition}</span>
        </div>
        <div className="wx-now__side">
          <now.Icon className="wx-now__icon" size={40} strokeWidth={1.3} aria-hidden="true" />
          {v.today && (
            <span className="wx-hilo num" aria-label={`High ${v.today.high}°, low ${v.today.low}°`}>
              <span>
                <span className="wx-hilo__k">H</span> {t(v.today.high)}°
              </span>
              <span>
                <span className="wx-hilo__k">L</span> {t(v.today.low)}°
              </span>
            </span>
          )}
        </div>
      </div>
      {hasFacts && (
        <div className="wx-facts">
          {feels !== undefined && <span className="wx-fact num">Feels like {t(feels)}°</span>}
          {v.now.wind && (
            <span className="wx-fact num">
              <Wind size={12} aria-hidden="true" /> {v.now.wind}
            </span>
          )}
          {v.now.humidity !== undefined && (
            <span className="wx-fact num" aria-label={`Humidity ${v.now.humidity}%`}>
              <Droplets size={12} aria-hidden="true" /> {v.now.humidity}%
            </span>
          )}
        </div>
      )}

      {!!v.alerts?.length && (
        <ul className="wx-alerts" aria-label="Weather alerts">
          {v.alerts.map((a) => (
            <li key={a.event} className={cx("wx-alert", a.severe && "wx-alert--severe")}>
              <TriangleAlert size={12} aria-hidden="true" />
              <span>
                {a.event}
                {a.until && <span className="wx-alert__until"> until {a.until}</span>}
              </span>
            </li>
          ))}
        </ul>
      )}

      {!!v.hours?.length && <Hours hours={v.hours} />}

      {!!v.days?.length && <Days days={v.days} today={v.today} />}

      {(v.today?.rain || v.today?.sunset) && (
        <p className="wx-note">
          {v.today?.rain && (
            <span className="wx-fact wx-fact--rain">
              <Umbrella size={12} aria-hidden="true" /> {v.today.rain}
            </span>
          )}
          {v.today?.sunset && (
            <span className="wx-fact">
              <Sunset size={12} aria-hidden="true" /> Sunset {v.today.sunset}
            </span>
          )}
        </p>
      )}
      {v.caption && <p className="viz__caption">{v.caption}</p>}
    </figure>
  );
}

/** The next hours: temperature, icon and rain chance per hour, with a temperature line across them. Scrolls sideways when narrow. */
function Hours({ hours }: { hours: NonNullable<WeatherVisual["hours"]> }) {
  const temps = hours.map((h) => h.temp);
  const lo = Math.min(...temps);
  const hi = Math.max(...temps);
  const span = Math.max(4, hi - lo);
  const mid = (hi + lo) / 2;
  const n = hours.length;
  // One point per column centre; y in a 0..20 band, higher temperature = higher on screen. A small
  // range stays near the middle instead of being stretched into a dramatic curve.
  const xy = hours.map((h, i) => [((i + 0.5) / n) * 100, 10 - ((h.temp - mid) / span) * 16] as const);
  const line = xy.map(([x, y]) => `${x.toFixed(2)},${y.toFixed(2)}`).join(" ");
  const area = `${xy[0]![0].toFixed(2)},20 ${line} ${xy[n - 1]![0].toFixed(2)},20`;
  return (
    <div className="wx-hours" tabIndex={0} role="region" aria-label="Next hours">
      <div className="wx-hours__grid" style={{ ["--n" as string]: String(n) }}>
        <svg className="wx-hours__line" viewBox="0 0 100 20" preserveAspectRatio="none" aria-hidden="true">
          <polygon points={area} />
          <polyline points={line} vectorEffect="non-scaling-stroke" />
        </svg>
        {hours.map((h, i) => {
          const { Icon } = sky(h.code, h.isDay);
          const rain = (h.precip ?? 0) >= RAIN_SHOWN;
          return (
            <div key={i} className={cx("wx-hour", i === 0 && "is-now")}>
              <span className="wx-hour__temp num">{t(h.temp)}°</span>
              <Icon className="wx-hour__icon" size={16} strokeWidth={1.6} aria-hidden="true" />
              <span className="wx-hour__rain num">{rain ? `${h.precip}%` : ""}</span>
              <span className="wx-hour__time">{h.time}</span>
            </div>
          );
        })}
      </div>
    </div>
  );
}

/** The next days as range bars on one shared scale (today's range included, so the scale is honest). */
function Days({ days, today }: { days: NonNullable<WeatherVisual["days"]>; today?: WeatherVisual["today"] }) {
  const min = Math.min(...days.map((d) => d.low), ...(today ? [today.low] : []));
  const max = Math.max(...days.map((d) => d.high), ...(today ? [today.high] : []));
  const span = Math.max(1, max - min);
  return (
    <ul className="wx-days" role="list">
      {days.map((d) => {
        const { Icon } = sky(d.code);
        return (
          <li key={d.day} className="wx-day" aria-label={`${d.day}: high ${d.high}°, low ${d.low}°${d.precipChance !== undefined && d.precipChance >= RAIN_SHOWN ? `, ${d.precipChance}% chance of rain` : ""}`}>
            <span className="wx-day__name" aria-hidden="true">
              {d.day}
            </span>
            <Icon className="wx-day__icon" size={16} strokeWidth={1.6} aria-hidden="true" />
            <span className="wx-day__rain num" aria-hidden="true">
              {d.precipChance !== undefined && d.precipChance >= RAIN_SHOWN ? `${d.precipChance}%` : ""}
            </span>
            <span className="wx-day__lo num" aria-hidden="true">
              {t(d.low)}°
            </span>
            <span className="wx-day__bar" aria-hidden="true">
              <span style={{ left: `${((d.low - min) / span) * 100}%`, right: `${100 - ((d.high - min) / span) * 100}%` }} />
            </span>
            <span className="wx-day__hi num" aria-hidden="true">
              {t(d.high)}°
            </span>
          </li>
        );
      })}
    </ul>
  );
}
