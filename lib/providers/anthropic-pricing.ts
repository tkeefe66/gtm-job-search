import type { Usage } from "./types";

/**
 * The ONE Anthropic price table.
 *
 * Deliberately free of any SDK import: lib/cost-estimate.ts reads this and is
 * reached from components/Settings.tsx, a client component. Pulling the SDK in
 * here would drag it into the browser bundle.
 *
 * Dollars per million tokens, as published at
 * https://platform.claude.com/docs/en/about-claude/pricing (read 2026-12-08).
 *
 * Key order is the order of the model dropdown. A model listed here is
 * offered to every tenant, so adding one takes three things, not one: the
 * price below, a request profile in ./anthropic.ts (a test fails without
 * it), and a display label in ./catalog.ts. `npm run models:check` lists what
 * the provider offers that is missing here.
 */
export const ANTHROPIC_PRICES: Record<
  string,
  { input: number; cachedInput: number; output: number }
> = {
  "claude-sonnet-4-6": { input: 3, cachedInput: 0.3, output: 15 },
  "claude-sonnet-5-5": { input: 2, cachedInput: 0.1, output: 10 },
  "claude-opus-5-5": { input: 4, cachedInput: 0.2, output: 20 },
  "claude-fable-5-2": { input: 8, cachedInput: 0.2, output: 40 },
  "claude-haiku-5-5": { input: 0.1, cachedInput: 0.01, output: 0.5 },
  "claude-haiku-4-5-20251001": { input: 1, cachedInput: 0.1, output: 5 },
};

export const ANTHROPIC_DEFAULT_MODEL = "claude-sonnet-4-6";

/**
 * Models with a second, higher rate card for long prompts.
 *
 * Claude Haiku 5.5 bills a request whose prompt exceeds 100,000 tokens (cache
 * reads and writes included) at exactly 5x every rate. The meter prices usage
 * AGGREGATED over a billing scope, where "which requests were long" is gone, so
 * the tier has to be applied per response — see `anthropicBillableUsage`.
 */
export const ANTHROPIC_LONG_PROMPT: Record<string, { overTokens: number; multiplier: number }> = {
  "claude-haiku-5-5": { overTokens: 100_000, multiplier: 5 },
};

/**
 * One response's usage, restated in base-rate tokens.
 *
 * A long-prompt response is returned with its token counts multiplied by the
 * tier's multiplier, so pricing the scope's summed usage at the base rate
 * yields the long-prompt bill. Counts stop being literal token counts for
 * those responses; the dollars are what the meter exists for.
 *
 * The exact ledger (./exact-pricing.ts) prices each response from this same
 * restated usage against the base-rate snapshot, so the two meters agree.
 *
 * Deliberately conservative: a web-search response reports input summed over
 * the search loop, so it can cross the threshold when no single step did. That
 * over-counts, which is the safe direction for a spending limit.
 */
export function anthropicBillableUsage(usage: Usage, model: string): Usage {
  if (!Object.prototype.hasOwnProperty.call(ANTHROPIC_LONG_PROMPT, model)) return usage;
  const tier = ANTHROPIC_LONG_PROMPT[model];
  const write5m = usage.cacheWrite5mTokens ?? 0;
  const write1h = usage.cacheWrite1hTokens ?? 0;
  // Prompt length is every input token, cache reads and writes included.
  if (usage.inputTokens + usage.cachedInputTokens + write5m + write1h <= tier.overTokens) return usage;
  return {
    ...usage,
    inputTokens: usage.inputTokens * tier.multiplier,
    cachedInputTokens: usage.cachedInputTokens * tier.multiplier,
    outputTokens: usage.outputTokens * tier.multiplier,
    ...(usage.cacheWrite5mTokens !== undefined ? { cacheWrite5mTokens: write5m * tier.multiplier } : {}),
    ...(usage.cacheWrite1hTokens !== undefined ? { cacheWrite1hTokens: write1h * tier.multiplier } : {}),
  };
}

/** web_search server tool: $10 per 1,000 searches. */
export const ANTHROPIC_CENTS_PER_SEARCH = 1;

/**
 * An unpriced model falls back to the default model's price rather than zero.
 * Zero would read as a free call and let a runaway pass every ceiling — the
 * exact failure the daily cap exists to prevent.
 */
export function anthropicPrice(model: string) {
  return ANTHROPIC_PRICES[model] ?? ANTHROPIC_PRICES[ANTHROPIC_DEFAULT_MODEL];
}

export function anthropicCostCents(usage: Usage, model: string): number {
  const p = anthropicPrice(model);
  const tokenDollars =
    (usage.inputTokens * p.input +
      usage.cachedInputTokens * p.cachedInput +
      (usage.cacheWrite5mTokens ?? 0) * p.input * 1.25 +
      (usage.cacheWrite1hTokens ?? 0) * p.input * 2 +
      usage.outputTokens * p.output) /
    1_000_000;
  return Math.round(tokenDollars * 100) + usage.searches * ANTHROPIC_CENTS_PER_SEARCH;
}
