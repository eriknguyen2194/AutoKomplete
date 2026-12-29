/**
 * Service worker: điều phối giải captcha theo kiến trúc hybrid.
 *
 *   Gemini (cloud)  ──(lỗi/timeout/không có key)──▶  PP-OCRv5 ONNX (máy)
 *
 * Mọi kết quả trả về UI đều ở dạng chuỗi text đã chuẩn hoá: { ok, text, engine }.
 */

import {
  DEFAULT_PROMPT,
  getSettings,
  setSettings,
  getApiKey,
  buildGeminiRequest,
  parseGeminiModels,
  bumpStats,
  pushLog,
  normalizeCaptcha,
  withTimeout,
  GEMINI_ENDPOINT,
} from "./shared/config.js";

const OFFSCREEN_URL = "offscreen.html";
const LOCAL_TIMEOUT_MS = 25000;
const WARM_TIMEOUT_MS = 60000;

let creatingOffscreen = null;
let localWarm = null;

/* ------------------------------------------------------------------ */
/* Offscreen document (nơi chạy ONNX)                                  */
/* ------------------------------------------------------------------ */

async function hasOffscreen() {
  if (chrome.runtime.getContexts) {
    const list = await chrome.runtime.getContexts({ contextTypes: ["OFFSCREEN_DOCUMENT"] });
    return list.length > 0;
  }
  return !!(await chrome.offscreen.hasDocument?.());
}

async function ensureOffscreen() {
  if (await hasOffscreen()) return;
  if (creatingOffscreen) return creatingOffscreen;
  creatingOffscreen = chrome.offscreen
    .createDocument({
      url: OFFSCREEN_URL,
      reasons: ["WORKERS"],
      justification: "Chạy PP-OCRv5 ONNX cục bộ để giải captcha khi không dùng được cloud",
    })
    .catch((e) => {
      // Đã tồn tại (đua giữa 2 lần gọi) thì bỏ qua.
      if (!/single offscreen/i.test(e?.message || "")) throw e;
    })
    .finally(() => {
      creatingOffscreen = null;
    });
  return creatingOffscreen;
}

async function offscreenCall(type, payload = {}, timeoutMs = LOCAL_TIMEOUT_MS) {
  await ensureOffscreen();
  let lastErr;
  for (let i = 0; i < 6; i++) {
    try {
      const res = await withTimeout(
        chrome.runtime.sendMessage({ target: "offscreen", type, ...payload }),
        timeoutMs,
        "local-timeout",
      );
      if (!res) throw new Error("Offscreen không phản hồi");
      return res;
    } catch (e) {
      lastErr = e;
      if (!/receiving end does not exist/i.test(e?.message || "") || i === 5) throw e;
      await new Promise((r) => setTimeout(r, 120));
    }
  }
  throw lastErr;
}

/** Nạp trước model ONNX (gọi từ popup hoặc lần giải đầu tiên). */
async function warmLocal() {
  if (localWarm && !(await hasOffscreen())) localWarm = null;
  if (!localWarm) {
    localWarm = offscreenCall("warm", {}, WARM_TIMEOUT_MS)
      .then((res) => {
        if (!res.ok) throw new Error(res.error || "Không nạp được model");
        return res;
      })
      .catch((e) => {
        localWarm = null;
        throw e;
      });
  }
  return localWarm;
}

/* ------------------------------------------------------------------ */
/* Backend 1: Gemini                                                   */
/* ------------------------------------------------------------------ */

function geminiErrorMessage(status, detail) {
  const d = (detail || "").toLowerCase();
  if (status === 400 && d.includes("api key not valid")) return "Gemini API key không hợp lệ";
  if (status === 400 && d.includes("api_key_invalid")) return "Gemini API key không hợp lệ";
  if (status === 403) return "Gemini từ chối truy cập (kiểm tra API key / quyền dự án)";
  if (status === 404) return "Không tìm thấy model Gemini đã chọn";
  if (status === 429) return "Gemini quá tải / hết hạn mức (429)";
  if (status >= 500) return `Gemini lỗi máy chủ (${status})`;
  return detail || `Gemini lỗi ${status}`;
}

async function geminiFetch(url, { method = "GET", apiKey, body, timeoutMs }) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  let res;
  try {
    const headers = { "x-goog-api-key": apiKey };
    if (body !== undefined) headers["Content-Type"] = "application/json";
    res = await fetch(url, {
      method,
      headers,
      body: body !== undefined ? JSON.stringify(body) : undefined,
      signal: ctrl.signal,
    });
  } catch (e) {
    const timedOut = e.name === "AbortError";
    const err = new Error(timedOut ? "Gemini quá thời gian chờ" : `Không gọi được Gemini: ${e.message}`);
    err.code = timedOut ? "cloud-timeout" : "cloud-network";
    throw err;
  } finally {
    clearTimeout(timer);
  }
  if (!res.ok) {
    const payload = await res.json().catch(() => null);
    const err = new Error(geminiErrorMessage(res.status, payload?.error?.message || ""));
    err.code = `cloud-${res.status}`;
    err.status = res.status;
    throw err;
  }
  return res.json().catch(() => null);
}

