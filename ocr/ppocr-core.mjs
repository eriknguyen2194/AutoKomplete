/**
 * PaddleOCR / PP-OCRv5 core - chạy bằng ONNX Runtime (web hoặc node).
 *
 * Module này KHÔNG tự nạp onnxruntime, cũng không phụ thuộc DOM: mọi phụ thuộc
 * được truyền vào qua `createOcrEngine({ ort, ... })` để cùng một code chạy ở
 * browser (onnxruntime-web, trong offscreen document) và ở Node (test).
 *
 * Đầu vào ảnh luôn là ảnh thô dạng { data, width, height } với data là RGBA
 * hoặc RGB (Uint8ClampedArray / Uint8Array / Array).
 *
 * Pipeline: nhận diện trực tiếp dòng captcha (recognition + tuỳ chọn TTA).
 */

const REC_IMG_H = 48;

/* ------------------------------------------------------------------ */
/* Tiện ích ảnh                                                        */
/* ------------------------------------------------------------------ */

/** Chuẩn hoá ảnh đầu vào thành Uint8Array RGB (3 byte/pixel). */
export function toRgb(image) {
  const { data, width, height } = image || {};
  if (!data || !width || !height) throw new Error("Ảnh không hợp lệ (thiếu data/width/height)");
  const n = width * height;
  if (data.length === n * 3) {
    return data instanceof Uint8Array ? data : Uint8Array.from(data);
  }
  if (data.length !== n * 4) {
    throw new Error(`Ảnh không hợp lệ (${data.length} byte cho ${width}x${height})`);
  }
  const out = new Uint8Array(n * 3);
  for (let i = 0, j = 0; i < n; i++, j += 4) {
    const a = data[j + 3];
    if (a === 255) {
      out[i * 3] = data[j];
      out[i * 3 + 1] = data[j + 1];
      out[i * 3 + 2] = data[j + 2];
    } else {
      // Trộn alpha lên nền trắng để captcha PNG trong suốt không bị đen.
      const inv = 255 - a;
      out[i * 3] = ((data[j] * a + 255 * inv + 127) / 255) | 0;
      out[i * 3 + 1] = ((data[j + 1] * a + 255 * inv + 127) / 255) | 0;
      out[i * 3 + 2] = ((data[j + 2] * a + 255 * inv + 127) / 255) | 0;
    }
  }
  return out;
}

/** Resize song tuyến tính trên ảnh RGB. */
function resizeRgb(src, sw, sh, dw, dh) {
  if (sw === dw && sh === dh) return src;
  const out = new Uint8Array(dw * dh * 3);
  const xr = sw / dw;
  const yr = sh / dh;
  for (let y = 0; y < dh; y++) {
    let fy = (y + 0.5) * yr - 0.5;
    if (fy < 0) fy = 0;
    const y0 = fy | 0;
    const y1 = y0 + 1 < sh ? y0 + 1 : sh - 1;
    const wy = fy - y0;
    for (let x = 0; x < dw; x++) {
      let fx = (x + 0.5) * xr - 0.5;
      if (fx < 0) fx = 0;
      const x0 = fx | 0;
      const x1 = x0 + 1 < sw ? x0 + 1 : sw - 1;
      const wx = fx - x0;
      const i00 = (y0 * sw + x0) * 3;
      const i01 = (y0 * sw + x1) * 3;
      const i10 = (y1 * sw + x0) * 3;
      const i11 = (y1 * sw + x1) * 3;
      const o = (y * dw + x) * 3;
      for (let c = 0; c < 3; c++) {
        const top = src[i00 + c] * (1 - wx) + src[i01 + c] * wx;
        const bot = src[i10 + c] * (1 - wx) + src[i11 + c] * wx;
        out[o + c] = (top * (1 - wy) + bot * wy + 0.5) | 0;
      }
    }
  }
  return out;
}

/** Độ sáng trung bình (0-255). */
function meanLuma(rgb, w, h) {
  let sum = 0;
  for (let i = 0; i < w * h; i++) {
    sum += (rgb[i * 3] * 299 + rgb[i * 3 + 1] * 587 + rgb[i * 3 + 2] * 114) / 1000;
  }
  return sum / (w * h);
}

/** Đảo màu (captcha nền tối -> nền sáng). */
function invertRgb(rgb) {
  const out = new Uint8Array(rgb.length);
  for (let i = 0; i < rgb.length; i++) out[i] = 255 - rgb[i];
  return out;
}

