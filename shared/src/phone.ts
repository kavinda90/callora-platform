/**
 * CAL-097: the one place that decides how a phone number is read. Pure, no I/O.
 *
 * `e164` is what an opt-out blocks. `callable` is true only when nothing had to
 * be interpreted. Everything that dials needs `callable`; everything that
 * blocks needs only `e164`.
 */

export type PhoneProblem = "empty" | "not_a_number" | "no_country_code" | "wrong_length";

export type ReadPhone = {
  e164: string;
  /** The number after its country code. */
  national: string;
  callable: boolean;
};

export type ParsedPhone = ReadPhone | { problem: PhoneProblem };

/** What to tell the person who typed the number. */
export const PHONE_PROBLEMS: Record<PhoneProblem, string> = {
  empty: "No phone number was entered.",
  not_a_number: "This is not a phone number. Enter one number, using only digits, spaces, dashes, dots or brackets.",
  no_country_code:
    "Add + and the country code, for example +44 20 7946 0958. Only US and Canadian numbers can be written without it.",
  wrong_length: "The number has too few or too many digits, or an area code that doesn't exist.",
};

/** For a number that can be read, but not called as it was written. */
export const PHONE_NOT_CALLABLE =
  "This number can't be called as written. Write it as + and the country code, " +
  "without an extension, a 00 or 011 prefix or (0), for example +44 20 7946 0958.";