async function solveWithGemini(image, s, apiKey, { prompt = DEFAULT_PROMPT } = {}) {
  if (!apiKey) {
    const err = new Error("Chưa nhập Gemini API key");
    err.code = "no-key";
    throw err;
  }
  const { modelId, body } = buildGeminiRequest(image, s.geminiModel, { prompt });
  if (!modelId) {
    const err = new Error("Chưa nhập model Gemini");
    err.code = "no-model";
    throw err;
  }
  const url = `${GEMINI_ENDPOINT}/${encodeURIComponent(modelId)}:generateContent`;
  const t0 = Date.now();
  const data = await geminiFetch(url, { method: "POST", apiKey, body, timeoutMs: s.cloudTimeoutMs });
  const candidate = data?.candidates?.[0];
  if (!candidate) {
    const blocked = data?.promptFeedback?.blockReason;
    const err = new Error(blocked ? `Gemini chặn nội dung (${blocked})` : "Gemini không trả về kết quả");
    err.code = "cloud-empty";
    throw err;
  }
  const raw = (candidate.content?.parts || [])
    .map((p) => (typeof p.text === "string" ? p.text : ""))
    .join("")
    .trim();

  const text = normalizeCaptcha(raw, { alnumOnly: s.alnumOnly });
  if (!text) {
    const err = new Error(
      candidate.finishReason === "MAX_TOKENS" ? "Gemini trả về rỗng (hết token)" : "Gemini không đọc được ký tự nào",
    );
    err.code = "cloud-blank";
    throw err;
  }
  return { text, engine: "gemini", ms: Date.now() - t0, raw };
}

async function fetchGeminiModels(s, apiKey) {
  if (!apiKey) {
    const err = new Error("Chưa nhập Gemini API key");
    err.code = "no-key";
    throw err;
  }
  const data = await geminiFetch(`${GEMINI_ENDPOINT}?pageSize=1000`, { apiKey, timeoutMs: s.cloudTimeoutMs });
  const models = parseGeminiModels(data);
  await setSettings({ fetchedModels: models });
  return models;
}

/* ------------------------------------------------------------------ */
/* Backend 2: PP-OCRv5 ONNX (máy)                                      */
/* ------------------------------------------------------------------ */

async function solveWithLocal(image, s) {
  const t0 = Date.now();
  let res;
  try {
    res = await offscreenCall("ocr", { image, tta: s.tta });
  } catch (e) {
    const err = new Error(
      e.message === "local-timeout" ? "PP-OCRv5 quá thời gian chờ" : `PP-OCRv5 lỗi: ${e.message}`,
    );
    err.code = "local-error";
    throw err;
  }
  if (!res.ok) {
    const err = new Error(res.error || "PP-OCRv5 không đọc được ảnh");
    err.code = "local-error";
    throw err;
  }
  const text = normalizeCaptcha(res.text, { alnumOnly: s.alnumOnly });
  if (!text) {
    const err = new Error("PP-OCRv5 không đọc được ký tự nào");
    err.code = "local-blank";
    throw err;
  }
  return { text, engine: "local", ms: Date.now() - t0, score: res.score, raw: res.raw };
}

/* ------------------------------------------------------------------ */
/* Điều phối                                                           */
/* ------------------------------------------------------------------ */

/**
 * Giải một ảnh captcha.
 * @param {string} image data URL (hoặc base64 thuần)
 * @param {{mode?: "auto"|"cloud"|"local", source?: string}} [opts]
 * @returns {Promise<{ok: boolean, text?: string, engine?: string, ms?: number, attempts: any[], error?: string}>}
 */
async function solveCaptcha(image, opts = {}) {
  if (!image) return { ok: false, attempts: [], error: "Thiếu ảnh captcha" };
  const s = await getSettings();
  const mode = opts.mode || s.mode;
  const apiKey = mode === "local" ? "" : await getApiKey();
  const order =
    mode === "local" ? ["local"] : mode === "cloud" ? ["cloud"] : apiKey ? ["cloud", "local"] : ["local"];
  const attempts = [];

  for (const backend of order) {
    try {
      const out = backend === "cloud" ? await solveWithGemini(image, s, apiKey) : await solveWithLocal(image, s);
      attempts.push({ backend, ok: true, ms: out.ms });
      await bumpStats(backend === "cloud" ? { cloud: 1, lastMs: out.ms } : { local: 1, lastMs: out.ms });
      if (s.debug) await pushLog({ ok: true, backend, text: out.text, ms: out.ms, src: opts.source });
      return { ok: true, text: out.text, engine: out.engine, ms: out.ms, attempts };
    } catch (e) {
      attempts.push({ backend, ok: false, code: e.code || "error", error: e.message });
      if (s.debug) await pushLog({ ok: false, backend, error: e.message, src: opts.source });
      // Lỗi cấu hình (chưa có key / key sai) vẫn nên thử backend còn lại,
      // trừ khi người dùng chỉ định rõ chỉ dùng cloud.
      if (backend === "cloud" && e.code === "no-key" && mode === "cloud") break;
    }
  }

  await bumpStats({ fail: 1 });
  const last = attempts[attempts.length - 1];
  return { ok: false, attempts, error: last?.error || "Không giải được captcha" };
}

