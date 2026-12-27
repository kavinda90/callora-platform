import "dotenv/config";
import { startOtel, requireSigningSecrets } from "@callora/shared";
if (process.env.NODE_ENV !== "test") startOtel({ serviceName: "analytics-service" });

import { createApp } from "./app.js";

const app = createApp();
const PORT = Number(process.env.PORT) || 4009;
const SERVICE = "analytics-service";

requireSigningSecrets(["NEXTAUTH_SECRET"]);

app.listen(PORT, () =>
  console.log(`[Callora] ${SERVICE} listening on port ${PORT}`)
);
