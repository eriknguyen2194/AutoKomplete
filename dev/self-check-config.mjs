import assert from "node:assert/strict";

const store = {};
globalThis.chrome = {
  runtime: { id: "test-ext-id-1234" },
  storage: {
    local: {
      async get(keys) {
        if (typeof keys === "string") return keys in store ? { [keys]: store[keys] } : {};
        const out = {};
        for (const k of Array.isArray(keys) ? keys : Object.keys(keys || {})) {
          if (k in store) out[k] = store[k];
        }
        return out;
      },
      async set(obj) {
        Object.assign(store, obj);
      },
      async remove(keys) {
        for (const k of Array.isArray(keys) ? keys : [keys]) delete store[k];
      },
    },
  },
};

const {
  DEFAULTS,
  GEMINI_MODELS,
  DEFAULT_PROMPT,
  STORAGE_KEY,
  KEY_VAULT_KEY,
  sha256Hex,
  encryptApiKey,
  decryptApiKey,
  getApiKey,
  getApiKeyMeta,
  setApiKey,
  getSettings,
  setSettings,
  getStats,
  bumpStats,
  pushLog,
  readLog,
  buildGeminiRequest,
  parseGeminiModels,
} = await import("../shared/config.js");

// 1. Defaults: PP-OCRv5 (local) default, current Gemini models, no plaintext key or frozen prompt
assert.equal(DEFAULTS.mode, "local");
assert.equal(DEFAULTS.geminiModel, "gemini-3.5-flash-lite");
assert.deepEqual(GEMINI_MODELS, ["gemini-3.5-flash-lite", "gemini-helium"]);
assert.equal("geminiApiKey" in DEFAULTS, false);
assert.equal("geminiPrompt" in DEFAULTS, false);
assert.deepEqual(DEFAULTS.fetchedModels, []);
assert.ok(DEFAULT_PROMPT.length < 100);

// 2. SHA-256 KDF + AES-256-GCM vault round-trip & tamper detection
const sampleKey = "AIzaSyTestKey_0123456789";
const v1 = await encryptApiKey(sampleKey, "secret-a");
const v2 = await encryptApiKey(sampleKey, "secret-a");
assert.equal(v1.v, 1);
assert.equal(v1.kdf, "SHA-256");
assert.equal(v1.alg, "AES-256-GCM");
assert.equal(v1.sha256, await sha256Hex(sampleKey));
assert.notEqual(v1.salt, v2.salt);
assert.notEqual(v1.iv, v2.iv);
assert.equal(JSON.stringify(v1).includes(sampleKey), false);
assert.equal(await decryptApiKey(v1, "secret-a"), sampleKey);
await assert.rejects(() => decryptApiKey(v1, "secret-b"));
await assert.rejects(() => decryptApiKey({ ...v1, iv: v2.iv }, "secret-a"));
await assert.rejects(() => decryptApiKey({ ...v1, ct: v2.ct }, "secret-a"));
await assert.rejects(() => decryptApiKey({ ...v1, sha256: "0".repeat(64) }, "secret-a"));

// 3. Storage integration & legacy migration
const savedMeta = await setApiKey(sampleKey);
assert.equal(savedMeta.hasKey, true);
assert.equal(savedMeta.sha256, await sha256Hex(sampleKey));
assert.equal(JSON.stringify(store).includes(sampleKey), false);
assert.equal(await getApiKey(), sampleKey);
assert.deepEqual(await getApiKeyMeta(), savedMeta);
assert.equal("geminiApiKey" in (await getSettings()), false);

// setSettings with geminiApiKey routes to vault instead of STORAGE_KEY
const nextSettings = await setSettings({ geminiApiKey: "AIzaSyRoutedKey" });
assert.equal("geminiApiKey" in nextSettings, false);
assert.equal("geminiApiKey" in store[STORAGE_KEY], false);
assert.equal(await getApiKey(), "AIzaSyRoutedKey");

