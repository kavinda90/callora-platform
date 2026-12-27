/**
 * CAL-097: the one parser. A number it allows us to call is exactly the number
 * the code before it dialled.
 */
import { describe, expect, it } from "vitest";
import {
  oldPhoneForms,
  optOutDigits,
  phoneKey,
  parsePhone,
  phonesToBlock,
  PHONE_PROBLEMS,
  type ParsedPhone,
  type ReadPhone,
} from "../shared/src/phone";

const read = (e164: string, callable: boolean) => ({ e164, callable });
const of = (p: ParsedPhone) => ("problem" in p ? p.problem : read(p.e164, p.callable));

describe("parsePhone", () => {
  it.each([
    "4155550101", "(415) 555-0101", "415.555.0101", "1-415-555-0101", "+1 415 555 0101",
    "(+1) 415 555 0101",
    "  415-555-0101  ", "\u202a+1 415 555 0101\u202c", "415\u2013555\u20130101", "415\u00a0555\u00a00101",
  ])("may call %j", (typed) => {
    expect(of(parsePhone(typed))).toEqual(read("+14155550101", true));
  });

  it.each([
    ["+44 20 7946 0958", "+442079460958"],
    ["+65 8823 0000", "+6588230000"],
    ["+39 06 698 12345", "+390669812345"],
    ["+4155550101", "+4155550101"],
  ])("may call %s as typed", (typed, e164) => {
    expect(of(parsePhone(typed))).toEqual(read(e164, true));
  });

  it.each([
    ["0014155550101", "+14155550101"],
    // Perhaps a Singapore number without its "+".
    ["65 9876 5432", "+16598765432"],
    ["6562345678", "+16562345678"],
    ["+0014155550101", "+14155550101"],
    ["011 44 20 7946 0958", "+442079460958"],
    ["00442079460958", "+442079460958"],
    ["+1 415 555 0101 ext 5", "+14155550101"],
    ["+1 415 555 0101 x5", "+14155550101"],
    ["415-555-0101 #5", "+14155550101"],
    ["+14155550101;ext=5", "+14155550101"],
    ["+1 415 555 0101, ext. 12", "+14155550101"],
    ["+1 415 555 0101 extension 5", "+14155550101"],
    ["+44 (0)20 7946 0958", "+442079460958"],
    ["+4402079460958", "+442079460958"],
    ["+61 (04) 1234 5678", "+61412345678"],
    ["\uff14\uff11\uff15\uff15\uff15\uff15\uff10\uff11\uff10\uff11", "+14155550101"],
    ["415555\uff10\uff11\uff10\uff11", "+14155550101"],
    ["+14155550101 x\uff15", "+14155550101"],
  ])("blocks but does not call %j", (typed, e164) => {
    expect(of(parsePhone(typed))).toEqual(read(e164, false));
  });

  it.each([
    ["020 7946 0958", "no_country_code"],
    ["8823 0000", "no_country_code"],
    ["41555501015", "no_country_code"],
    ["0114 496 0000", "no_country_code"],
    ["115-555-0101", "no_country_code"],
    ["415-055-0101", "no_country_code"],
    ["+0 415 555 0101", "no_country_code"],
    ["+1415555", "wrong_length"],
    ["+141555501015", "wrong_length"],
    ["+1 (0)415 555 0101", "wrong_length"],
    ["+1 115 555 0101", "wrong_length"],
    ["+44 20 794", "wrong_length"],
    ["+44 1234 5678 9012 345", "wrong_length"],
    ["415-555-0101 mobile", "not_a_number"],
    ["4.155550101E9", "not_a_number"],
    ["anonymous", "not_a_number"],
    ["++14155550101", "not_a_number"],
    ["x5", "not_a_number"],
    ["", "empty"],
    ["   ", "empty"],
  ])("refuses %j: %s", (typed, problem) => {
    expect(of(parsePhone(typed))).toBe(problem);
  });

  it("refuses two numbers in one field", () => {
    expect(parsePhone("415-555-0101 / 415-555-0102")).toHaveProperty("problem");
  });

  it.each([
    [null, "empty"], [undefined, "empty"], [4155550101, "not_a_number"], [{}, "not_a_number"],
    [["4155550101"], "not_a_number"], [true, "not_a_number"],
  ])("takes something that isn't text: %j", (value, problem) => {
    expect(parsePhone(value)).toEqual({ problem });
  });

  it("refuses more than 64 characters", () => {
    expect(of(parsePhone("4155550101".padEnd(64, " ")))).toEqual(read("+14155550101", true));
    expect(parsePhone("4155550101".padEnd(65, " "))).toEqual({ problem: "not_a_number" });
  });

  it("has a text for every problem", () => {
    for (const problem of ["empty", "not_a_number", "no_country_code", "wrong_length"] as const) {
      expect(PHONE_PROBLEMS[problem].length).toBeGreaterThan(10);
    }
  });

  it("gives the national part, and all digits to compare when that is short", () => {
    const uk = parsePhone("+44 20 7946 0958") as ReadPhone;
    expect(uk.national).toBe("2079460958");
    expect(optOutDigits(uk)).toBe("2079460958");
    const short = parsePhone("+298 123456") as ReadPhone;
    expect(short.national).toBe("123456");
    expect(optOutDigits(short)).toBe("298123456");
  });
});

