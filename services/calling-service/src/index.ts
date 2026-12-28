import "dotenv/config";
import { startOtel, reportError, requireSigningSecrets } from "@callora/shared";
if (process.env.NODE_ENV !== "test") startOtel({ serviceName: "calling-service" });

import "./lib/env.js"; // boot-time env validation, fails loud on missing vars
import { createApp } from "./app.js";
import {
  startNumbersWorker,
  scheduleWeeklyPoolRotation,
  scheduleDailyReputationScan,
  scheduleLeftNumbers,
} from "./workers/numbersWorker.js";
import { startLostReports } from "./workers/lostReports.js";

const app = createApp();
const PORT = Number(process.env.PORT) || 4004;
const SERVICE = "calling-service";

requireSigningSecrets(["NEXTAUTH_SECRET"]);

if (process.env.NODE_ENV !== "test") {
  startNumbersWorker();
  scheduleWeeklyPoolRotation().catch((err) => reportError("startup", SERVICE, err));
  scheduleDailyReputationScan().catch((err) => reportError("startup", SERVICE, err));
  scheduleLeftNumbers().catch((err) => reportError("startup", SERVICE, err));
  startLostReports();
}

app.listen(PORT, () => {
  console.log(`[Callora] ${SERVICE} listening on port ${PORT}`);
});