const MAX_LENGTH = 64;
const DIRECTION_MARKS = /[\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/g;
const EXTENSION = /[\s,;]*(?:ext(?:ension|n)?\.?|x|#)\s*[=:.]?\s*\d+$/i;
const ALLOWED = /^\(?\+?[\d\s()./\u2010-\u2015\u2212-]*$/;
/** Area code and exchange start with 2 to 9. */
const NORTH_AMERICAN = /^[2-9]\d{2}[2-9]\d{6}$/;
/** A Singapore number typed without its "+" looks like one in Alabama or Florida. */
const SINGAPORE_WITHOUT_PLUS = /^65[3689]\d{7}$/;
const TWO_DIGIT_CODES = new Set(
  "20 27 30 31 32 33 34 36 39 40 41 43 44 45 46 47 48 49 51 52 53 54 55 56 57 58 60 61 62 63 64 65 66 81 82 84 86 90 91 92 93 94 95 98".split(" ")
);
/** Here a zero after the country code belongs to the number. */
const ZERO_BELONGS = new Set(["39", "378", "379", "225", "229", "242"]);

function countryCodeOf(digits: string): string {
  if (digits[0] === "1" || digits[0] === "7") return digits[0];
  const two = digits.slice(0, 2);
  return TWO_DIGIT_CODES.has(two) ? two : digits.slice(0, 3);
}

/**
 * What was dialled for this text before CAL-097. A number is only callable if
 * the parser reads it the same, so that nothing new can be called.
 */
function formerlyDialled(raw: string): string {
  const p = raw.replace(/[^0-9+]/g, "");
  if (p.startsWith("+")) return p;
  if (p.length === 10) return "+1" + p;
  if (p.length === 11 && p.startsWith("1")) return "+" + p;
  return p;
}

export function parsePhone(raw: unknown): ParsedPhone {
  if (raw === null || raw === undefined) return { problem: "empty" };
  if (typeof raw !== "string" || raw.length > MAX_LENGTH) return { problem: "not_a_number" };

  let text = raw.normalize("NFKC").replace(DIRECTION_MARKS, "").trim();
  if (!text) return { problem: "empty" };
  const extension = EXTENSION.test(text);
  if (extension) text = text.replace(EXTENSION, "").trim();
  if (!ALLOWED.test(text)) return { problem: "not_a_number" };

  let digits = text.replace(/\D/g, "");
  if (!digits) return { problem: "not_a_number" };

  // `011` needs 10 digits after it, because `0114 ...` is also a UK area code.
  const prefix = digits.startsWith("00") ? 2 : digits.startsWith("011") && digits.length >= 13 ? 3 : 0;
  digits = digits.slice(prefix);

  let countryCode: string;
  let national: string;
  let zeroDropped = false;
  let ambiguous = false;
  if (!/^\(?\+/.test(text) && !prefix) {
    ambiguous = SINGAPORE_WITHOUT_PLUS.test(digits);
    national = digits.length === 11 && digits.startsWith("1") ? digits.slice(1) : digits;
    if (!NORTH_AMERICAN.test(national)) return { problem: "no_country_code" };
    countryCode = "1";
  } else {
    if (!digits || digits.startsWith("0")) return { problem: "no_country_code" };
    countryCode = countryCodeOf(digits);
    national = digits.slice(countryCode.length);
    if (countryCode === "1") {
      if (!NORTH_AMERICAN.test(national)) return { problem: "wrong_length" };
    } else {
      if (national.startsWith("0") && !ZERO_BELONGS.has(countryCode)) {
        national = national.replace(/^0+/, "");
        zeroDropped = true;
      }
      const length = countryCode.length + national.length;
      if (!national || length < 8 || length > 15) return { problem: "wrong_length" };
    }
  }

  const e164 = `+${countryCode}${national}`;
  const callable = !extension && !prefix && !zeroDropped && !ambiguous && formerlyDialled(raw) === e164;
  return { e164, national, callable };
}

/**
 * For an opt-out only, never to dial: every number the text can mean. Text around
 * a number doesn't matter ("415-555-0101 mobile"), and where older code, which
 * kept only the digits, read another number than `parsePhone`, both count.
 */
export function phonesToBlock(raw: unknown): { phones: ReadPhone[] } | { problem: PhoneProblem } {
  const parsed = parsePhone(raw);
  if (typeof raw !== "string") return "problem" in parsed ? parsed : { phones: [parsed] };
  const digitsOf = (text: string) => parsePhone(text.replace(/[^0-9+]/g, ""));
  const phones: ReadPhone[] = [];
  const add = (p: ParsedPhone) => {
    if (!("problem" in p) && !phones.some((q) => q.e164 === p.e164)) phones.push(p);
  };
  add(parsed);
  add(digitsOf(raw));
  const plain = raw.slice(0, 256).normalize("NFKC").trim().replace(EXTENSION, "");
  const bare = plain.replace(/\D/g, "");
  if (!plain.includes("+") && SINGAPORE_WITHOUT_PLUS.test(bare)) add(parsePhone(`+${bare}`));
  // Full-width digits. The cut is for normalize(), which is slow on some long text.
  if (!phones.length) add(digitsOf(raw.slice(0, 256).normalize("NFKC")));
  return phones.length ? { phones } : (parsed as { problem: PhoneProblem });
}

/**
 * The digits an opt-out stored as text must contain to match this number: the
 * national part, or all digits if that is too short to tell numbers apart.
 */
export function optOutDigits(phone: ReadPhone): string {
  return phone.national.length < 7 ? phone.e164.slice(1) : phone.national;
}

/** The number with the zero some people leave in it: "+49 (0)30 1234". */
export function withTrunkZero(phone: ReadPhone): string {
  return `${phone.e164.slice(1, phone.e164.length - phone.national.length)}0${phone.national}`;
}

/**
 * Every form in which code before CAL-097 can have stored or hashed this number
 * on a do-not-call list.
 */
export function oldPhoneForms(phone: ReadPhone): string[] {
  const countryCode = phone.e164.slice(1, phone.e164.length - phone.national.length);
  const bodies = [countryCode + phone.national, `${countryCode}0${phone.national}`];
  const forms = ["+", "", "00", "+00", "011"].flatMap((start) => bodies.map((body) => start + body));
  // Ten bare digits: how the campaign import stores a lead, copied to the platform list as it was.
  if (countryCode === "1") forms.push(`+${phone.national}`, phone.national);
  // Typed as people write it at home. Seven digits or more, as in `optOutDigits`.
  else if (phone.national.length >= 7) forms.push(`0${phone.national}`, phone.national);
  return forms;
}

/** Equal for two texts that are read as the same number, however they are written. */
export function phoneKey(raw: string): string {
  const parsed = parsePhone(raw);
  return "problem" in parsed ? raw : parsed.e164;
}
