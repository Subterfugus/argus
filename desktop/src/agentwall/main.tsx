/**
 * Entry of the agent wall window (agentwall.html). A page of its own: none of the app's store, chat or voice code
 * loads here, and nothing here loads in the other windows, so a fault in the wall can't reach them.
 */
import { Component, StrictMode, useEffect, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
// The wall's own type: an editorial serif for everything written in words, a plain mono for everything a machine
// wrote (code, paths, commands, output). The rest of the app keeps Geist.
import "@fontsource-variable/newsreader/opsz.css";
import "@fontsource/ibm-plex-mono/400.css";
import "@fontsource/ibm-plex-mono/400-italic.css";
import "@fontsource/ibm-plex-mono/600.css";
import "../styles/tokens.css";
import "./wall.css";
import type { OrbColor } from "@jarvis/protocol";
import { isTauri } from "@/lib/native";
import Wall from "./Wall";
import { closeWall, startWall, useWall } from "./state";

/** The sphere colours (as in orb/palettes.ts), so the wall's accent follows the app's. */
const ACCENTS: Record<OrbColor, string> = {
  ice: "143, 211, 255",
  aurora: "124, 242, 200",
  violet: "180, 157, 255",
  rose: "255, 146, 189",
  ember: "255, 164, 99",
  crimson: "255, 107, 107",
  silver: "227, 232, 239",
};

function Accent() {
  const orb = useWall().orb;
  useEffect(() => {
    const rgb = ACCENTS[orb ?? "ice"] ?? ACCENTS.ice;
    document.documentElement.style.setProperty("--accent-rgb", rgb);
    document.documentElement.style.setProperty("--accent", `rgb(${rgb})`);
  }, [orb]);
  return null;
}

class Guard extends Component<{ children: ReactNode }, { failed: boolean }> {
  override state = { failed: false };
  static getDerivedStateFromError() {
    return { failed: true };
  }
  override componentDidCatch(e: unknown) {
    console.error("agent wall:", e);
  }
  override render() {
    if (!this.state.failed) return this.props.children;
    return (
      <div className="aw-empty aw-empty--error">
        <h1>The agent wall ran into a problem</h1>
        <p>The rest of Argus is fine. Close the wall and open it again.</p>
        <button className="aw-button" onClick={closeWall}>
          Close
        </button>
      </div>
    );
  }
}

if (isTauri && import.meta.env.PROD) {
  window.addEventListener("contextmenu", (e) => e.preventDefault());
  window.addEventListener("keydown", (e) => {
    if (e.key === "F5" || (e.ctrlKey && e.key.toLowerCase() === "r")) e.preventDefault();
  });
}
// Esc closes the wall even if the page failed to render.
window.addEventListener("keydown", (e) => {
  if (e.key === "Escape" && document.querySelector(".aw-empty--error")) closeWall();
});

try {
  startWall();
} catch (e) {
  console.error("agent wall: couldn't connect", e);
}

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <Guard>
      <Accent />
      <Wall />
    </Guard>
  </StrictMode>,
);
