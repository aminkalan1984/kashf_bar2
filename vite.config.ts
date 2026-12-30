import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { defineConfig, isRunnableDevEnvironment, type Plugin } from "vite";
import { tanstackStart } from "@tanstack/react-start/plugin/vite";
import viteReact from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";

function monitoringShutdown(): Plugin {
  let stopDev: (() => Promise<void>) | undefined;
  let stopPreview: (() => Promise<void>) | undefined;
  return {
    name: "kashf-monitoring-shutdown",
    async configureServer(server) {
      const ssr = server.environments.ssr;
      if (server.httpServer && isRunnableDevEnvironment(ssr)) {
        const entry = await ssr.runner.import("/src/server.ts");
        stopDev = entry.stopMonitoring;
      }
    },
    async configurePreviewServer(server) {
      const { root, environments } = server.config;
      const entry = pathToFileURL(
        resolve(root, environments.ssr.build.outDir, "server.js"),
      );
      const { stopMonitoring } = await import(entry.href);
      stopPreview = stopMonitoring;
    },
    async closeServer() {
      await stopDev?.();
    },
    async closePreviewServer() {
      await stopPreview?.();
    },
  };
}

export default defineConfig({
  resolve: { tsconfigPaths: true },
  plugins: [tailwindcss(), tanstackStart(), viteReact(), monitoringShutdown()],
});
