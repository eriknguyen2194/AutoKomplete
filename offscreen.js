/**
 * Offscreen document: nơi duy nhất chạy ONNX Runtime Web (PP-OCRv5).
 *
 * Vì sao cần: service worker của MV3 không có DOM/canvas, và trình duyệt không
 * cho nạp code từ CDN vào extension. Vì vậy runtime + model được đóng gói sẵn
 * trong thư mục extension và chạy ở đây (WASM, offline 100%).
 */

import * as ort from "./vendor/ort/ort.wasm.min.mjs";
import { createOcrEngine } from "./ocr/ppocr-core.mjs";

// Trỏ thẳng tới file wasm đã đóng gói (không bao giờ tải từ mạng).
ort.env.wasm.wasmPaths = {
  mjs: chrome.runtime.getURL("vendor/ort/ort-wasm-simd-threaded.mjs"),
  wasm: chrome.runtime.getURL("vendor/ort/ort-wasm-simd-threaded.wasm"),
};
// Chạy đơn luồng trực tiếp trong offscreen (tránh phụ thuộc SharedArrayBuffer / nested worker).
ort.env.wasm.numThreads = 1;
ort.env.wasm.proxy = false;
ort.env.wasm.simd = true;
ort.env.logLevel = "error";

const MODEL_DIR = "models/ppocrv5";
let engine = null;
let enginePromise = null;
let lastError = null;
let loadMs = 0;

async function fetchBytes(path) {
  const res = await fetch(chrome.runtime.getURL(path));
  if (!res.ok) throw new Error(`Không tải được ${path} (${res.status})`);
  return new Uint8Array(await res.arrayBuffer());
}

async function fetchText(path) {
  const res = await fetch(chrome.runtime.getURL(path));
  if (!res.ok) throw new Error(`Không tải được ${path} (${res.status})`);
  return res.text();
}

async function getEngine() {
  if (engine) return engine;
  if (enginePromise) return enginePromise;
  enginePromise = (async () => {
    const t0 = Date.now();
    const [rec, dict] = await Promise.all([fetchBytes(`${MODEL_DIR}/rec.onnx`), fetchText(`${MODEL_DIR}/dict.txt`)]);
    engine = createOcrEngine({
      ort,
      rec,
      dict,
      maxWidth: 640,
      executionProviders: ["wasm"],
      log: (m) => console.debug(m),
    });
    await engine.load();
    loadMs = Date.now() - t0;
    console.info(`[offscreen] English PP-OCRv5 sẵn sàng sau ${loadMs}ms`);
    return engine;
  })().catch((e) => {
    enginePromise = null;
    lastError = e.message;
    throw e;
  });
  return enginePromise;
}

/** data URL / base64 -> ImageData (RGBA). */
async function toImageData(src) {
  if (src && src.data && src.width && src.height) return src;
  if (typeof src !== "string") throw new Error("Ảnh không hợp lệ");
  const url = src.startsWith("data:") ? src : `data:image/png;base64,${src}`;
  const blob = await (await fetch(url)).blob();
  const bmp = await createImageBitmap(blob);
  const canvas = new OffscreenCanvas(bmp.width, bmp.height);
  const ctx = canvas.getContext("2d", { willReadFrequently: true });
  // Tô nền trắng để ảnh PNG nền trong suốt không biến thành nền đen.
  ctx.fillStyle = "#ffffff";
  ctx.fillRect(0, 0, bmp.width, bmp.height);
  ctx.drawImage(bmp, 0, 0);
  const data = ctx.getImageData(0, 0, bmp.width, bmp.height);
  bmp.close?.();
  return data;
}

// Nếu ảnh quá lớn (ảnh chụp màn hình), thu nhỏ để rec không bị chậm.
function downscale(img, maxSide = 1400) {
  const { width: w, height: h } = img;
  if (Math.max(w, h) <= maxSide) return img;
  const scale = maxSide / Math.max(w, h);
  const nw = Math.max(1, Math.round(w * scale));
  const nh = Math.max(1, Math.round(h * scale));
  const src = new OffscreenCanvas(w, h);
  src.getContext("2d").putImageData(img, 0, 0);
  const dst = new OffscreenCanvas(nw, nh);
  const ctx = dst.getContext("2d", { willReadFrequently: true });
  ctx.imageSmoothingQuality = "high";
  ctx.drawImage(src, 0, 0, nw, nh);
  return ctx.getImageData(0, 0, nw, nh);
}

let queue = Promise.resolve();
function enqueue(task) {
  const run = queue.then(task, task);
  queue = run.catch(() => {});
  return run;
}

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  if (!msg || msg.target !== "offscreen") return;

  if (msg.type === "warm") {
    enqueue(async () => {
      try {
        const eng = await getEngine();
        sendResponse({ ok: true, loadMs, chars: eng.chars.length });
      } catch (e) {
        sendResponse({ ok: false, error: e.message });
      }
    });
    return true;
  }

  if (msg.type === "status") {
    sendResponse({
      ok: true,
      ready: !!engine,
      loading: !!enginePromise && !engine,
      loadMs,
      error: lastError,
    });
    return true;
  }

  if (msg.type === "ocr") {
    enqueue(async () => {
      const t0 = Date.now();
      try {
        const eng = await getEngine();
        const raw = await toImageData(msg.image);
        const img = downscale(raw);
        // Captcha là một dòng chữ -> mặc định "line" (nhanh, chính xác hơn det).
        const mode = msg.mode || "line";
        const out = await eng.recognize(img, { mode, tta: msg.tta !== false, join: mode === "line" ? "none" : " " });
        sendResponse({
          ok: true,
          text: out.text,
          raw: out.text,
          score: out.lines?.[0]?.score ?? 0,
          chars: eng.chars.length,
          mode,
          ms: Date.now() - t0,
          lines: out.lines?.map((l) => ({ text: l.text, score: l.score })) ?? [],
        });
      } catch (e) {
        console.warn("[offscreen] OCR lỗi:", e);
        sendResponse({ ok: false, error: e.message });
      }
    });
    return true;
  }
});

// Nạp sẵn khi offscreen được tạo.
getEngine().catch((e) => console.warn("[offscreen] Nạp model lỗi:", e.message));
