/**
 * Computer use, the overlay's part. The overlay is always loaded and connected to core, so it relays between the
 * two: core's `computer.state` → the banner window (Rust shows, moves or removes it and claims Ctrl+Alt+End while
 * it's up), and the stop key or the banner's Stop → `computer.stop`. Core going away ends any task, so the banner
 * goes with it.
 */
import { native, onNative } from "./native";
import { onCoreEvent, rpc, useJarvis } from "./store";

export function startComputerBanner() {
  let shown = false;
  const show = (s: Parameters<typeof native.computerBanner>[0]) => {
    const on = !!s?.active;
    if (!on && !shown) return;
    shown = on;
    void native.computerBanner(on ? s : null).catch(() => {});
  };
  onCoreEvent((e) => {
    if (e.ev === "computer.state") show(e.data);
  });
  useJarvis.subscribe((st, prev) => {
    if (st.conn === prev.conn) return;
    if (st.conn === "connected") {
      void rpc("computer.state", {})
        .then((s) => show(s))
        .catch(() => {});
    } else show(null);
  });
  onNative("computer-stop", () => {
    void rpc("computer.stop", { reason: "you pressed Stop" }).catch(() => {});
  });
}
