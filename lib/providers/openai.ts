import type { CompleteOpts, Provider, SearchOpts } from "./types";
import { OPENAI_DEFAULT_MODEL, OPENAI_PRICED_MODELS, openaiBillableUsage, openaiCostCents } from "./openai-pricing";
import { array, postJson, record, tokens, type HttpDeps } from "./http";
import { ProviderUsageUnknownError, safeProviderId } from "./errors";

/**
 * What each model's request has to look like.
 *
 * - `searchTool`: GPT-4.1 runs the legacy `web_search_preview`; GPT-6 lists
 *   only `web_search`. They are priced differently (./openai-pricing.ts), so
 *   the tool and the price must change together.
 * - `reasoning`: GPT-6 models reason by default, and reasoning is billed as
 *   output against `max_output_tokens`. Every budget in this app was sized
 *   without it, so it is switched off where the model allows (`none` on Terra
 *   and Luna).
 * - `reasoningHeadroom`: Sol and Astra reject `none`. They run at low effort
 *   with room added above the caller's budget, so the answer is not cut off
 *   by reasoning the caller never budgeted for. It is a cap, not a charge.
 *
 * Every priced model must have an entry (a test asserts it).
 */
export interface OpenAIRequestProfile {
  searchTool: "web_search_preview" | "web_search";
  reasoning?: { effort: "none" | "low" };
  reasoningHeadroom: number;
}
const GPT_4_1: OpenAIRequestProfile = { searchTool: "web_search_preview", reasoningHeadroom: 0 };
const REASONING_OFF: OpenAIRequestProfile = { searchTool: "web_search", reasoning: { effort: "none" }, reasoningHeadroom: 0 };
const REASONING_LOW: OpenAIRequestProfile = { searchTool: "web_search", reasoning: { effort: "low" }, reasoningHeadroom: 8_000 };
export const OPENAI_REQUEST_PROFILES: Record<string, OpenAIRequestProfile> = {
  "gpt-4.1": GPT_4_1,
  "gpt-4.1-mini": GPT_4_1,
  "gpt-6.2-sol": REASONING_LOW,
  "gpt-6.2-astra": REASONING_LOW,
  "gpt-6.1-terra": REASONING_OFF,
  "gpt-6-luna": REASONING_OFF,
};

export function createOpenAIProvider(deps: HttpDeps = {}): Provider {
  const fetcher = deps.fetch ?? fetch;
  async function call(opts: CompleteOpts, search: boolean, maxSearches?: number) {
    if (!OPENAI_PRICED_MODELS.includes(opts.model)) throw new Error("OpenAI model has no verified price.");
    // Own-property lookup: the priced check above already rules out anything
    // not in the table, and the coverage test rules out a priced model here.
    const profile = Object.prototype.hasOwnProperty.call(OPENAI_REQUEST_PROFILES, opts.model) ? OPENAI_REQUEST_PROFILES[opts.model] : GPT_4_1;
    const body: Record<string, unknown> = { model: opts.model, instructions: opts.system, input: opts.prompt, max_output_tokens: opts.maxTokens + profile.reasoningHeadroom, store: false,
      ...(profile.reasoning ? { reasoning: profile.reasoning } : {}) };
    if (search) {
      body.tools = [{ type: profile.searchTool }];
      // Responses caps all built-in calls together. Search is the sole built-in
      // offered here, so this is an in-request search ceiling, not a prompt hint.
      // https://developers.openai.com/api/reference/cli/resources/responses/methods/create
      if (maxSearches !== undefined) body.max_tool_calls = maxSearches;
    }
    // Existing schemas intentionally permit extra properties. Non-strict forced
    // function calling preserves that contract; strict JSON schemas would close
    // objects and require absent facts. Never silently rewrite the schema.
    if (opts.jsonSchema) {
      body.tools = [{ type: "function", name: "emit", description: "Return the result.", parameters: opts.jsonSchema, strict: false }];
      body.tool_choice = { type: "function", name: "emit" };
      body.parallel_tool_calls = false;
    }
    const { data: raw, providerRequestId } = await postJson(fetcher, "OpenAI", "https://api.openai.com/v1/responses", { Authorization: `Bearer ${opts.apiKey}` }, body);
    const metadata = { providerRequestId, providerResponseId: safeProviderId(raw.id), stopReason: safeProviderId(raw.status) };
    const usage = record(raw.usage);
    let cached: number, total: number, outputTokens: number;
    try {
      cached = tokens(record(usage.input_tokens_details).cached_tokens, true); total = tokens(usage.input_tokens); outputTokens = tokens(usage.output_tokens);
      if (cached > total) throw new ProviderUsageUnknownError(metadata);
    } catch { throw new ProviderUsageUnknownError(metadata); }
    const output = array(raw.output);
    const emitted = output.find(b => b.type === "function_call" && b.name === "emit");
    const content = output.flatMap(b => array(b.content));
    // EVERY web_search_call item is counted, including the open-page and
    // find-in-page actions reasoning models take. Only `search` actions are
    // documented as billed, so this can over-count; an under-count is the
    // direction a spending limit cannot recover from.
    const searches = output.filter(b => b.type === "web_search_call");
    // Envelope completion does not certify a useful answer: refusals are
    // completed responses too, and a failed research tool cannot be salvaged
    // into trusted evidence that an employer has no openings. Keep usage so
    // metering still records the failed attempt.
    const stopReason = content.some(b => b.type === "refusal")
      ? "refusal"
      : searches.some(b => b.status !== "completed")
        ? "incomplete"
        : typeof raw.status === "string" ? raw.status : null;
    return {
      text: content.some(b => b.type === "refusal") || searches.some(b => b.status !== "completed")
        ? ""
        : opts.jsonSchema && typeof emitted?.arguments === "string" ? emitted.arguments : content.filter(b => b.type === "output_text" && typeof b.text === "string").map(b => b.text).join("\n").trim(),
      usage: openaiBillableUsage({ inputTokens: total - cached, cachedInputTokens: cached, outputTokens, searches: searches.length }, opts.model),
      providerRequestId, providerResponseId: metadata.providerResponseId, usageSource: "provider" as const,
      stopReason,
    };
  }
  return {
    id: "openai", defaultModel: OPENAI_DEFAULT_MODEL, pricedModels: OPENAI_PRICED_MODELS, costCents: openaiCostCents, searchCapEnforcement: "in-request",
    complete: opts => call(opts, false),
    searchAndComplete: (opts: SearchOpts) => {
      if (opts.maxSearches !== undefined && (!Number.isSafeInteger(opts.maxSearches) || opts.maxSearches <= 0)) return Promise.reject(new Error("OpenAI search ceiling must be a positive integer."));
      return call(opts, true, opts.maxSearches);
    },
    async validateKey(key, model) {
      if (!key.trim() || /\s/.test(key)) return { ok: false, reason: "format" };
      try { await call({ apiKey: key, model, system: "", prompt: "Reply OK", maxTokens: 16 }, false); return { ok: true }; }
      catch { return { ok: false, reason: "rejected" }; }
    },
  };
}
