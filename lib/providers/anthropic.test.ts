import { describe, expect, test, vi } from "vitest";
import { ANTHROPIC_REQUEST_PROFILES, createAnthropicProvider } from "./anthropic";
import { ANTHROPIC_PRICES } from "./anthropic-pricing";

function fakeClient(response: unknown) {
  const create = vi.fn().mockResolvedValue(response);
  return { create, factory: () => ({ messages: { create } }) };
}

const textOnly = {
  content: [{ type: "text", text: "hello" }],
  usage: { input_tokens: 100, output_tokens: 20, server_tool_use: { web_search_requests: 0 } },
};

describe("the Anthropic adapter", () => {
  test("complete returns the concatenated text and normalised usage", async () => {
    const { factory } = fakeClient(textOnly);
    const p = createAnthropicProvider({ createClient: factory });

    const out = await p.complete({
      apiKey: "sk-ant-x", model: "claude-sonnet-4-6",
      system: "s", prompt: "p", maxTokens: 500,
    });

    expect(out.text).toBe("hello");
    expect(out.usage).toEqual({
      inputTokens: 100, cachedInputTokens: 0, outputTokens: 20, searches: 0,
    });
  });

  // The normalisation the spec calls out: Anthropic's input_tokens EXCLUDES
  // cached tokens, OpenAI's prompt_tokens includes them. Renaming the field
  // would over- or under-count by exactly the cached portion.
  test("cached tokens are reported separately, and input_tokens is left excluding them", async () => {
    const { factory } = fakeClient({
      ...textOnly,
      usage: { input_tokens: 100, output_tokens: 20, cache_read_input_tokens: 900 },
    });
    const p = createAnthropicProvider({ createClient: factory });

    const out = await p.complete({
      apiKey: "sk-ant-x", model: "claude-sonnet-4-6", system: "s", prompt: "p", maxTokens: 500,
    });

    expect(out.usage.inputTokens).toBe(100);
    expect(out.usage.cachedInputTokens).toBe(900);
  });

  test("searchAndComplete counts the searches the model ISSUED, not the ones it was allowed", async () => {
    const { factory, create } = fakeClient({
      content: [
        { type: "server_tool_use", name: "web_search", input: { query: "a" } },
        { type: "server_tool_use", name: "web_search", input: { query: "b" } },
        { type: "text", text: "done" },
      ],
      usage: { input_tokens: 10, output_tokens: 5, server_tool_use: { web_search_requests: 2 } },
    });
    const p = createAnthropicProvider({ createClient: factory });

    const out = await p.searchAndComplete({
      apiKey: "sk-ant-x", model: "claude-sonnet-4-6",
      system: "s", prompt: "p", maxTokens: 8000, maxSearches: 9,
    });

    expect(out.usage.searches).toBe(2);
    expect(create.mock.calls[0][0].tools[0].max_uses).toBe(9);
  });

  test("no maxSearches means the field is absent from the request, not zero", async () => {
    const { factory, create } = fakeClient(textOnly);
    const p = createAnthropicProvider({ createClient: factory });

    await p.searchAndComplete({
      apiKey: "sk-ant-x", model: "claude-sonnet-4-6", system: "s", prompt: "p", maxTokens: 8000,
    });

    expect(create.mock.calls[0][0].tools[0]).not.toHaveProperty("max_uses");
  });

  test("caps searches in-request, which is what makes a ceiling enforceable", () => {
    const p = createAnthropicProvider({ createClient: fakeClient(textOnly).factory });
    expect(p.searchCapEnforcement).toBe("in-request");
  });

  test("a key of the wrong shape is rejected on format, without a network call", async () => {
    const { factory, create } = fakeClient(textOnly);
    const p = createAnthropicProvider({ createClient: factory });

    expect(await p.validateKey("hunter2", "claude-sonnet-4-6")).toEqual({ ok: false, reason: "format" });
    expect(create).not.toHaveBeenCalled();
  });

  test("a key the API rejects comes back as rejected, with no SDK text attached", async () => {
    const create = vi.fn().mockRejectedValue(new Error("401 https://api.anthropic.com key=sk-ant-leak"));
    const p = createAnthropicProvider({ createClient: () => ({ messages: { create } }) });

    const verdict = await p.validateKey("sk-ant-plausible", "claude-sonnet-4-6");

    expect(verdict).toEqual({ ok: false, reason: "rejected" });
    expect(JSON.stringify(verdict)).not.toContain("sk-ant-leak");
  });

  test("a key the API accepts comes back ok", async () => {
    const p = createAnthropicProvider({ createClient: fakeClient(textOnly).factory });
    expect(await p.validateKey("sk-ant-plausible", "claude-sonnet-4-6")).toEqual({ ok: true });
  });

  // The whole point of the model argument: a good key against a model the
  // account cannot reach must fail HERE, at save time, and not later as
  // "check your ANTHROPIC_API_KEY" against a key that was never wrong.
  test("a valid key against a model the API rejects comes back as rejected", async () => {
    const create = vi.fn().mockRejectedValue(new Error("404 model: not_found_error"));
    const p = createAnthropicProvider({ createClient: () => ({ messages: { create } }) });

    expect(await p.validateKey("sk-ant-plausible", "claude-typo-9")).toEqual({
      ok: false,
      reason: "rejected",
    });
  });

  test("the probe carries the model it was passed, not the adapter's default", async () => {
    const { factory, create } = fakeClient(textOnly);
    const p = createAnthropicProvider({ createClient: factory });

    await p.validateKey("sk-ant-plausible", "claude-opus-4-1");

    expect(create.mock.calls[0][0].model).toBe("claude-opus-4-1");
    expect(create.mock.calls[0][0].model).not.toBe(p.defaultModel);
  });

  test("a json schema is sent as a forced tool, because constrained decoding is what makes weak models return parseable JSON", async () => {
    const { factory, create } = fakeClient({
      content: [{ type: "tool_use", name: "emit", input: { score: 4 } }],
      usage: { input_tokens: 10, output_tokens: 5, server_tool_use: { web_search_requests: 0 } },
    });
    const p = createAnthropicProvider({ createClient: factory });

    const out = await p.complete({
      apiKey: "sk-ant-x", model: "claude-sonnet-4-6", system: "s", prompt: "p", maxTokens: 500,
      jsonSchema: { type: "object", properties: { score: { type: "number" } } },
    });

    expect(create.mock.calls[0][0].tool_choice).toEqual({ type: "tool", name: "emit" });
    expect(JSON.parse(out.text)).toEqual({ score: 4 });
  });
});