/** Thêm viền trắng quanh ảnh. */
function padRgb(src, w, h, pad, color = 255) {
  const nw = w + pad * 2;
  const nh = h + pad * 2;
  const out = new Uint8Array(nw * nh * 3).fill(color);
  for (let y = 0; y < h; y++) {
    out.set(src.subarray(y * w * 3, (y + 1) * w * 3), ((y + pad) * nw + pad) * 3);
  }
  return { rgb: out, w: nw, h: nh };
}

/** Lọc trung vị 3x3 (khử nhiễu hạt trên captcha). */
function median3(src, w, h) {
  const out = new Uint8Array(src.length);
  const buf = new Uint8Array(9);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      for (let c = 0; c < 3; c++) {
        let k = 0;
        for (let dy = -1; dy <= 1; dy++) {
          const ny = y + dy < 0 ? 0 : y + dy >= h ? h - 1 : y + dy;
          for (let dx = -1; dx <= 1; dx++) {
            const nx = x + dx < 0 ? 0 : x + dx >= w ? w - 1 : x + dx;
            buf[k++] = src[(ny * w + nx) * 3 + c];
          }
        }
        // sắp xếp 9 phần tử (insertion sort)
        for (let i = 1; i < 9; i++) {
          const v = buf[i];
          let j = i - 1;
          while (j >= 0 && buf[j] > v) {
            buf[j + 1] = buf[j];
            j--;
          }
          buf[j + 1] = v;
        }
        out[(y * w + x) * 3 + c] = buf[4];
      }
    }
  }
  return out;
}

/** Xám hoá + kéo giãn tương phản theo min/max, trả về ảnh 3 kênh. */
function grayStretch(src, w, h) {
  const n = w * h;
  const gray = new Uint8Array(n);
  let min = 255;
  let max = 0;
  for (let i = 0; i < n; i++) {
    const g = (src[i * 3] * 299 + src[i * 3 + 1] * 587 + src[i * 3 + 2] * 114) / 1000;
    const v = g | 0;
    gray[i] = v;
    if (v < min) min = v;
    if (v > max) max = v;
  }
  const span = Math.max(1, max - min);
  const out = new Uint8Array(n * 3);
  for (let i = 0; i < n; i++) {
    const v = Math.min(255, Math.max(0, ((gray[i] - min) * 255) / span)) | 0;
    out[i * 3] = v;
    out[i * 3 + 1] = v;
    out[i * 3 + 2] = v;
  }
  return out;
}

/* ------------------------------------------------------------------ */
/* Tiền xử lý                                                          */
/* ------------------------------------------------------------------ */

function prepRec(rgb, w, h, { imgH = REC_IMG_H, maxW = 640 } = {}) {
  const ratio = w / h;
  let rw = Math.round(imgH * ratio);
  if (rw < 1) rw = 1;
  if (rw > maxW) rw = maxW;
  const resized = resizeRgb(rgb, w, h, rw, imgH);
  const area = imgH * rw;
  const data = new Float32Array(3 * area);
  for (let i = 0; i < area; i++) {
    for (let c = 0; c < 3; c++) {
      data[c * area + i] = (resized[i * 3 + c] / 255 - 0.5) / 0.5;
    }
  }
  return { data, dims: [1, 3, imgH, rw] };
}

/* ------------------------------------------------------------------ */
/* Hậu xử lý                                                           */
/* ------------------------------------------------------------------ */

/** Giải mã CTC: bỏ blank (0), gộp ký tự lặp. */
export function ctcDecode(flat, T, C, chars) {
  let prev = -1;
  let text = "";
  const scores = [];
  for (let t = 0; t < T; t++) {
    let best = -1;
    let bi = 0;
    const off = t * C;
    for (let c = 0; c < C; c++) {
      const v = flat[off + c];
      if (v > best) {
        best = v;
        bi = c;
      }
    }
    if (bi !== 0 && bi !== prev) {
      const ch = bi <= chars.length ? chars[bi - 1] : " ";
      text += ch;
      scores.push(best);
    }
    prev = bi;
  }
  const score = scores.length ? scores.reduce((a, b) => a + b, 0) / scores.length : 0;
  return { text, score };
}

/* ------------------------------------------------------------------ */
/* Engine                                                              */
/* ------------------------------------------------------------------ */

function toBytes(src) {
  if (src instanceof Uint8Array) return src;
  if (src instanceof ArrayBuffer) return new Uint8Array(src);
  return src;
}

export function parseDict(text) {
  const lines = String(text).split(/\r?\n/);
  while (lines.length && lines[lines.length - 1] === "") lines.pop();
  return lines;
}

