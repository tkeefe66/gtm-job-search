import type { Usage } from "./types";
// Standard-tier rates, dollars per million tokens, from
// https://developers.openai.com/api/docs/pricing (GPT-4.1 read 2026-09-09,
// GPT-6 read 2026-12-08).
//
// Key order is the order of the model dropdown. Adding a model takes the price
// here, a request profile in ./openai.ts (a test fails without it), a search
// price below, and a label in ./catalog.ts. `npm run models:check` lists what
// the provider offers that is missing here.
export const OPENAI_DEFAULT_MODEL = "gpt-4.1";
export const OPENAI_PRICES: Record<string, { input: number; cachedInput: number; output: number }> = {
  "gpt-4.1": { input: 2, cachedInput: 0.5, output: 8 },
  "gpt-6.2-sol": { input: 2, cachedInput: 0.1, output: 10 },
  "gpt-6.2-astra": { input: 8, cachedInput: 0.4, output: 40 },
  "gpt-6.1-terra": { input: 1, cachedInput: 0.05, output: 5 },
  "gpt-6-luna": { input: 0.1, cachedInput: 0.01, output: 0.5 },
  "gpt-4.1-mini": { input: 0.4, cachedInput: 0.1, output: 1.6 },
};
export const OPENAI_PRICED_MODELS: readonly string[] = Object.keys(OPENAI_PRICES);

/**
 * What one web search call costs, in micro-dollars. Two different tools:
 * GPT-4.1 uses `web_search_preview` ($25 per 1,000 calls, retrieved content
 * free); GPT-6 supports only `web_search` ($10 per 1,000 calls, retrieved
 * content billed as input tokens at the model's rate).
 */
const PREVIEW_SEARCH_MICROUSD = 25_000;
const SEARCH_MICROUSD = 10_000;
const OPENAI_SEARCH_MICROUSD: Record<string, number> = {
  "gpt-4.1": PREVIEW_SEARCH_MICROUSD,
  "gpt-4.1-mini": PREVIEW_SEARCH_MICROUSD,
  "gpt-6.2-sol": SEARCH_MICROUSD,
  "gpt-6.2-astra": SEARCH_MICROUSD,
  "gpt-6.1-terra": SEARCH_MICROUSD,
  "gpt-6-luna": SEARCH_MICROUSD,
};
export function openaiSearchMicrousd(model: string): number {
  // An unlisted model gets the DEARER rate: under-pricing a search is the
  // failure a spending limit cannot see.
  return Object.prototype.hasOwnProperty.call(OPENAI_SEARCH_MICROUSD, model) ? OPENAI_SEARCH_MICROUSD[model] : PREVIEW_SEARCH_MICROUSD;
}

/**
 * GPT-6's long-context rate card: a request with more than 272,000 input
 * tokens pays 2x on input and cached input and 1.5x on output, for the whole
 * request. Both meters price usage against ONE base rate per model, so the
 * tier is applied per response by restating its tokens — see
 * `openaiBillableUsage`.
 */
export const OPENAI_LONG_CONTEXT: Record<string, { overInputTokens: number; inputMultiplier: number; outputMultiplier: number }> = {
  "gpt-6.2-sol": { overInputTokens: 272_000, inputMultiplier: 2, outputMultiplier: 1.5 },
  "gpt-6.2-astra": { overInputTokens: 272_000, inputMultiplier: 2, outputMultiplier: 1.5 },
  "gpt-6.1-terra": { overInputTokens: 272_000, inputMultiplier: 2, outputMultiplier: 1.5 },
  "gpt-6-luna": { overInputTokens: 272_000, inputMultiplier: 2, outputMultiplier: 1.5 },
};

/**
 * One response's usage, restated in base-rate tokens. Counts stop being
 * literal for a long-context response; the dollars are what the meter is for.
 * Cached tokens count toward the threshold (the docs do not say otherwise, and
 * counting them can only over-charge), and output rounds UP.
 */
export function openaiBillableUsage(usage: Usage, model: string): Usage {
  if (!Object.prototype.hasOwnProperty.call(OPENAI_LONG_CONTEXT, model)) return usage;
  const tier = OPENAI_LONG_CONTEXT[model];
  if (usage.inputTokens + usage.cachedInputTokens <= tier.overInputTokens) return usage;
  return {
    ...usage,
    inputTokens: usage.inputTokens * tier.inputMultiplier,
    cachedInputTokens: usage.cachedInputTokens * tier.inputMultiplier,
    outputTokens: Math.ceil(usage.outputTokens * tier.outputMultiplier),
  };
}

export function openaiCostCents(usage: Usage, model: string): number {
  if (!OPENAI_PRICED_MODELS.includes(model)) throw new Error("OpenAI model has no verified price.");
  const price = OPENAI_PRICES[model];
  return Math.ceil((usage.inputTokens * price.input + usage.cachedInputTokens * price.cachedInput + usage.outputTokens * price.output) / 10000 + usage.searches * openaiSearchMicrousd(model) / 10000);
}