describe("phoneKey (CAL-198)", () => {
  it("is the same for one number and differs between numbers", () => {
    const same = ["4155550101", "+1 415-555-0101", "(415) 555.0101", "14155550101", "+1 415 555 0101 ext 5"];
    expect(new Set(same.map(phoneKey))).toEqual(new Set(["+14155550101"]));
    expect(phoneKey("+44 20 7946 0958")).not.toBe(phoneKey("+44 20 7946 0959"));
  });
  it("is the text itself when it can't be read", () => expect(phoneKey("call me")).toBe("call me"));
});

describe("oldPhoneForms", () => {
  it("lists what older code can have stored", () => {
    expect(oldPhoneForms(parsePhone("+44 20 7946 0958") as ReadPhone).sort()).toEqual(
      [
        "+442079460958", "442079460958", "00442079460958", "+00442079460958", "011442079460958",
        "+4402079460958", "4402079460958", "004402079460958", "+004402079460958", "0114402079460958",
        "02079460958", "2079460958",
      ].sort()
    );
    const us = oldPhoneForms(parsePhone("4155550101") as ReadPhone);
    expect(us).toContain("+4155550101");
    expect(us).toContain("+14155550101");
    expect(us).toHaveLength(12);
  });
});

// The old code kept the digits of any text, so all of these blocked before CAL-097.
describe("phonesToBlock", () => {
  const numbers = (raw: unknown) => {
    const read = phonesToBlock(raw);
    return "phones" in read ? read.phones.map((p) => p.e164) : read.problem;
  };

  it.each([
    "4155550101 (cell)", "tel:+14155550101", "'4155550101", "415-555-0101 mobile", "4155550101\u200b",
    "Jane: 415 555 0101", "+1 415 555 0101 ext 5", "+14155550101\u00b2", `${"Jane ".repeat(20)}4155550101`,
    "\uff14155550101 mobile",
  ])("reads %j", (typed) => {
    expect(numbers(typed)).toEqual(["+14155550101"]);
  });

  it("keeps both readings where the old one was another number", () => {
    for (const typed of ["65 9876 5432", "65 9876 5432 ext 5", "\uff16\uff15 9876 5432"]) {
      expect(numbers(typed)).toEqual(expect.arrayContaining(["+16598765432", "+6598765432"]));
    }
    expect(numbers("+442079460958\u00b2")).toEqual(["+4420794609582", "+442079460958"]);
  });

  it.each(["", "anonymous", "415-555-0101 / 415-555-0102", "020 7946 0958", null, 4155550101])("still refuses %j", (typed) => {
    expect(phonesToBlock(typed)).toEqual(parsePhone(typed));
    expect(phonesToBlock(typed)).toHaveProperty("problem");
  });

  it("is quick on hostile text", () => {
    const from = performance.now();
    phonesToBlock("a" + "\u0316\u0301".repeat(2_000_000));
    expect(performance.now() - from).toBeLessThan(1_000);
  });

  it("never misses a number that older code would have blocked", () => {
    const parts = ["4155550101", "+14155550101", "+442079460958", "+", "1", "0", "5", " ", "x", "#", "ext", "(", "/", "\u00b2", "\uff15", "a", "\u200b"];
    let seed = 97;
    const next = (n: number) => (seed = (seed * 48271) % 2147483647) % n;
    let read = 0;
    for (let i = 0; i < 100_000; i++) {
      const typed = Array.from({ length: 1 + next(5) }, () => parts[next(parts.length)]).join("");
      const old = parsePhone(formerDial(typed));
      if ("problem" in old || !old.callable) continue;
      read++;
      expect(numbers(typed)).toContain(old.e164);
    }
    expect(read).toBeGreaterThan(10_000);
  });
});