/**
 * @param {object} opts
 * @param {object} opts.ort            onnxruntime (web hoặc node)
 * @param {Uint8Array|string} opts.rec  model rec (bytes hoặc URL)
 * @param {string} opts.dict            nội dung file dict
 * @param {number} [opts.maxWidth]      chiều rộng tối đa khi rec (mặc định 640)
 * @param {(msg: string, data?: any) => void} [opts.log]
 */
export function createOcrEngine(opts) {
  const { ort, dict, maxWidth = 640, log = () => {} } = opts || {};
  if (!ort) throw new Error("Thiếu onnxruntime");
  const chars = parseDict(dict);

  let recSession = null;
  let loading = null;
  const stats = { recMs: 0, calls: 0 };

  async function createSession(src, label) {
    const t0 = Date.now();
    const bytes = toBytes(src);
    const base = { graphOptimizationLevel: "all", executionMode: "sequential" };
    const eps = opts.executionProviders;
    let session;
    if (eps && eps.length) {
      try {
        session = await ort.InferenceSession.create(bytes, { ...base, executionProviders: eps });
      } catch (e) {
        log(`[ppocr] ${label}: backend ${eps.join(",")} lỗi (${e.message}), dùng backend mặc định`);
      }
    }
    if (!session) session = await ort.InferenceSession.create(bytes, base);
    log(`[ppocr] ${label} sẵn sàng (${Date.now() - t0}ms)`);
    return session;
  }

  async function load() {
    if (recSession) return;
    if (loading) return loading;
    loading = (async () => {
      recSession = await createSession(opts.rec, "rec");
    })();
    try {
      await loading;
    } finally {
      loading = null;
    }
  }

  async function runRec(rgb, w, h, imgH = REC_IMG_H) {
    const t0 = Date.now();
    const { data, dims } = prepRec(rgb, w, h, { maxW: maxWidth, imgH });
    const input = new ort.Tensor("float32", data, dims);
    const feeds = { [recSession.inputNames[0]]: input };
    const out = await recSession.run(feeds);
    const res = out[recSession.outputNames[0]];
    const dimsOut = res.dims;
    const T = dimsOut[dimsOut.length - 2];
    const C = dimsOut[dimsOut.length - 1];
    stats.recMs += Date.now() - t0;
    return ctcDecode(res.data, T, C, chars);
  }

  /**
   * Nhận diện text trong ảnh captcha một dòng.
   * @param {{data: Uint8ClampedArray|Uint8Array, width:number, height:number}} image
   * @param {{tta?: boolean, autoInvert?: boolean, join?: "none"|"space"|"newline"}} [options]
   */
  async function recognize(image, options = {}) {
    await load();
    const t0 = Date.now();
    const join = options.join || "none";
    const rgb = toRgb(image);
    const w = image.width;
    const h = image.height;

    const lines = [];
    const candidates = [];
    const variants = [];
    const bright = meanLuma(rgb, w, h);
    const base = bright < 110 && options.autoInvert !== false ? invertRgb(rgb) : rgb;
    variants.push({ rgb: base, w, h, tag: "base" });
    if (options.tta) {
      const pad = Math.max(4, Math.round(h * 0.08));
      const p = padRgb(base, w, h, pad);
      variants.push({ rgb: p.rgb, w: p.w, h: p.h, tag: "pad" });
      variants.push({ rgb: grayStretch(base, w, h), w, h, tag: "gray" });
      variants.push({ rgb: median3(base, w, h), w, h, tag: "med" });
    }
    for (const v of variants) {
      const r = await runRec(v.rgb, v.w, v.h, v.imgH);
      r.tag = v.tag;
      if (r.text) candidates.push(r);
    }
    if (candidates.length) {
      candidates.sort((a, b) => b.score - a.score || b.text.length - a.text.length);
      const best = candidates[0];
      lines.push({ text: best.text, score: best.score, box: { x: 0, y: 0, w, h }, tag: best.tag });
    }

    stats.calls++;
    const sep = join === "space" ? " " : join === "newline" ? "\n" : join === "none" ? "" : String(join || "");
    const text = lines.map((l) => l.text).join(sep).trim();
    return {
      text,
      lines,
      ms: Date.now() - t0,
      recMs: stats.recMs,
    };
  }

  return {
    load,
    recognize,
    get chars() {
      return chars;
    },
    get ready() {
      return !!recSession;
    },
    async dispose() {
      await recSession?.release?.();
      recSession = null;
    },
  };
}

export const __internal = { resizeRgb, prepRec };
