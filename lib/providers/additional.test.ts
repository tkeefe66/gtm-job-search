import { expect, test, vi } from "vitest";
import { OPENAI_REQUEST_PROFILES, createOpenAIProvider } from "./openai";
import { OPENAI_PRICED_MODELS, openaiCostCents, openaiSearchMicrousd } from "./openai-pricing";
import { costMicrousd, pricingSnapshot } from "./exact-pricing";
import { createGoogleProvider } from "./google";

const opts = { apiKey: "test-key", model: "gpt-4.1", system: "s", prompt: "p", maxTokens: 500 };
const openResponse = { status: "completed", output: [{ type: "web_search_call", status: "completed" }, { type: "message", content: [{ type: "output_text", text: "answer" }] }], usage: { input_tokens: 1000, input_tokens_details: { cached_tokens: 200 }, output_tokens: 30 } };
const googleResponse = { candidates: [{ finishReason: "STOP", content: { parts: [{ text: "answer" }] }, groundingMetadata: { webSearchQueries: ["a", "b"] } }], usageMetadata: { promptTokenCount: 1000, cachedContentTokenCount: 200, candidatesTokenCount: 30, thoughtsTokenCount: 40 } };
function fake(response: unknown) { return vi.fn<typeof fetch>().mockResolvedValue(new Response(JSON.stringify(response))); }

test("OpenAI uses real search, subtracts cache, and prices preview calls", async () => {
  const fetch = fake(openResponse); const p = createOpenAIProvider({ fetch });
  const result = await p.searchAndComplete(opts);
  expect(result).toEqual({ text: "answer", stopReason: "completed", usage: { inputTokens: 800, cachedInputTokens: 200, outputTokens: 30, searches: 1 }, providerRequestId: null, providerResponseId: null, usageSource: "provider" });
  expect(JSON.parse(fetch.mock.calls[0][1]!.body as string).tools).toEqual([{ type: "web_search_preview" }]);
  expect(p.costCents({ inputTokens: 1000000, cachedInputTokens: 1000000, outputTokens: 1000000, searches: 2 }, opts.model)).toBe(1055);
});
test("Google counts thoughts and prices one grounded request rather than each query", async () => {
  const fetch = fake(googleResponse); const p = createGoogleProvider({ fetch });
  const result = await p.searchAndComplete({ ...opts, model: p.defaultModel });
  expect(result.usage).toEqual({ inputTokens: 800, cachedInputTokens: 200, outputTokens: 70, searches: 2, groundedRequests: 1 });
  expect(JSON.parse(fetch.mock.calls[0][1]!.body as string).tools).toEqual([{ google_search: {} }]);
  expect(p.costCents({ inputTokens: 1000000, cachedInputTokens: 1000000, outputTokens: 1000000, searches: 5, groundedRequests: 1 }, p.defaultModel)).toBe(287);
});
for (const [name, create, response] of [["OpenAI", createOpenAIProvider, openResponse], ["Google", createGoogleProvider, googleResponse]] as const) {
  test(`${name} refuses unpriceable models and unenforceable caps before HTTP`, async () => {
    const fetch = fake(response); const p = create({ fetch });
    await expect(p.complete({ ...opts, model: "unknown" })).rejects.toThrow(/model/i);
    if (name === "Google") await expect(p.searchAndComplete({ ...opts, model: p.defaultModel, maxSearches: 2 })).rejects.toThrow(/ceiling/i);
    expect(fetch).not.toHaveBeenCalled();
  });
  test(`${name} sanitizes rate-limit failures and missing usage fails closed`, async () => {
    const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValue(new Response("SECRET", { status: 429 }));
    const p = create({ fetch });
    await expect(p.complete({ ...opts, model: p.defaultModel })).rejects.toThrow(/rate limit/i);
    fetch.mockResolvedValue(new Response(JSON.stringify({ candidates: [], output: [] })));
    await expect(p.complete({ ...opts, model: p.defaultModel })).rejects.toThrow(/usage/i);
  });
  test(`${name} validates the selected model, never passes raw provider failures`, async () => {
    const fetch = fake(response); const p = create({ fetch });
    expect(await p.validateKey("test-key", "unknown")).toEqual({ ok: false, reason: "rejected" });
    expect(fetch).not.toHaveBeenCalled();
    expect(await p.validateKey("test-key", p.defaultModel)).toEqual({ ok: true });
    expect(fetch.mock.calls[0][0]).toContain(name === "OpenAI" ? "api.openai.com" : p.defaultModel);
  });
}

