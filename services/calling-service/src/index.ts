import "dotenv/config";
import { startOtel } from "@callora/shared";
if (process.env.NODE_ENV !== "test") startOtel({ serviceName: "calling-service" });

import "./lib/env.js"; // boot-time env validation, fails loud on missing vars
import { createApp } from "./app.js";
import {
  startNumbersWorker,
  scheduleWeeklyPoolRotation,
  scheduleDailyReputationScan,
} from "./workers/numbersWorker.js";

const app = createApp();
const PORT = Number(process.env.PORT) || 4004;
const SERVICE = "calling-service";

if (process.env.NODE_ENV !== "test") {
  startNumbersWorker();
  scheduleWeeklyPoolRotation().catch((err) => {
    console.error(
      `[${SERVICE}] failed to schedule weekly pool rotation:`,
      err?.message
    );
  });
  scheduleDailyReputationScan().catch((err) => {
    console.error(
      `[${SERVICE}] failed to schedule daily reputation scan:`,
      err?.message
    );
  });
}

// CAL-019: refuse to start without the JWT signing secrets. There is no fallback,
// so a misconfigured container fails at deploy time instead of rejecting every request.
for (const key of ["NEXTAUTH_SECRET"]) {
  if (!process.env[key]) {
    console.error(`[Callora] FATAL: ${key} is not set. Refusing to start.`);
    process.exit(1);
  }
}

app.listen(PORT, () => {
  console.log(`[Callora] ${SERVICE} listening on port ${PORT}`);
});