describe("found by qa (CAL-097)", () => {
  // Before CAL-093 a spoken opt-out saved the lead's text as it was, and the
  // campaign import stores a North American number as its ten digits.
  it("finds a platform entry stored as the ten digits of the import", () => {
    expect(oldPhoneForms(parsePhone("+1 415 555 0101") as ReadPhone)).toContain("4155550101");
  });

  // Since 30 November 2024 every Benin number starts 01, from abroad too. From
  // memory, not checked against the ITU notice.
  it("keeps the zero of a Benin number", () => {
    expect(of(parsePhone("+229 01 97 12 34 56"))).toEqual(read("+2290197123456", true));
  });
});

// Frozen copies of what was dialled, and what the campaign import stored, before CAL-097.
function formerDial(raw: string): string {
  let p = raw.replace(/[^0-9+]/g, "");
  if (!p.startsWith("+")) {
    if (p.length === 10) p = "+1" + p;
    else if (p.length === 11 && p.startsWith("1")) p = "+" + p;
  }
  return p;
}
function formerImport(raw: string): string {
  let digits = raw.replace(/[^\d+]/g, "");
  if (digits.startsWith("+1")) digits = digits.slice(2);
  else if (digits.startsWith("1") && digits.length === 11) digits = digits.slice(1);
  return digits;
}

describe("nothing new can be called", () => {
  it("every callable number is the one that was dialled, over random text", () => {
    let seed = 97;
    const random = (n: number) => {
      // mulberry32
      seed = (seed + 0x6d2b79f5) | 0;
      let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return Math.floor((((t ^ (t >>> 14)) >>> 0) / 4294967296) * n);
    };
    const pick = (from: string[]) => from[random(from.length)];
    const starts = ["", "", "", "+", "+1", "1", "00", "+00", "011", "+44", "+39", "+61", "(", "\uff0b"];
    const pieces = [
      "0", "1", "2", "4", "5", "9", "415", "555", "0101", "20", "7946",
      " ", " ", "-", "-", ".", "(", ")", "(0)", "/", "+",
      " ext 5", "x5", "#", ";ext=", "a", "E", "\u200e", "\uff14", "\u00b9", "\u2460", "\u2013", "\n",
    ];
    let callable = 0;
    for (let i = 0; i < 200_000; i++) {
      let text = pick(starts);
      for (let j = random(9); j >= 0; j--) text += pick(pieces);
      const parsed = parsePhone(text);
      if ("problem" in parsed) continue;
      // What was read can be read again, as the same number.
      const again = parsePhone(parsed.e164) as ReadPhone;
      if (again.e164 !== parsed.e164 || !again.callable) throw new Error(`not stable: ${JSON.stringify(text)}`);
      if (!parsed.callable) continue;
      callable++;
      if (formerDial(text) !== parsed.e164 || formerDial(formerImport(text)) !== parsed.e164) {
        throw new Error(`dials differently: ${JSON.stringify(text)}`);
      }
      const stored = parsePhone(formerImport(text));
      if (!("callable" in stored) || !stored.callable || stored.e164 !== parsed.e164) {
        throw new Error(`the imported text reads differently: ${JSON.stringify(text)}`);
      }
    }
    expect(callable).toBeGreaterThan(1_500);
  }, 60_000);
});
