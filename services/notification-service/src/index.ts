import "dotenv/config";
import { startOtel } from "./observability.js";
startOtel("notification-service");

import { createApp } from "./app.js";
import { reportError, requireSigningSecrets } from "@callora/shared";

const app = createApp();
const PORT = Number(process.env.PORT) || 4008;
const SERVICE = "notification-service";

requireSigningSecrets(["NEXTAUTH_SECRET"], ["COLD_EMAIL_TRACK_SECRET"]);

app.listen(PORT, () => console.log(`[Callora] ${SERVICE} listening on port ${PORT}`));

if (process.env.NODE_ENV !== "test") {
  import("./workers/index.js").catch((err) =>
    reportError("startup", "notification-service", err)
  );
}
