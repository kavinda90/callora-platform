import "dotenv/config";
import { startOtel, requireSigningSecrets } from "@callora/shared";
if (process.env.NODE_ENV !== "test") startOtel({ serviceName: "auth-service" });

import { createApp } from "./app.js";

const app = createApp();
const PORT = Number(process.env.PORT) || 4001;

requireSigningSecrets(["NEXTAUTH_SECRET"]);

app.listen(PORT, () => {
  console.log(`[Callora] auth-service listening on port ${PORT}`);
});
