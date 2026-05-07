/**
 * Cold-email spam linter — pre-send heuristic check on subject + HTML body.
 *
 * Returns a 0–100 score (higher = more likely flagged) plus a list of
 * specific issues. The send worker aborts when score >= ABORT_THRESHOLD;
 * the editor preview endpoint surfaces the issues for tenant feedback.
 *
 * This is a heuristic, not SpamAssassin — but the rules below catch the
 * patterns that actually move inbox-placement metrics in our experience:
 *  - spam-trigger phrases ("free money", "act now", "guarantee")
 *  - excessive ALL CAPS, exclamation, or $$$
 *  - too many links / image-only body / URL shorteners
 *  - subject too long, all caps, ending in punctuation overload
 *  - missing plain-text alternative is HANDLED OUTSIDE this linter
 */

const ABORT_THRESHOLD = 60;

const TRIGGER_PHRASES: Array<{ pattern: RegExp; weight: number; reason: string }> = [
  { pattern: /\bfree money\b/i, weight: 30, reason: 'phrase:"free money"' },
  { pattern: /\bact now\b/i, weight: 18, reason: 'phrase:"act now"' },
  { pattern: /\bclick here\b/i, weight: 12, reason: 'phrase:"click here"' },
  { pattern: /\b100% (free|guaranteed)\b/i, weight: 25, reason: "phrase:100% claim" },
  { pattern: /\bguarantee(d)?\b/i, weight: 8, reason: 'phrase:"guarantee"' },
  { pattern: /\bcongratulations\b/i, weight: 10, reason: 'phrase:"congratulations"' },
  { pattern: /\bwinner\b/i, weight: 12, reason: 'phrase:"winner"' },
  { pattern: /\blimited time\b/i, weight: 10, reason: 'phrase:"limited time"' },
  { pattern: /\bbuy now\b/i, weight: 12, reason: 'phrase:"buy now"' },
  { pattern: /\border now\b/i, weight: 12, reason: 'phrase:"order now"' },
  { pattern: /\bmake \$\d/i, weight: 25, reason: "phrase:money-promise" },
  { pattern: /\bdouble your\b/i, weight: 15, reason: 'phrase:"double your"' },
  { pattern: /\brisk[- ]free\b/i, weight: 12, reason: 'phrase:"risk-free"' },
  { pattern: /\bno (cost|obligation|fees)\b/i, weight: 10, reason: 'phrase:"no cost/obligation"' },
  { pattern: /\bcash\s+bonus\b/i, weight: 18, reason: 'phrase:"cash bonus"' },
  { pattern: /\bviagra|cialis\b/i, weight: 50, reason: "phrase:pharma" },
  { pattern: /\bcrypto|bitcoin (giveaway|opportunity)\b/i, weight: 25, reason: "phrase:crypto-bait" },
];

const SHORTENER_HOSTS = new Set([
  "bit.ly",
  "tinyurl.com",
  "t.co",
  "goo.gl",
  "ow.ly",
  "is.gd",
  "buff.ly",
  "rebrand.ly",
  "cutt.ly",
]);

export interface LintIssue {
  code: string;
  weight: number;
  message: string;
}

export interface LintResult {
  score: number;
  issues: LintIssue[];
  shouldBlock: boolean;
}

function stripHtml(html: string): string {
  return html
    .replace(/<style[\s\S]*?<\/style>/gi, "")
    .replace(/<script[\s\S]*?<\/script>/gi, "")
    .replace(/<[^>]+>/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function countMatches(re: RegExp, s: string): number {
  return (s.match(re) ?? []).length;
}

function urlsIn(html: string): string[] {
  const out: string[] = [];
  const re = /href\s*=\s*"([^"]+)"/gi;
  let m: RegExpExecArray | null;
  while ((m = re.exec(html)) !== null) out.push(m[1]);
  return out;
}

export interface LintInput {
  subject: string;
  html: string;
  /** Step 0 emails are held to a stricter standard (no tracking pixel/links allowed). */
  isFirstStep: boolean;
}

export function lintColdEmail(input: LintInput): LintResult {
  const issues: LintIssue[] = [];
  const text = stripHtml(input.html);
  const subject = input.subject || "";

  // ---- Subject ----
  if (subject.length > 78) {
    issues.push({ code: "subject_too_long", weight: 8, message: `subject ${subject.length} chars (recommend ≤ 60)` });
  }
  const subjectUpper = subject.replace(/[^A-Za-z]/g, "");
  if (subjectUpper.length > 4 && subjectUpper === subjectUpper.toUpperCase()) {
    issues.push({ code: "subject_all_caps", weight: 18, message: "subject is ALL CAPS" });
  }
  if (countMatches(/!/g, subject) >= 2) {
    issues.push({ code: "subject_exclamations", weight: 10, message: "subject has multiple !" });
  }
  if (countMatches(/\$\$\$|\$\d+\b/g, subject) > 0) {
    issues.push({ code: "subject_money", weight: 12, message: "subject mentions money explicitly" });
  }

  // ---- Body length / structure ----
  const wordCount = text ? text.split(/\s+/).length : 0;
  if (wordCount === 0) {
    issues.push({ code: "empty_body", weight: 60, message: "no readable text in body" });
  }
  if (wordCount > 350) {
    issues.push({ code: "body_long", weight: 10, message: `body ${wordCount} words (recommend ≤ 250 for cold)` });
  }
  // image-only check: HTML present but no extracted text
  if (input.html.length > 200 && wordCount < 5) {
    issues.push({
      code: "image_only",
      weight: 35,
      message: "body looks image-only (no text under <img>) — major spam signal",
    });
  }

  // ---- Trigger phrases (subject + body) ----
  const haystack = `${subject}\n${text}`;
  for (const t of TRIGGER_PHRASES) {
    if (t.pattern.test(haystack)) {
      issues.push({ code: "trigger_phrase", weight: t.weight, message: t.reason });
    }
  }

  // ---- Body ALL CAPS spans ----
  const capsSpans = text.match(/\b[A-Z]{6,}\b/g) ?? [];
  if (capsSpans.length >= 2) {
    issues.push({ code: "body_all_caps", weight: 12, message: `${capsSpans.length} ALL-CAPS spans in body` });
  }
  if (countMatches(/!/g, text) >= 4) {
    issues.push({ code: "body_exclamations", weight: 8, message: ">=4 ! in body" });
  }
  if (countMatches(/\$\$\$|\$\d{2,}\b/g, text) > 0) {
    issues.push({ code: "body_money", weight: 10, message: "body mentions explicit dollar amounts" });
  }

  // ---- Links ----
  const urls = urlsIn(input.html);
  if (urls.length > 4) {
    issues.push({ code: "too_many_links", weight: 14, message: `${urls.length} links (recommend ≤ 2 in cold)` });
  }
  if (input.isFirstStep && urls.length > 1) {
    issues.push({
      code: "first_step_links",
      weight: 10,
      message: "first-touch should ideally have at most 1 link",
    });
  }
  for (const u of urls) {
    try {
      const host = new URL(u).hostname.toLowerCase();
      if (SHORTENER_HOSTS.has(host)) {
        issues.push({
          code: "url_shortener",
          weight: 22,
          message: `link uses URL shortener (${host})`,
        });
      }
    } catch {
      /* ignore parse failure */
    }
  }

  const score = Math.min(100, issues.reduce((acc, i) => acc + i.weight, 0));
  return {
    score,
    issues,
    shouldBlock: score >= ABORT_THRESHOLD,
  };
}

export { ABORT_THRESHOLD };