test("OpenAI caps built-in search calls inside the request", async () => {
  const fetch = fake(openResponse); const p = createOpenAIProvider({ fetch });
  expect(p.searchCapEnforcement).toBe("in-request");
  await p.searchAndComplete({ ...opts, maxSearches: 3 });
  expect(JSON.parse(fetch.mock.calls[0][1]!.body as string).max_tool_calls).toBe(3);
  for (const maxSearches of [0, -1, 1.5, NaN, Infinity]) {
    await expect(p.searchAndComplete({ ...opts, maxSearches })).rejects.toThrow(/ceiling/i);
  }
  expect(fetch).toHaveBeenCalledTimes(1);
});

test("OpenAI structured output preserves open schema and returns function arguments", async () => {
  const fetch = fake({ ...openResponse, output: [{ type: "function_call", name: "emit", arguments: '{"score":4}' }] });
  const p = createOpenAIProvider({ fetch }); const jsonSchema = { type: "object", properties: { score: { type: "integer" } } };
  expect((await p.complete({ ...opts, jsonSchema })).text).toBe('{"score":4}');
  const body = JSON.parse(fetch.mock.calls[0][1]!.body as string);
  expect(body.tools[0].parameters).toEqual(jsonSchema);
  expect(body.tool_choice).toEqual({ type: "function", name: "emit" });
  expect(body.tools[0].strict).toBe(false);
});
test("Google structured output preserves schema and keeps truncation distinct", async () => {
  const fetch = fake({ ...googleResponse, candidates: [{ finishReason: "MAX_TOKENS", content: { parts: [{ thought: true, text: "hidden" }, { text: "partial" }] } }] });
  const p = createGoogleProvider({ fetch }); const jsonSchema = { type: "object", properties: { score: { type: "integer" } } };
  const result = await p.complete({ ...opts, model: p.defaultModel, jsonSchema });
  expect(result.text).toBe("partial"); expect(result.stopReason).toBe("MAX_TOKENS"); expect(result.usage.outputTokens).toBe(70);
  expect(JSON.parse(fetch.mock.calls[0][1]!.body as string).generationConfig.responseJsonSchema).toEqual(jsonSchema);
});
test("OpenAI incomplete responses keep usage and cannot masquerade as completed", async () => {
  const p = createOpenAIProvider({ fetch: fake({ ...openResponse, status: "incomplete" }) });
  const result = await p.complete(opts);
  expect(result.stopReason).toBe("incomplete"); expect(result.usage.outputTokens).toBe(30);
});

test("OpenAI completed envelope cannot make a refusal salvageable", async () => {
  const p = createOpenAIProvider({ fetch: fake({ ...openResponse, output: [{ type: "message", content: [{ type: "refusal", refusal: "Cannot answer" }] }] }) });
  const result = await p.complete(opts);
  expect(result.stopReason).toBe("refusal");
  expect(result.text).toBe("");
  expect(result.usage.outputTokens).toBe(30);
});
test.each(["failed", "incomplete", "in_progress", "searching", undefined])("OpenAI search status %s cannot become a confirmed-complete answer", async status => {
  const p = createOpenAIProvider({ fetch: fake({ ...openResponse, output: [{ type: "web_search_call", status }, ...openResponse.output.slice(1)] }) });
  const result = await p.searchAndComplete(opts);
  expect(result.stopReason).not.toBe("completed");
  expect(result.text).toBe("");
  expect(result.usage.searches).toBe(1);
  expect(result.usage.outputTokens).toBe(30);
});

// GPT-6 is not GPT-4.1 with a new id: the search tool, the search price, the
// reasoning default and the long-context rate all differ, and each one is a
// 400, a truncated answer or an under-metered bill when missed.
const body = (fetch: ReturnType<typeof fake>) => JSON.parse(fetch.mock.calls[0][1]!.body as string);

test("every priced OpenAI model has an explicit request profile", () => {
  expect(Object.keys(OPENAI_REQUEST_PROFILES).sort()).toEqual([...OPENAI_PRICED_MODELS].sort());
});

test.each(["gpt-4.1", "gpt-4.1-mini"])("%s is sent exactly as before", async (model) => {
  const fetch = fake(openResponse);
  await createOpenAIProvider({ fetch }).searchAndComplete({ ...opts, model, maxSearches: 2 });
  expect(body(fetch)).toEqual({ model, instructions: "s", input: "p", max_output_tokens: 500, store: false, tools: [{ type: "web_search_preview" }], max_tool_calls: 2 });
});

test.each(["gpt-6.1-terra", "gpt-6-luna"])("%s turns reasoning off, so the caller's token budget still holds", async (model) => {
  const fetch = fake(openResponse);
  await createOpenAIProvider({ fetch }).searchAndComplete({ ...opts, model, maxSearches: 2 });
  expect(body(fetch)).toMatchObject({ reasoning: { effort: "none" }, max_output_tokens: 500, tools: [{ type: "web_search" }], max_tool_calls: 2 });
});

