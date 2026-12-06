import { hostname } from "node:os";
import { startLoop } from "./loop.ts";
import { databasePool, healthy } from "./main.ts";
import { createInternalServer, createNotifier } from "./notifier.ts";
import { startSyncRelease } from "./sync-release.ts";

const token = process.env.INTERNAL_TOKEN ?? "";
// The watchdog endpoint raises alerts for every child, so a guessable token is a real risk.
if (token.length < 32) {
  console.error("INTERNAL_TOKEN is required and must be at least 32 characters");
  process.exit(2);
}
const notifierId = process.env.NOTIFIER_ID ?? hostname();
const pool = databasePool(`clms-notifier-${notifierId}`);
const syncRelease = startSyncRelease(pool, `clms-notifier-${notifierId}`);
const loop = startLoop(createNotifier({ pool, notifierId }).tick, 1000);
const server = createInternalServer({ pool, token, healthy: () => healthy(loop) }).listen(Number(process.env.PORT ?? 3400));
// PID 1 gets no default SIGTERM action, so without this docker stop waits for SIGKILL.
process.on("SIGTERM", async () => {
  server.close();
  await Promise.all([loop.stop(), syncRelease.stop()]);
  await pool.end();
});
console.log(`notifier ${notifierId} running`);
