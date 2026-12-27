import { LoginGuard } from "@callora/shared";

/** Shared by the login and the password reset (CAL-154). */
export const loginGuard = new LoginGuard();