// stop_reason was discarded by both methods until 2026-08-18, which made a
// truncated response indistinguishable from a model that simply answered in
// prose. Those need opposite handling (lib/prose-salvage.ts), so the adapter
// has to carry the field rather than the caller guessing from the text.
describe("stop_reason", () => {
  test("searchAndComplete reports the stop reason the API gave", async () => {
    const { factory } = fakeClient({
      content: [{ type: "text", text: "I found a careers page." }],
      usage: { input_tokens: 10, output_tokens: 5, server_tool_use: { web_search_requests: 0 } },
      stop_reason: "max_tokens",
    });
    const p = createAnthropicProvider({ createClient: factory });

    const out = await p.searchAndComplete({
      apiKey: "sk-ant-x", model: "claude-sonnet-4-6",
      system: "s", prompt: "p", maxTokens: 500,
    });

    expect(out.stopReason).toBe("max_tokens");
  });

  test("complete reports the stop reason the API gave", async () => {
    const { factory } = fakeClient({ ...textOnly, stop_reason: "end_turn" });
    const p = createAnthropicProvider({ createClient: factory });

    const out = await p.complete({
      apiKey: "sk-ant-x", model: "claude-sonnet-4-6",
      system: "s", prompt: "p", maxTokens: 500,
    });

    expect(out.stopReason).toBe("end_turn");
  });

  // Absent rather than invented: salvageDecisionFor treats null as salvageable,
  // so a fabricated "end_turn" here would be indistinguishable from a real one
  // while a fabricated "max_tokens" would score healthy pages as dead.
  test("a response with no stop_reason reports null, not a guess", async () => {
    const { factory } = fakeClient(textOnly);
    const p = createAnthropicProvider({ createClient: factory });

    const out = await p.complete({
      apiKey: "sk-ant-x", model: "claude-sonnet-4-6",
      system: "s", prompt: "p", maxTokens: 500,
    });

    expect(out.stopReason).toBeNull();
  });
});

