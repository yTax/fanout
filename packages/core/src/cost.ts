import { type TokenUsage, ZERO_TOKENS } from "@fanout/shared";

// Prices are in USD per million tokens. Cache reads and writes fall back to the input price
// when the provider does not bill them separately.

export interface Pricing {
  inputPerMTok: number;
  outputPerMTok: number;
  cacheReadPerMTok?: number | null;
  cacheWritePerMTok?: number | null;
}

export function priceTokens(tokens: TokenUsage, pricing: Pricing): number {
  const cacheReadPerMTok = pricing.cacheReadPerMTok ?? pricing.inputPerMTok;
  const cacheWritePerMTok = pricing.cacheWritePerMTok ?? pricing.inputPerMTok;
  const totalPerMTok =
    tokens.input * pricing.inputPerMTok +
    (tokens.output + tokens.reasoning) * pricing.outputPerMTok +
    tokens.cacheRead * cacheReadPerMTok +
    tokens.cacheWrite * cacheWritePerMTok;
  return totalPerMTok / 1_000_000;
}

export function sumTokens(list: readonly TokenUsage[]): TokenUsage {
  const total: TokenUsage = { ...ZERO_TOKENS };
  for (const tokens of list) {
    total.input += tokens.input;
    total.output += tokens.output;
    total.reasoning += tokens.reasoning;
    total.cacheRead += tokens.cacheRead;
    total.cacheWrite += tokens.cacheWrite;
  }
  return total;
}

export function formatUsd(usd: number): string {
  if (usd === 0) return "$0.00";
  if (usd < 1) return `$${usd.toFixed(4)}`;
  return `$${usd.toFixed(2)}`;
}
