import "dotenv/config";
import { startOtel, requireSigningSecrets } from "@callora/shared";
if (process.env.NODE_ENV !== "test") startOtel({ serviceName: "platform-service" });

import { createApp } from "./app.js";

const app = createApp();
const PORT = Number(process.env.PORT) || 4007;
const SERVICE = "platform-service";

requireSigningSecrets(["PLATFORM_JWT_SECRET"]);

app.listen(PORT, () => {
  console.log(`[Callora] ${SERVICE} listening on port ${PORT}`);
});
