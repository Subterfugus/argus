import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import { fileURLToPath } from "node:url";

const r = (p: string) => fileURLToPath(new URL(p, import.meta.url));

// Tauri expects a fixed port and no clearing of its terminal output.
export default defineConfig({
  plugins: [react()],
  clearScreen: false,
  define: { __APP_VERSION__: JSON.stringify(process.env.npm_package_version ?? "1.0.0") },
  resolve: {
    alias: {
      "@jarvis/protocol": r("../protocol/src/index.ts"),
      "@": r("./src"),
    },
  },
  server: {
    port: 1420,
    strictPort: true,
    host: "127.0.0.1",
    fs: { allow: [r("."), r("../protocol")] },
    watch: { ignored: ["**/src-tauri/**"] },
  },
  envPrefix: ["VITE_", "TAURI_ENV_"],
  build: {
    target: "es2022",
    minify: true,
    sourcemap: false,
    chunkSizeWarningLimit: 1500,
    // The agent wall is its own page (agentwall.html → src/agentwall): none of its code loads in the other windows.
    // So is the computer-use banner (computer.html → src/computer).
    rollupOptions: { input: { main: r("./index.html"), agentwall: r("./agentwall.html"), computer: r("./computer.html") } },
  },
});
