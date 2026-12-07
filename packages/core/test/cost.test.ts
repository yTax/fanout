import { describe, expect, test } from "bun:test";
import { ZERO_TOKENS } from "@fanout/shared";
import { formatUsd, priceTokens, sumTokens } from "../src/cost.ts";

describe("priceTokens", () => {
  test("charges input tokens at the input price", () => {
    expect(
      priceTokens(
        { input: 1_000_000, output: 0, reasoning: 0, cacheRead: 0, cacheWrite: 0 },
        { inputPerMTok: 0.15, outputPerMTok: 0.6 },
      ),
    ).toBe(0.15);
  });

  test("charges output tokens at the output price", () => {
    expect(
      priceTokens(
        { input: 0, output: 1_000_000, reasoning: 0, cacheRead: 0, cacheWrite: 0 },
        { inputPerMTok: 0.15, outputPerMTok: 0.6 },
      ),
    ).toBe(0.6);
  });

  test("prices reasoning tokens as output tokens", () => {
    expect(
      priceTokens(
        { input: 0, output: 0, reasoning: 500_000, cacheRead: 0, cacheWrite: 0 },
        { inputPerMTok: 100, outputPerMTok: 0.6 },
      ),
    ).toBe(0.3);
  });

  test("charges cache reads at the cache read price when set", () => {
    expect(
      priceTokens(
        { input: 0, output: 0, reasoning: 0, cacheRead: 1_000_000, cacheWrite: 0 },
        { inputPerMTok: 100, outputPerMTok: 100, cacheReadPerMTok: 0.03 },
      ),
    ).toBe(0.03);
  });

  test("falls back to the input price for cache reads that are null or undefined", () => {
    const pricing = { inputPerMTok: 0.15, outputPerMTok: 0.6 };
    const tokens = { input: 0, output: 0, reasoning: 0, cacheRead: 1_000_000, cacheWrite: 0 };
    expect(priceTokens(tokens, { ...pricing, cacheReadPerMTok: null })).toBe(0.15);
    expect(priceTokens(tokens, { ...pricing, cacheReadPerMTok: undefined })).toBe(0.15);
  });

  test("charges cache writes at the cache write price when set", () => {
    expect(
      priceTokens(
        { input: 0, output: 0, reasoning: 0, cacheRead: 0, cacheWrite: 1_000_000 },
        { inputPerMTok: 100, outputPerMTok: 100, cacheWritePerMTok: 0.3 },
      ),
    ).toBe(0.3);
  });

  test("falls back to the input price for cache writes that are null or undefined", () => {
    const pricing = { inputPerMTok: 0.15, outputPerMTok: 0.6 };
    const tokens = { input: 0, output: 0, reasoning: 0, cacheRead: 0, cacheWrite: 1_000_000 };
    expect(priceTokens(tokens, { ...pricing, cacheWritePerMTok: null })).toBe(0.15);
    expect(priceTokens(tokens, { ...pricing, cacheWritePerMTok: undefined })).toBe(0.15);
  });

  test("sums every bucket and does not round", () => {
    expect(
      priceTokens(
        { input: 1_000, output: 2_000, reasoning: 3_000, cacheRead: 4_000, cacheWrite: 5_000 },
        {
          inputPerMTok: 1,
          outputPerMTok: 2,
          cacheReadPerMTok: 3,
          cacheWritePerMTok: 4,
        },
      ),
    ).toBe((1_000 * 1 + (2_000 + 3_000) * 2 + 4_000 * 3 + 5_000 * 4) / 1_000_000);
  });

  test("returns zero for zero usage", () => {
    expect(priceTokens(ZERO_TOKENS, { inputPerMTok: 0.15, outputPerMTok: 0.6 })).toBe(0);
  });
});

describe("sumTokens", () => {
  test("adds every field across the list", () => {
    expect(
      sumTokens([
        { input: 1, output: 2, reasoning: 3, cacheRead: 4, cacheWrite: 5 },
        { input: 10, output: 20, reasoning: 30, cacheRead: 40, cacheWrite: 50 },
      ]),
    ).toEqual({ input: 11, output: 22, reasoning: 33, cacheRead: 44, cacheWrite: 55 });
  });

  test("returns all zeros for an empty list", () => {
    expect(sumTokens([])).toEqual(ZERO_TOKENS);
  });
});

describe("formatUsd", () => {
  test("formats zero as $0.00", () => {
    expect(formatUsd(0)).toBe("$0.00");
  });

  test("uses four decimals below one dollar", () => {
    expect(formatUsd(0.00123)).toBe("$0.0012");
    expect(formatUsd(0.5)).toBe("$0.5000");
  });

  test("uses two decimals from one dollar up", () => {
    expect(formatUsd(1)).toBe("$1.00");
    expect(formatUsd(12.345)).toBe("$12.35");
  });
});
