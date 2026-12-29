import axios from "axios";
import { recordUsage, timeVendorCall, logger, describeVendorError, vendorFailure, WRONG_KEY } from "@callora/shared";
import { getServiceSecret } from "../config.js";
import { CircuitBreaker } from "../lib/circuitBreaker.js";

export interface Lead {
  id: string;
  name: string;
  address: string;
  phone?: string;
  rating?: number;
  userRatingCount?: number;
  types?: string[];
  openNow?: boolean;
  // Optional free-text context (e.g. editorial summary, condensed reviews)
  // surfaced to enrichment + lead-scorer downstream. May be empty.
  notes?: string;
}

/** Google bills a search, not its results, so each one counts as a full page, also if it finds nothing (CAL-261). */
export const PLACES_PER_SEARCH = 20;

interface PlaceApiResult {
  id: string;
  displayName?: { text?: string };
  formattedAddress?: string;
  internationalPhoneNumber?: string;
  rating?: number;
  userRatingCount?: number;
  types?: string[];
  currentOpeningHours?: { openNow?: boolean };
}

const BASE_URL = "https://places.googleapis.com/v1/places:searchText";

// Singleton breaker scoped to the Places vendor.
const placesBreaker = new CircuitBreaker("google-places", {
  // Google refuses this one search: that must not stop everybody's (CAL-196). A
  // wrong key of ours is no such case.
  isFailure: (err) => {
    const { status, code } = describeVendorError(err);
    return status !== 400 || code === WRONG_KEY;
  },
});

// Not kept here: getServiceSecret caches for 60 seconds, so a rotation takes effect (CAL-073).
async function loadKey(): Promise<string> {
  const key = await getServiceSecret("GOOGLE_MAPS_API_KEY");
  if (!key) {
    throw new Error("GOOGLE_MAPS_API_KEY is not configured for the platform.");
  }
  return key;
}

export class PlacesService {
  /** Throws when a search can't be made at all: no key, or the breaker is OPEN. */
  async assertAvailable(): Promise<void> {
    placesBreaker.assertAvailable();
    await loadKey();
  }

  /**
   * When `organizationId` is supplied, an answered search is recorded as
   * PLACES usage of `PLACES_PER_SEARCH`, also above the plan's limit: Google is paid for it. The caller
   * checks the limit and the spend cap first. Throws VendorUnavailableError when
   * the Places circuit breaker is OPEN.
   */
  async findLeads(query: string, organizationId?: string, maxResults = 20): Promise<Lead[]> {
    const apiKey = await loadKey();

    const response = await placesBreaker.exec(() =>
      timeVendorCall("google-places", "searchText", async () => {
      try {
        return await axios.post(
          BASE_URL,
          { textQuery: query, pageSize: maxResults },
          {
            // Shorter than the web app's 15 seconds, so that a slow search isn't
            // reported as failed, and paid for again, while it still runs.
            timeout: 10_000,
            headers: {
              "Content-Type": "application/json",
              "X-Goog-Api-Key": apiKey,
              "X-Goog-FieldMask":
                "places.displayName,places.formattedAddress,places.internationalPhoneNumber,places.rating,places.userRatingCount,places.id,places.currentOpeningHours,places.types",
            },
          }
        );
      } catch (error) {
        // Neither the log nor the thrown error may carry Google's text (CAL-092).
        logger.error({ err: describeVendorError(error) }, "[lead-service] Places API error");
        throw vendorFailure("Google Places API failed", error);
      }
      })
    );

    const places: PlaceApiResult[] = response.data?.places ?? [];
    const results: Lead[] = places.map((place) => ({
      id: place.id,
      name: place.displayName?.text ?? "",
      address: place.formattedAddress ?? "",
      phone: place.internationalPhoneNumber,
      rating: place.rating,
      userRatingCount: place.userRatingCount,
      types: place.types,
      openNow: place.currentOpeningHours?.openNow,
    }));

    if (organizationId) {
      try {
        await recordUsage(organizationId, "place", PLACES_PER_SEARCH);
      } catch (error) {
        // The results are paid for: a failed count doesn't lose them.
        logger.error(
          { organizationId, code: describeVendorError(error).code },
          "[lead-service] Places search not recorded"
        );
      }
    }

    return results;
  }
}
