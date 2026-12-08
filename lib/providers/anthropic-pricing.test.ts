import { describe, expect, test } from "vitest";
import { costMicrousd } from "./exact-pricing";
import { anthropicBillableUsage, anthropicCostCents, ANTHROPIC_PRICES } from "./anthropic-pricing";

const none = { inputTokens: 0, cachedInputTokens: 0, outputTokens: 0, searches: 0 };

describe("anthropicCostCents", () => {
  test("prices tokens at the model's own rate, not a shared constant", () => {
    // 1M input at $3 = 300c; 1M output at $15 = 1500c.
    const cents = anthropicCostCents(
      { ...none, inputTokens: 1_000_000, outputTokens: 1_000_000 },
      "claude-sonnet-4-6"
    );
    expect(cents).toBe(1800);
  });

  test("cached input is priced separately and far cheaper than fresh input", () => {
    const fresh = anthropicCostCents({ ...none, inputTokens: 1_000_000 }, "claude-sonnet-4-6");
    const cached = anthropicCostCents({ ...none, cachedInputTokens: 1_000_000 }, "claude-sonnet-4-6");
    expect(fresh).toBe(300);
    expect(cached).toBe(30);
  });

  test("searches are a cent each and are invisible to token usage", () => {
    expect(anthropicCostCents({ ...none, searches: 7 }, "claude-sonnet-4-6")).toBe(7);
  });

  // An unpriced model must not silently cost zero — that reads as a free call
  // and would let a runaway pass every ceiling.
  test("an unknown model falls back to the default model's price rather than zero", () => {
    const known = anthropicCostCents({ ...none, inputTokens: 1_000_000 }, "claude-sonnet-4-6");
    expect(anthropicCostCents({ ...none, inputTokens: 1_000_000 }, "claude-fictional-9")).toBe(known);
  });

  test("the default model is priced", () => {
    expect(ANTHROPIC_PRICES["claude-sonnet-4-6"]).toBeDefined();
  });
});

// Published rates, read from the provider's pricing page on 2026-12-08. One
// row per model: 1M fresh input, 1M cached input, 1M output, in cents.
describe("the models added in December 2026", () => {
  test.each([
    ["claude-sonnet-5-5", 200, 10, 1000],
    ["claude-opus-5-5", 400, 20, 2000],
    ["claude-fable-5-2", 800, 20, 4000],
    ["claude-haiku-5-5", 10, 1, 50],
  ])("%s is priced at its own rates", (model, input, cached, output) => {
    expect(anthropicCostCents({ ...none, inputTokens: 1_000_000 }, model)).toBe(input);
    expect(anthropicCostCents({ ...none, cachedInputTokens: 1_000_000 }, model)).toBe(cached);
    expect(anthropicCostCents({ ...none, outputTokens: 1_000_000 }, model)).toBe(output);
  });
});

describe("anthropicBillableUsage", () => {
  const usage = { inputTokens: 60_000, cachedInputTokens: 40_000, outputTokens: 1_000, searches: 2 };

  test("a Haiku 5.5 prompt of exactly 100,000 tokens is still on the base rate card", () => {
    expect(anthropicBillableUsage(usage, "claude-haiku-5-5")).toEqual(usage);
  });

  test("one token over, every token is restated at 5x and searches are untouched", () => {
    const over = { ...usage, inputTokens: 60_001 };
    expect(anthropicBillableUsage(over, "claude-haiku-5-5")).toEqual({
      inputTokens: 300_005, cachedInputTokens: 200_000, outputTokens: 5_000, searches: 2,
    });
  });

  test("cached tokens count toward the threshold, because the provider counts them", () => {
    const cachedOnly = { ...none, cachedInputTokens: 100_001 };
    expect(anthropicBillableUsage(cachedOnly, "claude-haiku-5-5").cachedInputTokens).toBe(500_005);
  });

  test("models with one rate card are returned unchanged at any length", () => {
    const long = { ...usage, inputTokens: 900_000 };
    expect(anthropicBillableUsage(long, "claude-sonnet-5-5")).toEqual(long);
    expect(anthropicBillableUsage(long, "constructor")).toEqual(long);
  });
});

// The exact ledger works in integral hundredths of a micro-dollar per token.
// Haiku 5.5's cache-read rate ($0.01/M) is the smallest rate in any table and
// the one most likely to round to zero there.
test("the exact ledger prices Haiku 5.5's smallest rate without rounding it away", () => {
  expect(costMicrousd("anthropic", "claude-haiku-5-5", { ...none, cachedInputTokens: 1_000_000 })).toBe(10_000);
  expect(costMicrousd("anthropic", "claude-fable-5-2", { ...none, outputTokens: 1_000_000 })).toBe(40_000_000);
});
