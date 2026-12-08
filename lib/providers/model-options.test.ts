import { expect, test } from "vitest";
import { providerFor } from "./registry";
import { resolveProviderConfig } from "./resolution";
import { anthropicCostCents } from "./anthropic-pricing";
import { openaiCostCents } from "./openai-pricing";
import { estimateRunCost, readingCostDollars } from "../cost-estimate";
import { rescoreCostDollars } from "../rescore-progress";
import { PROVIDER_CHOICES, modelLabel, isModelOnlyChange } from "./catalog";

const usage = { inputTokens: 1_000_000, cachedInputTokens: 1_000_000, outputTokens: 1_000_000, searches: 2 };
test("lower-cost models retain their own token and search prices", () => {
  expect(anthropicCostCents(usage, "claude-haiku-4-5-20251001")).toBe(612);
  expect(openaiCostCents(usage, "gpt-4.1-mini")).toBe(215);
});

test.each([
  ["anthropic", "claude-haiku-4-5-20251001"],
  ["openai", "gpt-4.1-mini"],
])("%s accepts and estimates the selected lower-cost model", (provider, model) => {
  const config = resolveProviderConfig({ provider, model });
  expect(config).not.toBeNull();
  expect(config?.model).toBe(model);
  const adapter = providerFor(provider);
  expect(adapter.pricedModels).toContain(model);
  const selected = { provider: adapter.id, model };
  const standard = { provider: adapter.id, model: adapter.defaultModel };
  const grid = { titles: 3, locations: 2, stackTerms: 2, ceiling: null };
  expect(estimateRunCost({ ...grid, ...selected }).dollars).toBeLessThan(estimateRunCost({ ...grid, ...standard }).dollars);
  expect(readingCostDollars(100, selected)).toBeLessThan(readingCostDollars(100, standard));
  expect(rescoreCostDollars(100, selected)).toBeLessThan(rescoreCostDollars(100, standard));
});

// The dropdown renders `modelLabel(id)`, which falls back to the raw id. A
// model added to a price table without a label ships as "claude-x-y-z".
test("every model offered in the dropdown has a human label", () => {
  for (const choice of PROVIDER_CHOICES) {
    for (const model of choice.models) expect(modelLabel(model), model).not.toBe(model);
  }
});

test("the default model of each provider is one it offers", () => {
  for (const choice of PROVIDER_CHOICES) expect(choice.models).toContain(choice.defaultModel);
});

test("only a different model on the SAME saved provider is a model-only change", () => {
  const saved = { present: true, provider: "anthropic", model: null };
  expect(isModelOnlyChange(saved, "anthropic", "claude-haiku-5-5")).toBe(true);
  // The default model, named or left blank, is what a null stored model already runs on.
  expect(isModelOnlyChange(saved, "anthropic", "")).toBe(false);
  expect(isModelOnlyChange(saved, "anthropic", "claude-sonnet-4-6")).toBe(false);
  // Another provider's key is a different secret: that needs a paste.
  expect(isModelOnlyChange(saved, "openai", "gpt-4.1-mini")).toBe(false);
  expect(isModelOnlyChange({ present: false }, "anthropic", "claude-haiku-5-5")).toBe(false);
  expect(isModelOnlyChange(saved, "anthropic", "not-a-model")).toBe(false);
  expect(isModelOnlyChange({ ...saved, model: "claude-haiku-5-5" }, "anthropic", "")).toBe(true);
});
