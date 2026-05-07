/**
 * Free lead enrichment — Wave F1.
 *
 * Pulls cheap public context for a Lead:
 *   1. Website meta (title, description, og:* tags) — best-effort fetch
 *      with 8s timeout and a 250 KB cap.
 *   2. Industry inference from `Lead.notes` / Places `types` if present in
 *      the existing notes blob.
 *   3. Recent-news placeholder (Wave F2 will hook a real source).
 *
 * Returns a single JSON blob persisted to `Lead.enrichmentJson`. Schema
 * stays loose so we can extend without a migration.
 *
 * NO paid APIs. NO LinkedIn scraping (TOS landmine). The Gemini scorer
 * (lib/leadScorer.ts) consumes whatever fields are present.
 */

import { logger } from "@callora/shared";

const FETCH_TIMEOUT_MS = 8_000;
const MAX_BYTES = 250 * 1024;

export interface Enrichment {
  website?: {
    url: string;
    title?: string;
    description?: string;
    ogImage?: string;
    keywords?: string[];
  };
  industry?: string;
  reviewSummary?: { rating?: number; count?: number };
  recentNews?: string;
  enrichedAt: string;
}

function extractMeta(html: string): {
  title?: string;
  description?: string;
  ogImage?: string;
  keywords?: string[];
} {
  const title = html.match(/<title[^>]*>([^<]+)<\/title>/i)?.[1]?.trim();
  const description =
    html
      .match(/<meta[^>]+name=["']description["'][^>]+content=["']([^"']+)["']/i)?.[1]
      ?.trim() ??
    html
      .match(/<meta[^>]+content=["']([^"']+)["'][^>]+name=["']description["']/i)?.[1]
      ?.trim();
  const ogImage = html
    .match(/<meta[^>]+property=["']og:image["'][^>]+content=["']([^"']+)["']/i)?.[1]
    ?.trim();
  const keywordsRaw = html
    .match(/<meta[^>]+name=["']keywords["'][^>]+content=["']([^"']+)["']/i)?.[1]
    ?.trim();
  const keywords = keywordsRaw
    ? keywordsRaw.split(",").map((s) => s.trim()).filter(Boolean).slice(0, 10)
    : undefined;
  return {
    title: title?.slice(0, 200),
    description: description?.slice(0, 500),
    ogImage: ogImage?.slice(0, 500),
    keywords,
  };
}

async function fetchWebsiteMeta(
  url: string,
): Promise<Enrichment["website"] | undefined> {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), FETCH_TIMEOUT_MS);
  try {
    const res = await fetch(url, {
      signal: ctrl.signal,
      headers: {
        "User-Agent":
          "Mozilla/5.0 (compatible; CalloraBot/1.0; +https://callora.com/bot)",
        Accept: "text/html",
      },
      redirect: "follow",
    });
    if (!res.ok) return undefined;
    const reader = res.body?.getReader();
    if (!reader) return undefined;
    const chunks: Uint8Array[] = [];
    let total = 0;
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      total += value.length;
      if (total > MAX_BYTES) break;
      chunks.push(value);
    }
    const html = new TextDecoder("utf-8", { fatal: false }).decode(
      Buffer.concat(chunks.map((c) => Buffer.from(c))),
    );
    return { url, ...extractMeta(html) };
  } catch (err) {
    logger.info(
      { url, err: (err as Error).message },
      "[enrichment] website fetch failed (non-fatal)",
    );
    return undefined;
  } finally {
    clearTimeout(timer);
  }
}

function inferIndustry(text: string | null | undefined): string | undefined {
  if (!text) return undefined;
  const t = text.toLowerCase();
  // Coarse buckets — the scorer uses this as a hint, not a hard label.
  const buckets: Array<[string, RegExp]> = [
    ["HVAC", /\b(hvac|heating|cooling|air conditioning|furnace)\b/],
    ["Plumbing", /\b(plumb(er|ing)|drain|water heater)\b/],
    ["Roofing", /\b(roof(ing|er)|gutter|shingle)\b/],
    ["Electrical", /\b(electric(ian|al)|wiring)\b/],
    ["Restaurant", /\b(restaurant|cafe|diner|bistro|catering)\b/],
    ["Auto", /\b(auto( body)?|mechanic|tire|dealership)\b/],
    ["Real Estate", /\b(real estate|realtor|brokerage|property management)\b/],
    ["Healthcare", /\b(dentist|chiropract|clinic|medical|orthodontic|veterinarian)\b/],
    ["Legal", /\b(attorney|law firm|legal services|paralegal)\b/],
    ["Fitness", /\b(gym|crossfit|yoga|fitness|pilates)\b/],
    ["Home Services", /\b(landscap|lawn care|pest control|cleaning service|painter)\b/],
  ];
  for (const [name, re] of buckets) {
    if (re.test(t)) return name;
  }
  return undefined;
}

export async function enrichLead(input: {
  businessName: string;
  notes?: string | null;
  address?: string | null;
}): Promise<Enrichment> {
  const out: Enrichment = { enrichedAt: new Date().toISOString() };

  // Try to find a website URL inside `notes`. The Places ingest already
  // stuffs the website (when present) into the notes blob.
  const urlMatch = (input.notes || "").match(/https?:\/\/[^\s)>"']+/);
  if (urlMatch) {
    out.website = await fetchWebsiteMeta(urlMatch[0]);
  }

  // Rating / review-count parse from notes (Places: "★4.7 (218 reviews)").
  const ratingMatch = (input.notes || "").match(/(\d\.\d)\s*(?:★|stars?)/i);
  const countMatch = (input.notes || "").match(/(\d{1,5})\s*reviews?/i);
  if (ratingMatch || countMatch) {
    out.reviewSummary = {
      rating: ratingMatch ? Number(ratingMatch[1]) : undefined,
      count: countMatch ? Number(countMatch[1]) : undefined,
    };
  }

  // Industry inference combines notes + scraped meta.
  out.industry = inferIndustry(
    [input.notes, out.website?.title, out.website?.description, out.website?.keywords?.join(" ")]
      .filter(Boolean)
      .join(" "),
  );

  return out;
}
