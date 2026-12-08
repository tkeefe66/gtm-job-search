"use server";

import { requireActor } from "@/lib/require-actor";
import { resolveTenantId } from "@/lib/tenant";
import { rawQuery } from "@/lib/supabase";
import { seal, open, lastFour } from "@/lib/secret-box";
import { describeWriteFailure } from "@/lib/write-failure";
import { providerFor } from "@/lib/providers/registry";
import type { Provider } from "@/lib/providers/types";

/**
 * Bring-your-own provider key.
 *
 * WRITE-ONLY by construction. The plaintext is never read back for display —
 * not for the tenant, and not for the admin. What the UI shows is `last_four`,
 * stored alongside the ciphertext precisely so that rendering it never requires
 * decrypting anything.
 *
 * Being honest about the limit of that: the platform holds the encryption key
 * and the database, so this is a PRODUCT-SURFACE control, not a cryptographic
 * guarantee against the operator. The UI says so where the tenant can read it.
 */

export interface ApiKeyStatus {
  present: boolean;
  lastFour?: string;
  addedAt?: string;
  status?: string;
  provider?: string;
  model?: string | null;
}

export async function getApiKeyStatus(): Promise<ApiKeyStatus & { error?: string }> {
  await requireActor();
  const tenantId = await resolveTenantId();
  const { data, error } = await rawQuery<{
    last_four: string;
    added_at: string;
    status: string;
    provider: string;
    model: string | null;
  }>(
    `select last_four, added_at, status, provider, model from tenant_api_keys where tenant_id = $1`,
    [tenantId],
    tenantId
  );
  const described = describeWriteFailure(
    error ? error.message : undefined,
    "check your API key"
  );
  if (described !== undefined) return { present: false, error: described };
  if (data.length === 0) return { present: false };
  return {
    present: true,
    lastFour: data[0].last_four,
    addedAt: data[0].added_at,
    status: data[0].status,
    provider: data[0].provider,
    model: data[0].model,
  };
}

/**
 * Store a key, after proving it works.
 *
 * Verified with the cheapest possible call — one token — because storing a key
 * that does not work means every search silently fails later with an error the
 * tenant cannot connect to what they typed.
 *
 * Rate-limited per tenant. Without a limit this endpoint is an Anthropic
 * key-validation ORACLE: submit stolen keys, read "works" or "does not". One
 * attempt per minute makes it useless for that while remaining invisible to
 * someone pasting their own key once.
 */
export async function saveApiKey(
  key: string,
  opts: { model?: string; provider?: string } = {}
): Promise<{ error?: string }> {
  await requireActor();
  const tenantId = await resolveTenantId();
  const providerId = opts.provider ?? "anthropic";
  let provider: Provider;
  try { provider = providerFor(providerId); }
  catch { return { error: "Choose a supported provider: Anthropic, OpenAI, or Google Gemini." }; }
  const providerName = providerId === "anthropic" ? "Anthropic" : providerId === "openai" ? "OpenAI" : "Google Gemini";
  const trimmed = key.trim();
  const model = opts.model?.trim() || null;

  const { data: recent } = await rawQuery<{ recent: boolean }>(
    `select (last_verified_at > now() - interval '1 minute') as recent
       from tenant_api_keys where tenant_id = $1`,
    [tenantId],
    tenantId
  );
  if (recent[0]?.recent) {
    return { error: "Please wait a minute before trying another key." };
  }


  // The model the key will ACTUALLY run on — `null` means "the provider's
  // default", so that is what gets probed. Validating against the default
  // while storing something else proves nothing.
  const probeModel = model ?? provider.defaultModel;

  // A model this provider cannot PRICE must not be storable, and the check is
  // here rather than at spend time because the meter is the owner's only
  // runaway protection and the owner is the one holding the text box. An
  // unpriced model is metered at the default model's rate — for a 5x model
  // that records a fifth of real spend, passes both ceilings at ~5x the
  // intended dollars, and renders a per-run estimate wrong by the same factor.
  // `anthropicPrice`'s fallback stays as the last-resort guard it is; this gate
  // is what makes it unreachable from the save path.
  //
  // Before validateKey deliberately: it costs nothing and needs no network.
  if (!provider.pricedModels.includes(probeModel)) {
    return {
      error:
        `This app can only meter spend on models it has a price for. ` +
        `Choose one of: ${provider.pricedModels.join(", ")}.`,
    };
  }

  // The adapter owns both checks: the shape of its keys and whether the vendor
  // accepts this one on this model. What comes back is a REASON, never the
  // SDK's text — that embeds request URLs and sometimes the key itself, and
  // this string is rendered to a browser.
  let verdict;
  try { verdict = await provider.validateKey(trimmed, probeModel); }
  catch {
    console.warn(`api-key: ${providerId} verification request failed`);
    return { error: `Could not verify your ${providerName} key. Check the provider's service status and try again.` };
  }
  if (!verdict.ok) {
    return {
      error:
        verdict.reason === "format"
          ? `That does not look like a ${providerName} API key. Check the selected provider and paste its API key.`
          : `Could not verify this ${providerName} key on ${probeModel}. Check API billing, model access, and the key, then try again.`,
    };
  }

  const sealed = seal(trimmed, { tenantId, provider: providerId, model });
  const { error } = await rawQuery(
    `insert into tenant_api_keys
       (tenant_id, key_id, aad_version, ciphertext, nonce, auth_tag, last_four,
        provider, model, status, last_verified_at)
     values ($1, $2, $3, $4, $5, $6, $7, $8, $9, 'ok', now())
     on conflict (tenant_id) do update
       set key_id = excluded.key_id,
           aad_version = excluded.aad_version,
           ciphertext = excluded.ciphertext,
           nonce = excluded.nonce,
           auth_tag = excluded.auth_tag,
           last_four = excluded.last_four,
           provider = excluded.provider,
           model = excluded.model,
           status = 'ok',
           last_verified_at = now()`,
    [tenantId, sealed.keyId, sealed.aadVersion, sealed.ciphertext, sealed.nonce,
     sealed.authTag, lastFour(trimmed), providerId, model],
    tenantId
  );
  const described = describeWriteFailure(error ? error.message : undefined, "save your API key");
  return described !== undefined ? { error: described } : {};
}

