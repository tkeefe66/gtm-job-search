// Browser-safe provider choices. Never import the SDK-bearing registry here.
import { ANTHROPIC_DEFAULT_MODEL, ANTHROPIC_PRICES } from "./anthropic-pricing";
import { OPENAI_DEFAULT_MODEL, OPENAI_PRICED_MODELS } from "./openai-pricing";
import { GOOGLE_DEFAULT_MODEL, GOOGLE_PRICED_MODELS } from "./google-pricing";
import type { ProviderId } from "./types";

export const PROVIDER_CHOICES = [
  { id: "anthropic", label: "Anthropic (Claude)", defaultModel: ANTHROPIC_DEFAULT_MODEL, models: Object.keys(ANTHROPIC_PRICES), keyUrl: "https://console.anthropic.com/settings/keys", keySite: "Anthropic Console", placeholder: "sk-ant-…" },
  { id: "openai", label: "OpenAI", defaultModel: OPENAI_DEFAULT_MODEL, models: OPENAI_PRICED_MODELS, keyUrl: "https://platform.openai.com/api-keys", keySite: "OpenAI Platform", placeholder: "sk-…" },
  { id: "google", label: "Google Gemini", defaultModel: GOOGLE_DEFAULT_MODEL, models: GOOGLE_PRICED_MODELS, keyUrl: "https://aistudio.google.com/apikey", keySite: "Google AI Studio", placeholder: "AIza…" },
] as const;

export function providerChoice(id: string | undefined) {
  return PROVIDER_CHOICES.find(choice => choice.id === id);
}

export function providerLabel(id: string | undefined): string {
  return providerChoice(id)?.label ?? "your AI provider";
}

export function isSupportedProvider(id: string): id is ProviderId {
  return PROVIDER_CHOICES.some(choice => choice.id === id);
}

export function modelLabel(model: string): string {
  const labels: Record<string, string> = {
    "claude-sonnet-4-6": "Claude Sonnet 4.6",
    "claude-sonnet-5-5": "Claude Sonnet 5.5",
    "claude-opus-5-5": "Claude Opus 5.5 (higher cost)",
    "claude-fable-5-2": "Claude Fable 5.2 (highest cost; fit scores vary run to run)",
    "claude-haiku-5-5": "Claude Haiku 5.5 (lowest cost)",
    "claude-haiku-4-5-20251001": "Claude Haiku 4.5 (lower cost)",
    "gpt-4.1": "GPT-4.1",
    "gpt-6.2-sol": "GPT-6.2 Sol",
    "gpt-6.2-astra": "GPT-6.2 Astra (highest cost)",
    "gpt-6.1-terra": "GPT-6.1 Terra (lower cost)",
    "gpt-6-luna": "GPT-6 Luna (lowest cost)",
    "gpt-4.1-mini": "GPT-4.1 mini (lower cost)",
    "gemini-2.5-flash": "Gemini 2.5 Flash",
  };
  return labels[model] ?? model;
}

/**
 * Whether the form describes a change of MODEL ALONE on a saved key — the one
 * edit that needs no key pasted, because the server can re-seal the key it
 * already holds. A different provider is a different secret and is never this.
 *
 * Pure and here, not a ternary in the panel: a component's JSX is reachable
 * from no test in this repo.
 */
export function isModelOnlyChange(
  saved: { present: boolean; provider?: string; model?: string | null },
  providerDraft: string,
  modelDraft: string
): boolean {
  if (!saved.present || saved.provider !== providerDraft) return false;
  const choice = providerChoice(providerDraft);
  if (!choice) return false;
  const current = saved.model || choice.defaultModel;
  const wanted = modelDraft || choice.defaultModel;
  return wanted !== current && choice.models.includes(wanted);
}
