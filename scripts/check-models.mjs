// npm run models:check
//
// Asks each provider's own models API what exists, and reports the difference
// against the price tables that drive the model dropdown on /settings.
//
// It REPORTS and never adds. A model reaches the dropdown only with a verified
// price (the meter refuses unpriced models), a request profile, and a label —
// three decisions a script cannot make from a model id.
//
// Keys come from the environment: ANTHROPIC_API_KEY, OPENAI_API_KEY. A provider
// with no key is skipped and said so; listing models costs nothing.
//
// Each also has a JOBS_-prefixed alias, tried first. Claude Code's cloud
// sessions do not pass a variable named ANTHROPIC_API_KEY through to the
// session (it would change how Claude Code itself signs in). Nothing uses the
// alias today — the weekly cloud task it was added for was removed — but it is
// what makes the script runnable there.
//
// Imports the .ts price tables directly — Node 24 strips types, and those two
// files have only type-only imports, so nothing else needs to resolve.
import { ANTHROPIC_PRICES } from "../lib/providers/anthropic-pricing.ts";
import { OPENAI_PRICES } from "../lib/providers/openai-pricing.ts";

const TIMEOUT_MS = 20_000;

// What counts as NEW. On this date the owner reviewed everything the providers
// offered and chose the dropdown; older models left out were left out on
// purpose. Only a model released AFTER it is a candidate for adding, which is
// what the `NEW_MODELS:` line below reports.
const REVIEWED_THROUGH = "2026-12-08";

// Released after that date and deliberately NOT offered — for example a model
// that failed the golden-set gate. Listed here so the check does not
// report it as new on every run. Add the reason beside the id.
const NOT_OFFERED = [
  // "provider-model-id", // why
];

async function getJson(url, headers, provider) {
  let res;
  try {
    res = await fetch(url, { headers, signal: AbortSignal.timeout(TIMEOUT_MS) });
  } catch (err) {
    throw new Error(`${provider}: could not reach the models API (${err.name}). Check the network and retry.`);
  }
  if (res.status === 401 || res.status === 403) {
    throw new Error(`${provider}: the key was refused (HTTP ${res.status}). Check that the key in the environment is current.`);
  }
  if (res.status === 429) {
    throw new Error(`${provider}: rate limited (HTTP 429). Wait a minute and retry.`);
  }
  if (!res.ok) {
    throw new Error(`${provider}: the models API answered HTTP ${res.status}. Retry later.`);
  }
  return res.json();
}

async function anthropicModels(key) {
  const models = [];
  let after = "";
  // Paginated; the loop is bounded so a misbehaving cursor cannot spin forever.
  for (let page = 0; page < 20; page++) {
    const url = `https://api.anthropic.com/v1/models?limit=1000${after ? `&after_id=${encodeURIComponent(after)}` : ""}`;
    const body = await getJson(url, { "x-api-key": key, "anthropic-version": "2023-06-01" }, "Anthropic");
    if (!Array.isArray(body.data)) throw new Error("Anthropic: the models API returned an unexpected shape.");
    for (const m of body.data) models.push({ id: m.id, name: m.display_name ?? "", created: m.created_at ?? "" });
    if (!body.has_more || !body.last_id) break;
    after = body.last_id;
  }
  return models;
}

// OpenAI's list mixes chat models with embeddings, audio, image and
// fine-tunes. Only general text models can back this app's calls.
const OPENAI_TEXT = /^(gpt-|o\d|chat-)/;
const OPENAI_NOT_TEXT = /audio|realtime|tts|transcribe|image|embedding|moderation|instruct|codex|search|^ft:/;

async function openaiModels(key) {
  const body = await getJson("https://api.openai.com/v1/models", { Authorization: `Bearer ${key}` }, "OpenAI");
  if (!Array.isArray(body.data)) throw new Error("OpenAI: the models API returned an unexpected shape.");
  return body.data
    .filter((m) => OPENAI_TEXT.test(m.id) && !OPENAI_NOT_TEXT.test(m.id))
    .map((m) => ({ id: m.id, name: "", created: m.created ? new Date(m.created * 1000).toISOString() : "" }));
}

function report(provider, offered, listed) {
  const offeredIds = new Set(offered.map((m) => m.id));
  const missing = offered
    .filter((m) => !listed.includes(m.id))
    .sort((a, b) => b.created.localeCompare(a.created));
  const gone = listed.filter((id) => !offeredIds.has(id));

  console.log(`\n${provider}: ${listed.length} in the dropdown, ${offered.length} offered by the provider`);
  if (missing.length === 0) console.log("  Nothing offered is missing from the dropdown.");
  else {
    console.log("  Offered but NOT in the dropdown (newest first):");
    for (const m of missing) console.log(`    ${m.created.slice(0, 10) || "          "}  ${m.id}${m.name ? `  (${m.name})` : ""}`);
  }
  if (gone.length > 0) {
    console.log("  In the dropdown but NOT offered to this key (retired, or no access):");
    for (const id of gone) console.log(`    ${id}`);
  }
  // A model with no release date is treated as new: silence here would hide it.
  return missing
    .filter((m) => !NOT_OFFERED.includes(m.id) && (!m.created || m.created.slice(0, 10) > REVIEWED_THROUGH))
    .map((m) => m.id);
}

const providers = [
  { name: "Anthropic", env: "ANTHROPIC_API_KEY", alias: "JOBS_ANTHROPIC_API_KEY", list: anthropicModels, listed: Object.keys(ANTHROPIC_PRICES) },
  { name: "OpenAI", env: "OPENAI_API_KEY", alias: "JOBS_OPENAI_API_KEY", list: openaiModels, listed: Object.keys(OPENAI_PRICES) },
];

let failed = false;
let checked = 0;
const fresh = [];
for (const p of providers) {
  const key = process.env[p.alias] || process.env[p.env];
  if (!key) {
    console.log(`\n${p.name}: skipped — neither ${p.alias} nor ${p.env} is set in the environment.`);
    continue;
  }
  try {
    for (const id of report(p.name, await p.list(key), p.listed)) fresh.push(`${p.name.toLowerCase()}:${id}`);
    checked++;
  } catch (err) {
    failed = true;
    console.error(`\n${err.message}`);
  }
}

if (checked === 0 && !failed) {
  console.error("\nNo provider was checked. Set ANTHROPIC_API_KEY and/or OPENAI_API_KEY (or their JOBS_-prefixed aliases) and run again.");
  failed = true;
}
// One machine-readable line: models released after the last review that are not
// in the dropdown and not deliberately excluded. Printed only when every
// provider with a key answered, so a failed check is never read as "none".
if (!failed && checked > 0) console.log(`\nNEW_MODELS: ${fresh.length ? fresh.join(",") : "none"}`);
console.log("\nTo add a model: price in lib/providers/*-pricing.ts, request profile in the adapter, label in lib/providers/catalog.ts.");
process.exit(failed ? 1 : 0);
