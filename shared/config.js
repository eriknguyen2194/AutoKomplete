/**
 * Cấu hình & tiện ích dùng chung (ES module) cho background, popup, offscreen.
 *
 * Không đặt API key mặc định ở đây: key do người dùng nhập trong popup và lưu
 * bằng chrome.storage.local (không sync lên tài khoản Google).
 */

export const STORAGE_KEY = "autoKompleteSettings";
export const KEY_VAULT_KEY = "autoKompleteApiKeyVault";
export const STATS_KEY = "autoKompleteStats";
export const LOG_KEY = "autoKompleteLog";

/** Dòng model Gemini mặc định trước khi fetch theo API key. */
export const GEMINI_MODELS = [
  "gemini-3.5-flash-lite",
  "gemini-helium",
];

export const GEMINI_ENDPOINT = "https://generativelanguage.googleapis.com/v1beta/models";

export const DEFAULT_PROMPT = "Return only the exact captcha characters, case-sensitive. Empty string if none.";

export const DEFAULTS = {
  /** auto = thử cloud trước rồi tới ONNX cục bộ; cloud = chỉ Gemini; local = chỉ ONNX */
  mode: "local",
  geminiModel: "gemini-3.5-flash-lite",
  fetchedModels: [],
  /** Thời gian chờ Gemini trước khi coi như lỗi và fallback (ms) */
  cloudTimeoutMs: 12000,
  /** Bật TTA (chạy nhiều biến thể tiền xử lý, chọn kết quả điểm cao nhất) */
  tta: true,
  /** Chỉ giữ chữ + số trong kết quả (đúng cho hầu hết captcha) */
  alnumOnly: true,
  /** Content script tự giải khi phát hiện captcha mới trên trang */
  autoSolve: true,
  /** Tự điền vào ô input captcha */
  autoFill: true,
  /** Tự bấm nút gửi/đăng nhập sau khi điền (mặc định tắt) */
  autoSubmit: false,
  /** Giới hạn số lần tự giải mỗi phút trên một trang */
  maxPerMinute: 12,
  debug: false,
};

/* ------------------------------------------------------------------ */
/* Kho API key cục bộ (SHA-256 KDF/integrity + AES-256-GCM)           */
/* ------------------------------------------------------------------ */

const enc = new TextEncoder();
const dec = new TextDecoder();

function toB64(bytes) {
  let bin = "";
  for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
  return btoa(bin);
}