export async function removeApiKey(): Promise<{ error?: string }> {
  await requireActor();
  const tenantId = await resolveTenantId();
  const { error } = await rawQuery(
    `delete from tenant_api_keys where tenant_id = $1`,
    [tenantId],
    tenantId
  );
  const described = describeWriteFailure(
    error ? error.message : undefined,
    "remove your API key"
  );
  return described !== undefined ? { error: described } : {};
}

/**
 * Move the saved key to a different model WITHOUT asking for the key again.
 *
 * The model is bound into the stored key's AEAD additional data, so a model
 * change cannot be a plain column update — the row would stop opening. The
 * server already opens this key for every model call (lib/metered.ts), so it
 * opens it here once more, proves it works on the new model, and re-seals it
 * under the new binding. The plaintext never leaves this function: it is not
 * returned, logged, or sent anywhere but the provider it already belongs to.
 *
 * Same provider only. Another provider's key is a different secret, and that
 * still has to be pasted.
 *
 * Not rate-limited like `saveApiKey`: that limit exists because a submitted key
 * makes the endpoint a validation oracle, and nothing is submitted here.
 */
export async function changeApiKeyModel(model: string): Promise<{ error?: string }> {
  await requireActor();
  const tenantId = await resolveTenantId();

  const { data, error: readError } = await rawQuery<{
    key_id: string; aad_version: number; ciphertext: string; nonce: string; auth_tag: string;
    provider: string; model: string | null; last_four: string;
  }>(
    `select key_id, aad_version, ciphertext, nonce, auth_tag, provider, model, last_four
       from tenant_api_keys where tenant_id = $1`,
    [tenantId],
    tenantId
  );
  const readFailure = describeWriteFailure(readError ? readError.message : undefined, "load your API key");
  if (readFailure !== undefined) return { error: readFailure };
  const row = data[0];
  if (!row) return { error: "There is no saved key to change the model on. Paste a key and save it first." };

  let provider: Provider;
  try { provider = providerFor(row.provider); }
  catch { return { error: "Your saved key uses a provider this app no longer supports. Paste a key for a supported provider." }; }

  const next = model.trim() || provider.defaultModel;
  if (!provider.pricedModels.includes(next)) {
    return {
      error:
        `This app can only meter spend on models it has a price for. ` +
        `Choose one of: ${provider.pricedModels.join(", ")}.`,
    };
  }
  if (next === (row.model ?? provider.defaultModel)) return {};

  const plain = open(
    { keyId: row.key_id, aadVersion: row.aad_version, ciphertext: row.ciphertext, nonce: row.nonce, authTag: row.auth_tag },
    { tenantId, provider: row.provider, model: row.model }
  );
  if (plain === null) {
    console.error("api-key: a stored API key could not be opened for a model change");
    return { error: "Your saved key could not be read. Paste the key again to save it on the new model." };
  }

  let verdict;
  try { verdict = await provider.validateKey(plain, next); }
  catch {
    console.warn(`api-key: ${row.provider} verification request failed during a model change`);
    return { error: `Could not verify your saved key on ${next}. Check the provider's service status and try again. Your current model is unchanged.` };
  }
  if (!verdict.ok) {
    return { error: `Your saved key does not work on ${next}. Check that the key has access to that model. Your current model is unchanged.` };
  }

  const sealed = seal(plain, { tenantId, provider: row.provider, model: next });
  // Matched on the OLD ciphertext: if the key was replaced or removed while the
  // provider was being asked, this must not overwrite the newer row.
  const { data: updated, error } = await rawQuery<{ tenant_id: string }>(
    `update tenant_api_keys
        set key_id = $2, aad_version = $3, ciphertext = $4, nonce = $5, auth_tag = $6,
            model = $7, status = 'ok', last_verified_at = now()
      where tenant_id = $1 and ciphertext = $8
      returning tenant_id`,
    [tenantId, sealed.keyId, sealed.aadVersion, sealed.ciphertext, sealed.nonce, sealed.authTag, next, row.ciphertext],
    tenantId
  );
  const described = describeWriteFailure(error ? error.message : undefined, "save the new model");
  if (described !== undefined) return { error: described };
  if (updated.length === 0) {
    return { error: "Your saved key changed while the model was being switched. Reload the page and try again." };
  }
  return {};
}
