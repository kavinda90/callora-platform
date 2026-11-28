import "dotenv/config";
import { startOtel } from "@callora/shared";
if (process.env.NODE_ENV !== "test") startOtel({ serviceName: "platform-service" });

import { createApp } from "./app.js";

const app = createApp();
const PORT = Number(process.env.PORT) || 4007;
const SERVICE = "platform-service";

// CAL-019: refuse to start without the JWT signing secrets. There is no fallback,
// so a misconfigured container fails at deploy time instead of rejecting every request.
for (const key of ["PLATFORM_JWT_SECRET"]) {
  if (!process.env[key]) {
    console.error(`[Callora] FATAL: ${key} is not set. Refusing to start.`);
    process.exit(1);
  }
}

app.listen(PORT, () => {
  console.log(`[Callora] ${SERVICE} listening on port ${PORT}`);
});
