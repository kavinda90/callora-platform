// CAL-097: for tests that replace @callora/shared with their own object, which
// must hold the REAL phone parser, Blacklist comparison and list pages, never fakes.
import { vi } from "vitest";

export async function realPhone(): Promise<object> {
  const phone = await vi.importActual<object>("../../../../../shared/src/phone");
  const blacklist = await vi.importActual<object>("../../../../../shared/src/blacklist");
  const hours = await vi.importActual<object>("../../../../../shared/src/callWindow");
  const countries = await vi.importActual<object>("../../../../../shared/src/callCountries");
  const page = await vi.importActual<object>("../../../../../shared/src/page");
  // The stand-in first: it holds the real helpers for errors.
  const stub = await vi.importActual<object>("@callora/shared");
  return { ...stub, ...phone, ...blacklist, ...hours, ...countries, ...page };
}
