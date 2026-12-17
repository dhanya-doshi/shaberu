import { describe, expect, it } from "vitest";

import {
  digitOffset,
  formatOdometer,
  isDigit,
  splitDigits,
  splitOdometerText,
} from "./odometer";

describe("odometer formatting", () => {
  it("formats integers and fixed decimals", () => {
    expect(formatOdometer(42)).toBe("42");
    expect(formatOdometer(1, { decimals: 1 })).toBe("1.0");
    expect(formatOdometer(1.25, { decimals: 2 })).toBe("1.25");
    expect(formatOdometer(Number.NaN)).toBe("0");
  });

  it("splits every character and only digits get reels", () => {
    expect(splitOdometerText("1.0x")).toEqual(["1", ".", "0", "x"]);
    expect(splitDigits("1.0x")).toEqual(["1", "0"]);
    expect(isDigit("7")).toBe(true);
    expect(isDigit(".")).toBe(false);
  });

  it("maps each digit to a negative reel offset", () => {
    expect(digitOffset("0")).toBe(0);
    expect(digitOffset("4")).toBe(-4);
    expect(digitOffset("9")).toBe(-9);
    expect(digitOffset("x")).toBe(0);
  });
});