function fromB64(str) {
  const bin = atob(str);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

export async function sha256Hex(text) {
  const buf = await crypto.subtle.digest("SHA-256", enc.encode(String(text)));
  return Array.from(new Uint8Array(buf), (b) => b.toString(16).padStart(2, "0")).join("");
}

function defaultVaultSecret() {
  return globalThis.chrome?.runtime?.id || "autokomplete-local";
}

// shortcut: key derives from extension runtime ID + random salt (protects against plaintext/sync/content leaks, not local DevTools access)
async function deriveAesKey(saltBytes, secret) {
  const prefix = enc.encode(`AutoKomplete:v1:${secret}:`);
  const material = new Uint8Array(prefix.length + saltBytes.length);
  material.set(prefix, 0);
  material.set(saltBytes, prefix.length);
  const raw = await crypto.subtle.digest("SHA-256", material);
  return crypto.subtle.importKey("raw", raw, { name: "AES-GCM" }, false, ["encrypt", "decrypt"]);
}

export async function encryptApiKey(plain, secret = defaultVaultSecret()) {
  if (!plain) return null;
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const key = await deriveAesKey(salt, secret);
  const ct = await crypto.subtle.encrypt({ name: "AES-GCM", iv }, key, enc.encode(plain));
  return {
    v: 1,
    kdf: "SHA-256",
    alg: "AES-256-GCM",
    sha256: await sha256Hex(plain),
    salt: toB64(salt),
    iv: toB64(iv),
    ct: toB64(new Uint8Array(ct)),
  };
}

export async function decryptApiKey(vault, secret = defaultVaultSecret()) {
  if (!vault || vault.v !== 1 || !vault.salt || !vault.iv || !vault.ct) {
    throw new Error("Vault API key không hợp lệ");
  }
  const key = await deriveAesKey(fromB64(vault.salt), secret);
  const buf = await crypto.subtle.decrypt({ name: "AES-GCM", iv: fromB64(vault.iv) }, key, fromB64(vault.ct));
  const plain = dec.decode(buf);
  if (vault.sha256 && (await sha256Hex(plain)) !== vault.sha256) {
    throw new Error("Mã kiểm tra SHA-256 của API key không khớp");
  }
  return plain;
}

async function migrateLegacyApiKey() {
  const { [STORAGE_KEY]: saved } = await chrome.storage.local.get(STORAGE_KEY);
  if (!saved || !Object.hasOwn(saved, "geminiApiKey")) return;
  const legacy = typeof saved.geminiApiKey === "string" ? saved.geminiApiKey.trim() : "";
  const rest = { ...saved };
  delete rest.geminiApiKey;
  if (legacy) {
    const vault = await encryptApiKey(legacy);
    await chrome.storage.local.set({ [STORAGE_KEY]: rest, [KEY_VAULT_KEY]: vault });
  } else {
    await chrome.storage.local.set({ [STORAGE_KEY]: rest });
  }
}

export async function getApiKey() {
  await migrateLegacyApiKey();
  const { [KEY_VAULT_KEY]: vault } = await chrome.storage.local.get(KEY_VAULT_KEY);
  if (!vault) return "";
  try {
    return await decryptApiKey(vault);
  } catch (e) {
    console.warn("[autokomplete] Không giải mã được API key:", e?.message || e);
    return "";
  }
}

export async function getApiKeyMeta() {
  await migrateLegacyApiKey();
  const { [KEY_VAULT_KEY]: vault } = await chrome.storage.local.get(KEY_VAULT_KEY);
  return { hasKey: Boolean(vault?.ct), sha256: vault?.sha256 || "" };
}

export async function setApiKey(rawKey) {
  const key = String(rawKey || "").trim();
  const { [STORAGE_KEY]: saved } = await chrome.storage.local.get(STORAGE_KEY);
  const stripLegacy = saved && Object.hasOwn(saved, "geminiApiKey");
  const rest = stripLegacy ? { ...saved } : null;
  if (rest) delete rest.geminiApiKey;

  if (!key) {
    await chrome.storage.local.remove(KEY_VAULT_KEY);
    if (rest) await chrome.storage.local.set({ [STORAGE_KEY]: rest });
    return { hasKey: false, sha256: "" };
  }
  const vault = await encryptApiKey(key);
  const payload = { [KEY_VAULT_KEY]: vault };
  if (rest) payload[STORAGE_KEY] = rest;
  await chrome.storage.local.set(payload);
  return { hasKey: true, sha256: vault.sha256 };
}

export function parseGeminiModels(payload) {
  const models = Array.isArray(payload?.models) ? payload.models : [];
  const seen = new Set();
  const out = [];
  for (const m of models) {
    const methods = m?.supportedGenerationMethods;
    if (!Array.isArray(methods) || !methods.includes("generateContent")) continue;
    const id = String(m?.name || "").replace(/^models\//, "").trim();
    if (!id || /embedding|aqa|-tts\b/i.test(id) || seen.has(id)) continue;
    seen.add(id);
    out.push(id);
  }
  return out;
}

export function buildGeminiRequest(image, rawModelId, { prompt = DEFAULT_PROMPT } = {}) {
  const modelId = String(rawModelId || DEFAULTS.geminiModel).replace(/^models\//, "").trim();
  const { base64, mime } = dataUrlToBase64(image);
  const generationConfig = {
    mediaResolution: "MEDIA_RESOLUTION_LOW",
    candidateCount: 1,
  };
  if (/^gemini-2\.5-flash/.test(modelId)) {
    generationConfig.thinkingConfig = { thinkingBudget: 0 };
    generationConfig.maxOutputTokens = 64;
  } else if (/^(?:gemini-3|gemini-helium)/.test(modelId)) {
    generationConfig.thinkingConfig = { thinkingLevel: "MINIMAL" };
    generationConfig.maxOutputTokens = 64;
  } else if (/^gemini-4-(?:neon|carbon|hydrogen)/.test(modelId)) {
    generationConfig.thinkingConfig = { thinkingLevel: "LOW" };
    generationConfig.maxOutputTokens = 1024;
  } else {
    generationConfig.maxOutputTokens = 512;
  }

  return {
    modelId,
    body: {
      contents: [
        {
          role: "user",
          parts: [{ text: prompt }, { inline_data: { mime_type: mime, data: base64 } }],
        },
      ],
      generationConfig,
      safetySettings: [
        "HARM_CATEGORY_HARASSMENT",
        "HARM_CATEGORY_HATE_SPEECH",
        "HARM_CATEGORY_SEXUALLY_EXPLICIT",
        "HARM_CATEGORY_DANGEROUS_CONTENT",
      ].map((category) => ({ category, threshold: "BLOCK_NONE" })),
    },
  };
}

export async function getSettings() {
  const { [STORAGE_KEY]: saved } = await chrome.storage.local.get(STORAGE_KEY);
  const merged = { ...DEFAULTS, ...(saved || {}) };
  delete merged.geminiApiKey;
  delete merged.geminiPrompt;
  return merged;
}

export async function setSettings(patch) {
  const cleanPatch = { ...(patch || {}) };
  if (Object.hasOwn(cleanPatch, "geminiApiKey")) {
    await setApiKey(cleanPatch.geminiApiKey);
    delete cleanPatch.geminiApiKey;
  }
  const current = await getSettings();
  const next = { ...current, ...cleanPatch };
  delete next.geminiApiKey;
  delete next.geminiPrompt;
  await chrome.storage.local.set({ [STORAGE_KEY]: next });
  return next;
}

export async function getStats() {
  const { [STATS_KEY]: stats } = await chrome.storage.local.get(STATS_KEY);
  return { cloud: 0, local: 0, fail: 0, lastMs: 0, ...(stats || {}) };
}

const STAT_COUNTERS = new Set(["cloud", "local", "fail"]);
let storageQueue = Promise.resolve();
function enqueueStorage(task) {
  const run = storageQueue.then(task, task);
  storageQueue = run.catch(() => {});
  return run;
}

export function bumpStats(patch) {
  return enqueueStorage(async () => {
    const stats = await getStats();
    const next = { ...stats };
    for (const [k, v] of Object.entries(patch)) {
      next[k] = STAT_COUNTERS.has(k) ? (next[k] || 0) + v : v;
    }
    await chrome.storage.local.set({ [STATS_KEY]: next });
    return next;
  });
}

export function pushLog(entry) {
  return enqueueStorage(async () => {
    const { [LOG_KEY]: log } = await chrome.storage.local.get(LOG_KEY);
    const next = [{ t: Date.now(), ...entry }, ...(log || [])].slice(0, 60);
    await chrome.storage.local.set({ [LOG_KEY]: next });
    return next;
  });
}

export async function readLog() {
  const { [LOG_KEY]: log } = await chrome.storage.local.get(LOG_KEY);
  return log || [];
}

/* ------------------------------------------------------------------ */
/* Chuẩn hoá kết quả OCR                                               */
/* ------------------------------------------------------------------ */

/** Đổi ký tự fullwidth (ＡＢ１) về ASCII và bỏ mọi khoảng trắng thừa. */
export function normalizeCaptcha(raw, { alnumOnly = true } = {}) {
  if (!raw) return "";
  let s = String(raw)
    .normalize("NFKC")
    .replace(/[\u200b-\u200d\ufeff]/g, "")
    .replace(/[“”„‟"'`´‘’«»]/g, "")
    .trim();

  // Bỏ tiền tố dạng "captcha:" / "Kết quả:" nếu model tự thêm vào.
  s = s.replace(/^\s*(?:captcha|mã|ma|code|kết quả|ket qua|result)\s*[:：-]\s*/i, "");

  // Chỉ lấy dòng đầu tiên có nội dung.
  s = s.split(/\r?\n/).map((x) => x.trim()).filter(Boolean)[0] || "";

  if (alnumOnly) {
    s = s.replace(/\s+/g, "");
    s = s.replace(/[^0-9A-Za-z]/g, "");
  } else {
    s = s.replace(/\s+/g, " ").trim();
  }
  return s;
}

export function dataUrlToBase64(dataUrl) {
  const m = /^data:([^;,]+)?(?:;base64)?,(.*)$/s.exec(dataUrl || "");
  if (!m) return { base64: dataUrl, mime: "image/png" };
  return { base64: m[2], mime: m[1] || "image/png" };
}

export function withTimeout(promise, ms, label = "timeout") {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(label)), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}
