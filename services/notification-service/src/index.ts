import "dotenv/config";
import { startOtel } from "./observability.js";
startOtel("notification-service");

import { createApp } from "./app.js";
import { reportError } from "@callora/shared";

const app = createApp();
const PORT = Number(process.env.PORT) || 4008;
const SERVICE = "notification-service";

// CAL-019: refuse to start without the JWT signing secrets. There is no fallback,
// so a misconfigured container fails at deploy time instead of rejecting every request.
for (const key of ["NEXTAUTH_SECRET"]) {
  if (!process.env[key]) {
    console.error(`[Callora] FATAL: ${key} is not set. Refusing to start.`);
    process.exit(1);
  }
}

app.listen(PORT, () => console.log(`[Callora] ${SERVICE} listening on port ${PORT}`));

if (process.env.NODE_ENV !== "test") {
  import("./workers/index.js").catch((err) =>
    reportError("startup", "notification-service", err)
  );
}
