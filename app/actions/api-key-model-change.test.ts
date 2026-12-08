import { beforeEach, describe, expect, test, vi } from "vitest";

/**
 * Changing the model on a saved key without pasting the key again.
 *
 * The model is part of the key's AEAD binding, so the action must open the
 * stored key under the OLD binding, prove it on the NEW model, and re-seal
 * under the NEW binding. Edges are mocked; the decisions are kept.
 */
vi.mock("@/lib/require-actor", () => ({
  requireActor: async () => ({ userId: "t", tenantId: "t", email: "t@example.com", isAdmin: false }),
}));
vi.mock("@/lib/tenant", () => ({ resolveTenantId: async () => "t" }));

const rawQuery = vi.fn();
vi.mock("@/lib/supabase", () => ({ rawQuery: (...a: unknown[]) => rawQuery(...a) }));

const sealKey = vi.fn((_k: string, _aad: unknown) => ({ keyId: "k2", aadVersion: 2, ciphertext: "c2", nonce: "n2", authTag: "t2" }));
const openKey = vi.fn();
vi.mock("@/lib/secret-box", () => ({
  seal: (...a: unknown[]) => sealKey(a[0] as string, a[1]),
  open: (...a: unknown[]) => openKey(...a),
  lastFour: (k: string) => k.slice(-4),
}));

const validateKey = vi.fn();
vi.mock("@/lib/providers/registry", () => ({
  providerFor: (id: string) => {
    if (id !== "anthropic") throw new Error("unsupported");
    return { id, defaultModel: "model-default", pricedModels: ["model-default", "model-new"], validateKey };
  },
}));

import { changeApiKeyModel } from "./api-key";

const ROW = {
  key_id: "k1", aad_version: 2, ciphertext: "c1", nonce: "n1", auth_tag: "t1",
  provider: "anthropic", model: null as string | null, last_four: "abcd",
};

function stored(row: typeof ROW | null, updated = 1) {
  rawQuery.mockImplementation(async (sql: string) =>
    String(sql).includes("update tenant_api_keys")
      ? { data: Array.from({ length: updated }, () => ({ tenant_id: "t" })), error: null }
      : { data: row ? [row] : [], error: null }
  );
}
const update = () => rawQuery.mock.calls.find(c => String(c[0]).includes("update tenant_api_keys"));

beforeEach(() => {
  vi.clearAllMocks();
  validateKey.mockResolvedValue({ ok: true });
  openKey.mockReturnValue("the-stored-key");
  stored(ROW);
});

describe("changing the model on a saved key", () => {
  test("opens under the old binding, verifies on the new model, re-seals under the new binding", async () => {
    expect(await changeApiKeyModel("model-new")).toEqual({});
    expect(openKey.mock.calls[0][1]).toEqual({ tenantId: "t", provider: "anthropic", model: null });
    expect(validateKey).toHaveBeenCalledWith("the-stored-key", "model-new");
    expect(sealKey).toHaveBeenCalledWith("the-stored-key", { tenantId: "t", provider: "anthropic", model: "model-new" });
    const u = update()!;
    expect(u[1][6]).toBe("model-new");
    expect(u[1][3]).toBe("c2");
    // Guarded on the ciphertext that was read, and scoped to the tenant.
    expect(u[1][7]).toBe("c1");
    expect(u[2]).toBe("t");
  });

  test("a key the new model refuses leaves the stored row untouched", async () => {
    validateKey.mockResolvedValue({ ok: false, reason: "rejected" });
    const res = await changeApiKeyModel("model-new");
    expect(res.error).toMatch(/does not work on model-new/);
    expect(sealKey).not.toHaveBeenCalled();
    expect(update()).toBeUndefined();
  });

  test("an unpriced model is refused before the key is opened", async () => {
    const res = await changeApiKeyModel("model-unpriced");
    expect(res.error).toMatch(/only meter spend/);
    expect(openKey).not.toHaveBeenCalled();
    expect(validateKey).not.toHaveBeenCalled();
  });

  test("the model already in use changes nothing and spends nothing", async () => {
    expect(await changeApiKeyModel("model-default")).toEqual({});
    expect(openKey).not.toHaveBeenCalled();
    expect(validateKey).not.toHaveBeenCalled();
    expect(update()).toBeUndefined();
  });

  test("no saved key is an error, not a silent success", async () => {
    stored(null);
    expect((await changeApiKeyModel("model-new")).error).toMatch(/no saved key/);
  });

  test("a key that cannot be opened asks for a re-paste and writes nothing", async () => {
    openKey.mockReturnValue(null);
    const res = await changeApiKeyModel("model-new");
    expect(res.error).toMatch(/Paste the key again/);
    expect(validateKey).not.toHaveBeenCalled();
    expect(update()).toBeUndefined();
  });

  test("a key replaced mid-change is reported rather than overwritten", async () => {
    stored(ROW, 0);
    expect((await changeApiKeyModel("model-new")).error).toMatch(/changed while/);
  });

  test("a read failure with an empty message is still a failure", async () => {
    rawQuery.mockResolvedValue({ data: [], error: { message: "" } });
    const res = await changeApiKeyModel("model-new");
    expect(res.error).toBeTruthy();
    expect(openKey).not.toHaveBeenCalled();
  });
});