// Legacy plaintext key auto-migrates and gets deleted
delete store[KEY_VAULT_KEY];
store[STORAGE_KEY] = { mode: "auto", geminiApiKey: "AIzaSyLegacyKey" };
assert.equal(await getApiKey(), "AIzaSyLegacyKey");
assert.equal("geminiApiKey" in store[STORAGE_KEY], false);
assert.equal(JSON.stringify(store).includes("AIzaSyLegacyKey"), false);
assert.equal(store[KEY_VAULT_KEY].kdf, "SHA-256");

// Clearing API key removes vault
assert.deepEqual(await setApiKey(""), { hasKey: false, sha256: "" });
assert.equal(KEY_VAULT_KEY in store, false);
assert.equal(await getApiKey(), "");

// 4. parseGeminiModels filtering, prefix stripping, deduplication
const parsed = parseGeminiModels({
  models: [
    { name: "models/gemini-2.5-flash", supportedGenerationMethods: ["generateContent"] },
    { name: "models/gemini-2.5-flash", supportedGenerationMethods: ["generateContent"] },
    { name: "gemini-2.5-flash-lite", supportedGenerationMethods: ["generateContent", "countTokens"] },
    { name: "models/text-embedding-004", supportedGenerationMethods: ["embedContent", "generateContent"] },
    { name: "models/aqa", supportedGenerationMethods: ["generateContent"] },
    { name: "models/gemini-2.5-pro-preview-tts", supportedGenerationMethods: ["generateContent"] },
    { name: "models/imagen-3.0", supportedGenerationMethods: ["predict"] },
    { name: "", supportedGenerationMethods: ["generateContent"] },
  ],
});
assert.deepEqual(parsed, ["gemini-2.5-flash", "gemini-2.5-flash-lite"]);
assert.deepEqual(parseGeminiModels(null), []);
assert.deepEqual(parseGeminiModels({}), []);

// 5. buildGeminiRequest per model family
const sampleImg = "data:image/png;base64,AA==";
for (const [input, expectedId, expectedThinking, expectedMax] of [
  ["models/gemini-3.5-flash-lite", "gemini-3.5-flash-lite", { thinkingLevel: "MINIMAL" }, 64],
  ["gemini-helium", "gemini-helium", { thinkingLevel: "MINIMAL" }, 64],
  ["gemini-4-neon", "gemini-4-neon", { thinkingLevel: "LOW" }, 1024],
  ["gemini-2.5-flash", "gemini-2.5-flash", { thinkingBudget: 0 }, 64],
  ["gemma-4-31b-it", "gemma-4-31b-it", undefined, 512],
]) {
  const { modelId, body } = buildGeminiRequest(sampleImg, input);
  assert.equal(modelId, expectedId);
  assert.equal(body.generationConfig.mediaResolution, "MEDIA_RESOLUTION_LOW");
  assert.equal(body.generationConfig.maxOutputTokens, expectedMax);
  assert.deepEqual(body.generationConfig.thinkingConfig, expectedThinking);
  assert.equal("temperature" in body.generationConfig, false);
  assert.equal("topP" in body.generationConfig, false);
  assert.equal("topK" in body.generationConfig, false);
  assert.equal(body.contents[0].parts[0].text, DEFAULT_PROMPT);
}

// Legacy geminiPrompt in storage is ignored/stripped
store[STORAGE_KEY] = { mode: "auto", geminiPrompt: "old long prompt" };
assert.equal("geminiPrompt" in (await getSettings()), false);
await setSettings({ mode: "local" });
assert.equal("geminiPrompt" in store[STORAGE_KEY], false);

// 6. Serialized stats/log writes do not lose concurrent updates
await Promise.all([
  bumpStats({ cloud: 1 }),
  bumpStats({ cloud: 1 }),
  bumpStats({ local: 1 }),
  bumpStats({ fail: 1 }),
]);
const finalStats = await getStats();
assert.equal(finalStats.cloud, 2);
assert.equal(finalStats.local, 1);
assert.equal(finalStats.fail, 1);

await Promise.all(Array.from({ length: 10 }, (_, i) => pushLog({ n: i })));
assert.equal((await readLog()).length, 10);

console.log("PASS: self-check-config (defaults, vault, migration, parser, request builder, concurrent stats/log)");