test.each(["gpt-6.2-sol", "gpt-6.2-astra"])("%s rejects effort none, so it runs low with room above the caller's budget", async (model) => {
  const fetch = fake(openResponse);
  await createOpenAIProvider({ fetch }).complete({ ...opts, model });
  expect(body(fetch)).toMatchObject({ reasoning: { effort: "low" }, max_output_tokens: 8_500 });
});

test("a GPT-6 structured call still forces the function, and reads past the reasoning item", async () => {
  const fetch = fake({ ...openResponse, output: [{ type: "reasoning", summary: [] }, { type: "function_call", name: "emit", arguments: '{"score":4}' }] });
  const out = await createOpenAIProvider({ fetch }).complete({ ...opts, model: "gpt-6.2-sol", jsonSchema: { type: "object" } });
  expect(body(fetch).tool_choice).toEqual({ type: "function", name: "emit" });
  expect(out.text).toBe('{"score":4}');
});

test("GPT-6 counts every web_search_call item, because an over-count is the safe direction", async () => {
  const output = [
    { type: "web_search_call", status: "completed", action: { type: "search" } },
    { type: "web_search_call", status: "completed", action: { type: "open_page" } },
    { type: "message", content: [{ type: "output_text", text: "answer" }] },
  ];
  const out = await createOpenAIProvider({ fetch: fake({ ...openResponse, output }) }).searchAndComplete({ ...opts, model: "gpt-6-luna" });
  expect(out.usage.searches).toBe(2);
});

test("a GPT-6 response over 272,000 input tokens is metered at the long-context rate", async () => {
  const usage = { input_tokens: 272_001, input_tokens_details: { cached_tokens: 100_000 }, output_tokens: 101 };
  const out = await createOpenAIProvider({ fetch: fake({ ...openResponse, usage }) }).complete({ ...opts, model: "gpt-6.2-sol" });
  expect(out.usage).toEqual({ inputTokens: 344_002, cachedInputTokens: 200_000, outputTokens: 152, searches: 1 });
});

test("exactly 272,000 input tokens is still short context, and GPT-4.1 has no long tier at any length", async () => {
  const usage = { input_tokens: 272_000, input_tokens_details: { cached_tokens: 0 }, output_tokens: 100 };
  const atLimit = await createOpenAIProvider({ fetch: fake({ ...openResponse, usage }) }).complete({ ...opts, model: "gpt-6.2-sol" });
  expect(atLimit.usage).toMatchObject({ inputTokens: 272_000, outputTokens: 100 });
  const old = await createOpenAIProvider({ fetch: fake({ ...openResponse, usage: { ...usage, input_tokens: 900_000 } }) }).complete(opts);
  expect(old.usage).toMatchObject({ inputTokens: 900_000, outputTokens: 100 });
});

// Published standard rates, read 2026-12-08. 1M fresh input, 1M cached input,
// 1M output, then one search — in micro-dollars, through the exact ledger.
test.each([
  ["gpt-6.2-sol", 2_000_000, 100_000, 10_000_000],
  ["gpt-6.2-astra", 8_000_000, 400_000, 40_000_000],
  ["gpt-6.1-terra", 1_000_000, 50_000, 5_000_000],
  ["gpt-6-luna", 100_000, 10_000, 500_000],
])("%s is priced at its own rates, and a search at one cent", (model, input, cached, output) => {
  const none = { inputTokens: 0, cachedInputTokens: 0, outputTokens: 0, searches: 0 };
  expect(costMicrousd("openai", model, { ...none, inputTokens: 1_000_000 })).toBe(input);
  expect(costMicrousd("openai", model, { ...none, cachedInputTokens: 1_000_000 })).toBe(cached);
  expect(costMicrousd("openai", model, { ...none, outputTokens: 1_000_000 })).toBe(output);
  expect(costMicrousd("openai", model, { ...none, searches: 1 })).toBe(10_000);
  expect(pricingSnapshot("openai", model).searchMicrousd).toBe(10_000);
  expect(openaiCostCents({ ...none, searches: 3 }, model)).toBe(3);
});

test("GPT-4.1 keeps the preview search price in both meters", () => {
  const none = { inputTokens: 0, cachedInputTokens: 0, outputTokens: 0, searches: 2 };
  expect(costMicrousd("openai", "gpt-4.1", none)).toBe(50_000);
  expect(openaiCostCents(none, "gpt-4.1")).toBe(5);
  expect(openaiSearchMicrousd("constructor")).toBe(25_000);
});
