import "dotenv/config";
import { requireSigningSecrets } from "@callora/shared";
import { createApp } from "./app.js";

const app = createApp();
const PORT = Number(process.env.PORT) || 4007;
const SERVICE = "platform-service";

requireSigningSecrets(["PLATFORM_JWT_SECRET"]);

app.listen(PORT, () => {
  console.log(`[Callora] ${SERVICE} listening on port ${PORT}`);
});
