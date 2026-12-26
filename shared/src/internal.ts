/**
 * Headers for a JSON request to another service's `/internal` routes. Read on
 * every call. In the io bundle, calling-service's check of the token covers every
 * `/internal` route, so a request without it is refused once the token is set.
 */
export function internalHeaders(): Record<string, string> {
  const token = process.env.INTERNAL_SERVICE_TOKEN;
  return { "Content-Type": "application/json", ...(token ? { "x-internal-token": token } : {}) };
}