// The request surface stopped being uniform after Claude 4.6. Each assertion
// here is a 400 or a silently truncated answer when the profile is wrong.
describe("per-model request profiles", () => {
  const schema = { type: "object", properties: { score: { type: "number" } } };
  const toolReply = {
    content: [{ type: "thinking", thinking: "" }, { type: "tool_use", name: "emit", input: { score: 4 } }],
    usage: { input_tokens: 10, output_tokens: 5 },
    stop_reason: "tool_use",
  };
  const call = async (model: string, extra: Record<string, unknown> = {}, reply: unknown = toolReply) => {
    const { factory, create } = fakeClient(reply);
    const out = await createAnthropicProvider({ createClient: factory }).complete({
      apiKey: "sk-ant-x", model, system: "s", prompt: "p", maxTokens: 500, ...extra,
    });
    return { body: create.mock.calls[0][0], out };
  };

  test("every priced model has an explicit profile, so a new price cannot ship on the pre-4.6 request shape by default", () => {
    expect(Object.keys(ANTHROPIC_REQUEST_PROFILES).sort()).toEqual(Object.keys(ANTHROPIC_PRICES).sort());
  });

  test.each(["claude-sonnet-4-6", "claude-haiku-4-5-20251001"])("%s is sent exactly as before", async (model) => {
    const { body } = await call(model);
    expect(body).toEqual({ model, max_tokens: 500, system: "s", messages: [{ role: "user", content: "p" }] });
  });

  test.each(["claude-sonnet-5-5", "claude-opus-5-5", "claude-fable-5-2"])(
    "%s never receives a forced tool choice, which it rejects with a 400",
    async (model) => {
      const { body, out } = await call(model, { jsonSchema: schema });
      expect(body.tool_choice).toEqual({ type: "auto", disable_parallel_tool_use: true });
      expect(body.system).toContain("s\n\n");
      expect(body.system).toContain("`emit` tool");
      // The tool block is found by type, not position: thinking comes first.
      expect(JSON.parse(out.text)).toEqual({ score: 4 });
    }
  );

  test("Haiku 5.5 keeps the forced tool and turns thinking off with `disabled`", async () => {
    const { body } = await call("claude-haiku-5-5", { jsonSchema: schema });
    expect(body.tool_choice).toEqual({ type: "tool", name: "emit" });
    expect(body.thinking).toEqual({ type: "disabled" });
    expect(body.max_tokens).toBe(500);
    expect(body.system).toBe("s");
  });

  test("Sonnet 5.5 turns thinking off with `between_tools`, the only spelling it accepts", async () => {
    const { body } = await call("claude-sonnet-5-5");
    expect(body.thinking).toEqual({ type: "between_tools" });
    expect(body.max_tokens).toBe(500);
    expect(body.output_config).toBeUndefined();
  });

  test.each(["claude-opus-5-5", "claude-fable-5-2"])(
    "%s cannot turn thinking off, so it runs at low effort with room for it above the caller's budget",
    async (model) => {
      const { body } = await call(model);
      expect(body.thinking).toBeUndefined();
      expect(body.output_config).toEqual({ effort: "low" });
      expect(body.max_tokens).toBe(8_500);
    }
  );

  test("a search carries the same profile as a completion", async () => {
    const { factory, create } = fakeClient(textOnly);
    await createAnthropicProvider({ createClient: factory }).searchAndComplete({
      apiKey: "sk-ant-x", model: "claude-opus-5-5", system: "s", prompt: "p", maxTokens: 16_000, maxSearches: 3,
    });
    const body = create.mock.calls[0][0];
    expect(body.max_tokens).toBe(24_000);
    expect(body.output_config).toEqual({ effort: "low" });
    expect(body.tools).toEqual([{ type: "web_search_20250305", name: "web_search", max_uses: 3 }]);
  });

  test("the key probe carries the profile, so a parameter the model rejects fails at save", async () => {
    const { factory, create } = fakeClient(textOnly);
    await createAnthropicProvider({ createClient: factory }).validateKey("sk-ant-x", "claude-sonnet-5-5");
    expect(create.mock.calls[0][0].thinking).toEqual({ type: "between_tools" });
  });

  test("a Haiku 5.5 response over the long-prompt threshold is metered at the long-prompt rate", async () => {
    const { out } = await call("claude-haiku-5-5", {}, {
      content: [{ type: "text", text: "ok" }],
      usage: { input_tokens: 90_000, cache_read_input_tokens: 20_000, output_tokens: 100 },
    });
    expect(out.usage).toEqual({ inputTokens: 450_000, cachedInputTokens: 100_000, outputTokens: 500, searches: 0 });
  });
});
