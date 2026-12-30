import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { defineConfig } from "@playwright/test";

export default defineConfig({
  testDir: "./tests",
  use: {
    baseURL: "http://127.0.0.1:4403",
    browserName: "chromium",
    launchOptions: {
      executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH,
    },
  },
  webServer: {
    env: {
      KASHF_SKIP_STARTUP_SYNC: "1",
      LOCAL_DB_DIR: mkdtempSync(join(tmpdir(), "kashf-browser-")),
    },
    command: "npm run preview -- --host 127.0.0.1 --port 4403 --strictPort",
    url: "http://127.0.0.1:4403",
    reuseExistingServer: false,
  },
});
