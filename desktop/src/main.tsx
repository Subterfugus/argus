import { StrictMode, lazy, Suspense } from "react";
import { createRoot } from "react-dom/client";
import "@fontsource-variable/geist";
import "@fontsource-variable/newsreader/opsz.css";
import "@fontsource-variable/newsreader/opsz-italic.css";
import "@fontsource/ibm-plex-mono/400.css";
import "@fontsource/ibm-plex-mono/400-italic.css";
import "@fontsource/ibm-plex-mono/600.css";
import "./styles/tokens.css";
import "./styles/ui.css";
import "./styles/chat.css";
import "./styles/overlay.css";
import "./styles/dashboard.css";
import "./styles/onboarding.css";
import "./styles/home.css";
import "./styles/scenes.css";
import "./styles/deep.css";
import "./looks/looks.css";
import "./looks/eclipse/eclipse.css"; // last: every rule in it is for <html data-look="eclipse">
import { currentWindowKind, isTauri, native } from "./lib/native";
import { onCoreEvent, startJarvis } from "./lib/store";
import { startComputerBanner } from "./lib/computerBanner";
import { startAppBrowserRelay } from "./lib/appBrowser";
import { startAwayWatcher } from "./lib/away";
import { Overlay, useOverlaySideEffects } from "./overlay/Overlay";

const Dashboard = lazy(() => import("./dashboard/Dashboard"));
const OrbGallery = lazy(() => import("./orb/OrbGallery"));
const gallery = import.meta.env.DEV && new URLSearchParams(location.search).get("window") === "orbs";

const kind = currentWindowKind();
document.body.classList.add(kind === "overlay" ? "is-overlay" : "is-dashboard");
if (!isTauri) document.body.classList.add("is-browser");

// Block the webview's default context menu and reload shortcuts in production builds. Text fields, and any
// selected text (so Copy is there), keep the native menu.
if (isTauri && import.meta.env.PROD) {
  window.addEventListener("contextmenu", (e) => {
    const t = e.target as HTMLElement;
    const selected = window.getSelection()?.toString().trim();
    if (!t.closest("input, textarea, .selectable") && !selected) e.preventDefault();
  });
  window.addEventListener("keydown", (e) => {
    if (e.key === "F5" || (e.ctrlKey && e.key.toLowerCase() === "r")) e.preventDefault();
  });
}

startJarvis();
if (kind === "overlay" && !gallery) startAwayWatcher();
// "Show me the agents": the core asks the app to open or close the agent wall window. The overlay is always
// loaded, so it carries that out; the wall itself is a separate page (src/agentwall).
if (kind === "overlay" && !gallery) {
  onCoreEvent((e) => {
    if (e.ev === "agentwall.window") void (e.data.open ? native.openAgentWall() : native.closeAgentWall()).catch(() => {});
  });
  startComputerBanner();
  startAppBrowserRelay();
}

function OverlayApp() {
  useOverlaySideEffects();
  return <Overlay />;
}

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    {gallery ? (
      <Suspense fallback={null}>
        <OrbGallery />
      </Suspense>
    ) : kind === "overlay" ? (
      <OverlayApp />
    ) : (
      <Suspense fallback={null}>
        <Dashboard />
      </Suspense>
    )}
  </StrictMode>,
);
