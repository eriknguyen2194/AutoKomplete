/**
 * Cấu hình & tiện ích dùng chung (ES module) cho background, popup, offscreen.
 *
 * Không đặt API key mặc định ở đây: key do người dùng nhập trong popup và lưu
 * bằng chrome.storage.local (không sync lên tài khoản Google).
 */

export const STORAGE_KEY = "captchaHybridSettings";
export const STATS_KEY = "captchaHybridStats";
export const LOG_KEY = "captchaHybridLog";

/** Dòng model Gemini hỗ trợ. Có thể đổi trong Cài đặt. */
export const GEMINI_MODELS = [
  "gemini-2.5-flash-lite",
  "gemini-2.5-flash",
  "gemini-2.0-flash-lite",
  "gemini-2.0-flash",
];

export const GEMINI_ENDPOINT = "https://generativelanguage.googleapis.com/v1beta/models";

export const DEFAULT_PROMPT = [
  "Bạn là bộ đọc captcha. Ảnh chỉ chứa một chuỗi ký tự ngắn (captcha).",
  "Hãy trả về CHÍNH XÁC chuỗi ký tự nhìn thấy, giữ nguyên chữ hoa/chữ thường và chữ số.",
  "Không thêm lời giải thích, không thêm dấu nháy, không thêm nhãn. Nếu ảnh không có chữ, trả về chuỗi rỗng.",
].join(" ");

export const DEFAULTS = {
  /** auto = thử cloud trước rồi tới ONNX cục bộ; cloud = chỉ Gemini; local = chỉ ONNX */
  mode: "auto",
  geminiApiKey: "",
  geminiModel: "gemini-2.5-flash-lite",
  geminiPrompt: DEFAULT_PROMPT,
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

export async function getSettings() {
  const { [STORAGE_KEY]: saved } = await chrome.storage.local.get(STORAGE_KEY);
  return { ...DEFAULTS, ...(saved || {}) };
}

export async function setSettings(patch) {
  const current = await getSettings();
  const next = { ...current, ...patch };
  await chrome.storage.local.set({ [STORAGE_KEY]: next });
  return next;
}

export async function getStats() {
  const { [STATS_KEY]: stats } = await chrome.storage.local.get(STATS_KEY);
  return { cloud: 0, local: 0, fail: 0, lastMs: 0, ...(stats || {}) };
}

const STAT_COUNTERS = new Set(["cloud", "local", "fail"]);

export async function bumpStats(patch) {
  const stats = await getStats();
  const next = { ...stats };
  for (const [k, v] of Object.entries(patch)) {
    next[k] = STAT_COUNTERS.has(k) ? (next[k] || 0) + v : v;
  }
  await chrome.storage.local.set({ [STATS_KEY]: next });
  return next;
}

export async function pushLog(entry) {
  const { [LOG_KEY]: log } = await chrome.storage.local.get(LOG_KEY);
  const next = [{ t: Date.now(), ...entry }, ...(log || [])].slice(0, 60);
  await chrome.storage.local.set({ [LOG_KEY]: next });
  return next;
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
