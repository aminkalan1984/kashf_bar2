import { serve } from "srvx/node";
import { staticMiddleware } from "srvx/static";
import app, { startMonitoring } from "../dist/server/server.js";

// The standalone server uses durable storage even without a PostgreSQL service.
if (!process.env.DATABASE_URL && !process.env.PGLITE_DIR) {
  process.env.PGLITE_DIR = ".pglite";
}
const stop = await startMonitoring();
const server = serve({
  hostname: process.env.HOST || "127.0.0.1",
  port: Number(process.env.PORT || 3000),
  middleware: [staticMiddleware({ dir: "dist/client" })],
  fetch: (request) => app.fetch(request),
  gracefulShutdown: false,
});

async function shutdown() {
  await server.close();
  await stop();
  process.exit(0);
}
process.once("SIGINT", shutdown);
process.once("SIGTERM", shutdown);
