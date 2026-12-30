export { default } from "@tanstack/react-start/server-entry";
import { openDatabase, closeDatabase } from "../db/index";
import { initialize, schedule, stopStartupSync, work } from "./server/monitor";

export async function stopMonitoring(active?: Promise<void>) {
  await Promise.all([active, stopStartupSync()]);
  await closeDatabase();
}

// One timer per process. Database leases arbitrate between server replicas.
export async function startMonitoring() {
  await openDatabase();
  await initialize();
  let nextSchedule = 0;
  let active: Promise<void> | undefined;
  async function tick() {
    if (Date.now() >= nextSchedule) {
      await schedule();
      nextSchedule = Date.now() + 5 * 60_000;
    }
    const result = await work();
    if (result.checked) console.info("monitor worker", result);
  }
  function run() {
    if (active) return;
    active = tick()
      .catch((error) => console.error("Monitoring failed", error))
      .finally(() => {
        active = undefined;
      });
  }
  let timer: ReturnType<typeof setInterval> | undefined;
  if (process.env.KASHF_SCHEDULER !== "0") {
    timer = setInterval(run, 60_000);
    run();
  }
  return async () => {
    clearInterval(timer);
    await stopMonitoring(active);
  };
}