/* ------------------------------------------------------------------ */
/* Tab: giải captcha đang hiển thị                                     */
/* ------------------------------------------------------------------ */

const CONTENT_FILE = "content/captcha.js";

async function solveInTab(tabId) {
  try {
    await chrome.scripting.executeScript({ target: { tabId, allFrames: true }, files: [CONTENT_FILE] });
    const frames = await chrome.scripting.executeScript({
      target: { tabId, allFrames: true },
      func: () => globalThis.__autoKomplete?.solveNow(),
    });
    const results = frames.map((f) => f?.result).filter(Boolean);
    const hit = results.find((r) => r.ok);
    if (hit) return hit;
    return (
      results.find((r) => r.error && !/không tìm thấy captcha/i.test(r.error)) ||
      results[0] ||
      { ok: false, error: "Không tìm thấy captcha trên trang này" }
    );
  } catch (e) {
    return { ok: false, error: `Không thể chạy trên trang này (${e.message})` };
  }
}

/* ------------------------------------------------------------------ */
/* Message router                                                      */
/* ------------------------------------------------------------------ */

function reply(promise, sendResponse) {
  promise
    .then((r) => sendResponse(r))
    .catch((e) => sendResponse({ ok: false, error: e?.message || String(e) }));
  return true;
}

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (!msg || msg.target === "offscreen") return; // của popup/offscreen, không xử lý ở đây

  switch (msg.type) {
    case "SOLVE":
      return reply(
        solveCaptcha(msg.image, { mode: msg.mode, source: msg.source || sender?.tab?.url }).then(async (r) => {
          try {
            await chrome.action.setBadgeText({ text: r.ok ? "" : "!" });
            await chrome.action.setBadgeBackgroundColor({ color: "#c0392b" });
          } catch {
            /* badge lỗi không quan trọng */
          }
          return r;
        }),
        sendResponse,
      );

    case "WARM_LOCAL":
      return reply(warmLocal().then(() => ({ ok: true })), sendResponse);

    case "TEST_CLOUD": {
      if (sender?.tab) {
        sendResponse({ ok: false, error: "Forbidden" });
        return;
      }
      // 1x1 PNG + prompt tối giản: kiểm tra key + model + multimodal có gọi được không.
      const px =
        "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFAAH/q842iQAAAABJRU5ErkJggg==";
      return reply(
        Promise.all([getSettings(), getApiKey()]).then(([s, apiKey]) =>
          solveWithGemini(px, { ...s, alnumOnly: false }, apiKey, { prompt: "Reply OK" }).then(
            () => ({ ok: true }),
            (e) => ({ ok: false, error: e.message, code: e.code }),
          ),
        ),
        sendResponse,
      );
    }

    case "FETCH_MODELS":
      if (sender?.tab) {
        sendResponse({ ok: false, error: "Forbidden" });
        return;
      }
      return reply(
        Promise.all([getSettings(), getApiKey()]).then(([s, apiKey]) =>
          fetchGeminiModels(s, apiKey).then(
            (models) => ({ ok: true, models }),
            (e) => ({ ok: false, error: e.message, code: e.code }),
          ),
        ),
        sendResponse,
      );

    case "SOLVE_TAB":
      if (sender?.tab) {
        sendResponse({ ok: false, error: "Forbidden" });
        return;
      }
      return reply(
        (async () => {
          const tabId = msg.tabId ?? (await chrome.tabs.query({ active: true, currentWindow: true }))[0]?.id;
          if (!tabId) return { ok: false, error: "Không tìm thấy tab đang mở" };
          const res = await solveInTab(tabId);
          return res?.ok
            ? { ok: true, text: res.text, engine: res.engine, filled: !!res.filled }
            : { ok: false, error: res?.error || "Không tìm thấy captcha trên trang này" };
        })(),
        sendResponse,
      );

    case "GET_SETTINGS":
      return reply(getSettings().then((s) => ({ ok: true, settings: s })), sendResponse);

    default:
      return;
  }
});

chrome.runtime.onInstalled.addListener(async () => {
  await getApiKey(); // chuyển API key cũ (nếu có) sang kho mã hoá
  const s = await getSettings();
  await setSettings(s); // ghi mặc định lần đầu
});

// Nạp sẵn ONNX khi trình duyệt khởi động để lần giải đầu không phải chờ model.
chrome.runtime.onStartup?.addListener(() => {
  getSettings()
    .then((s) => (s.mode === "cloud" ? null : warmLocal()))
    .catch(() => {});
});
