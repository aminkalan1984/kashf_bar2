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
      KASHF_SCHEDULER: "0",
      DATABASE_URL: process.env.KASHF_TEST_DATABASE_URL || "",
      PGLITE_DIR: mkdtempSync(join(tmpdir(), "kashf-browser-")),
      LOCAL_DB_DIR: "",
      HOST: "127.0.0.1",
      PORT: "4403",
    },
    command: "npm start",
    url: "http://127.0.0.1:4403",
    reuseExistingServer: false,
  },
});
