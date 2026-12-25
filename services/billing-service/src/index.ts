import "dotenv/config";
import { startOtel, reportError } from "@callora/shared";
if (process.env.NODE_ENV !== "test") startOtel({ serviceName: "billing-service" });

import { createApp } from "./app.js";

const app = createApp();
const PORT = Number(process.env.PORT) || 4006;
const SERVICE = "billing-service";

if (process.env.NODE_ENV !== "test") {
  import("./workers/index.js").catch((err) =>
    reportError("startup", "billing-service", err)
  );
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
