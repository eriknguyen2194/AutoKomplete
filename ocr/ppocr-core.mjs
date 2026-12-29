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
 * Pipeline:
 *   - mode "line" (mặc định cho captcha): chỉ chạy recognition trên toàn ảnh.
 *   - mode "auto": ảnh dài/dẹt -> "line"; còn lại -> detect từng dòng rồi rec.
 *   - mode "full": luôn detect rồi rec từng dòng.
 */

const DET_MEAN = [0.485, 0.456, 0.406];
const DET_STD = [0.229, 0.224, 0.225];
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

function cropRgb(src, sw, sh, x, y, w, h) {
  const out = new Uint8Array(w * h * 3).fill(255);
  const sx = Math.max(0, Math.min(sw, x));
  const cw = Math.max(0, Math.min(w, sw - sx));
  if (!cw) return out;
  for (let row = 0; row < h; row++) {
    const sy = Math.min(sh - 1, Math.max(0, y + row));
    const so = (sy * sw + sx) * 3;
    out.set(src.subarray(so, so + cw * 3), row * w * 3);
  }
  return out;
}

/** Ảnh xám -> nhị phân (dùng để đo độ "dày" chữ khi chọn cách crop). */
function darkness(rgb, w, h) {
  let dark = 0;
  for (let i = 0; i < w * h; i++) {
    const l = (rgb[i * 3] * 299 + rgb[i * 3 + 1] * 587 + rgb[i * 3 + 2] * 114) / 1000;
    if (l < 128) dark++;
  }
  return dark / (w * h);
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

function prepDet(rgb, w, h, { limitSide = 960 } = {}) {
  const scale = Math.min(1, limitSide / Math.max(w, h));
  let dw = Math.round((w * scale) / 32) * 32;
  let dh = Math.round((h * scale) / 32) * 32;
  if (dw < 32) dw = 32;
  if (dh < 32) dh = 32;
  const resized = resizeRgb(rgb, w, h, dw, dh);
  const area = dw * dh;
  const data = new Float32Array(3 * area);
  for (let i = 0; i < area; i++) {
    for (let c = 0; c < 3; c++) {
      data[c * area + i] = (resized[i * 3 + c] / 255 - DET_MEAN[c]) / DET_STD[c];
    }
  }
  return { data, dims: [1, 3, dh, dw], dw, dh };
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

/**
 * Hậu xử lý DB (detection): nhị phân hoá bản đồ xác suất, gom vùng liên thông,
 * lấy hộp bao, nới rộng theo tỉ lệ unclip. Trả về hộp theo toạ độ ảnh gốc.
 */
function dbPostprocess(prob, pw, ph, ow, oh, { thresh = 0.3, boxThresh = 0.5, unclip = 1.7, minSize = 3 } = {}) {
  const bin = new Uint8Array(pw * ph);
  for (let i = 0; i < pw * ph; i++) bin[i] = prob[i] >= thresh ? 1 : 0;

  const seen = new Uint8Array(pw * ph);
  const boxes = [];
  const stack = [];
  for (let start = 0; start < pw * ph; start++) {
    if (!bin[start] || seen[start]) continue;
    stack.length = 0;
    stack.push(start);
    seen[start] = 1;
    let minX = pw, maxX = 0, minY = ph, maxY = 0, sum = 0, count = 0;
    while (stack.length) {
      const idx = stack.pop();
      const x = idx % pw;
      const y = (idx / pw) | 0;
      sum += prob[idx];
      count++;
      if (x < minX) minX = x;
      if (x > maxX) maxX = x;
      if (y < minY) minY = y;
      if (y > maxY) maxY = y;
      for (let dy = -1; dy <= 1; dy++) {
        const ny = y + dy;
        if (ny < 0 || ny >= ph) continue;
        for (let dx = -1; dx <= 1; dx++) {
          const nx = x + dx;
          if (nx < 0 || nx >= pw) continue;
          const n = ny * pw + nx;
          if (bin[n] && !seen[n]) {
            seen[n] = 1;
            stack.push(n);
          }
        }
      }
    }
    const bw = maxX - minX + 1;
    const bh = maxY - minY + 1;
    const score = sum / count;
    if (bw < minSize || bh < minSize || score < boxThresh) continue;

    const area = bw * bh;
    const per = 2 * (bw + bh);
    const d = (area * unclip) / per;
    const sx = ow / pw;
    const sy = oh / ph;
    const x0 = Math.max(0, Math.floor((minX - d) * sx));
    const y0 = Math.max(0, Math.floor((minY - d) * sy));
    const x1 = Math.min(ow, Math.ceil((maxX + d + 1) * sx));
    const y1 = Math.min(oh, Math.ceil((maxY + d + 1) * sy));
    if (x1 - x0 < 2 || y1 - y0 < 2) continue;
    boxes.push({ x: x0, y: y0, w: x1 - x0, h: y1 - y0, score });
  }

  // Thứ tự đọc: trên -> dưới, trái -> phải (gộp dòng theo tâm dọc)
  boxes.sort((a, b) => a.y + a.h / 2 - (b.y + b.h / 2) || a.x - b.x);
  return boxes;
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
 * @param {Uint8Array|string} opts.det  model det (bytes hoặc URL)
 * @param {Uint8Array|string} opts.rec  model rec (bytes hoặc URL)
 * @param {string} opts.dict            nội dung file dict
 * @param {number} [opts.maxWidth]      chiều rộng tối đa khi rec (mặc định 640)
 * @param {(msg: string, data?: any) => void} [opts.log]
 */
export function createOcrEngine(opts) {
  const { ort, dict, maxWidth = 640, log = () => {} } = opts || {};
  if (!ort) throw new Error("Thiếu onnxruntime");
  const chars = parseDict(dict);

  let detSession = null;
  let recSession = null;
  let loading = null;
  const stats = { detMs: 0, recMs: 0, calls: 0 };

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
    if (recSession && (!opts.det || detSession)) return;
    if (loading) return loading;
    loading = (async () => {
      recSession = await createSession(opts.rec, "rec");
      if (opts.det) detSession = await createSession(opts.det, "det");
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

  async function runDet(rgb, w, h) {
    if (!detSession) return null;
    const t0 = Date.now();
    const { data, dims, dw, dh } = prepDet(rgb, w, h);
    const input = new ort.Tensor("float32", data, dims);
    const out = await detSession.run({ [detSession.inputNames[0]]: input });
    const res = out[detSession.outputNames[0]];
    const dimsOut = res.dims;
    const ph = dimsOut[dimsOut.length - 2];
    const pw = dimsOut[dimsOut.length - 1];
    stats.detMs += Date.now() - t0;
    // Một số bản export trả về [1,1,H,W] chứ không phải H/4 => dùng đúng kích thước thật.
    void dw;
    void dh;
    return dbPostprocess(res.data, pw, ph, w, h);
  }

  /**
   * Nhận diện text trong ảnh.
   * @param {{data: Uint8ClampedArray|Uint8Array, width:number, height:number}} image
   * @param {{mode?: "line"|"auto"|"full", join?: "none"|"space"|"newline"}} [options]
   */
  async function recognize(image, options = {}) {
    await load();
    const t0 = Date.now();
    const mode = options.mode || "auto";
    const join = options.join || "none";
    const rgb = toRgb(image);
    const w = image.width;
    const h = image.height;

    const useDet = mode === "full" || (mode === "auto" && detSession && w / h < 2.5 && h / w < 1.2);

    const lines = [];
    if (useDet) {
      const boxes = (await runDet(rgb, w, h)) || [];
      if (!boxes.length) {
        const whole = await runRec(rgb, w, h);
        if (whole.text) lines.push({ text: whole.text, score: whole.score, box: { x: 0, y: 0, w, h } });
      } else {
        for (const b of boxes) {
          const cropped = cropRgb(rgb, w, h, b.x, b.y, b.w, b.h);
          const r = await runRec(cropped, b.w, b.h);
          if (r.text) lines.push({ text: r.text, score: r.score, box: b });
        }
      }
    } else {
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
    }

    stats.calls++;
    const sep = join === "space" ? " " : join === "newline" ? "\n" : join === "none" ? "" : String(join || "");
    const text = lines.map((l) => l.text).join(sep).trim();
    return {
      text,
      lines,
      ms: Date.now() - t0,
      detMs: stats.detMs,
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
      await detSession?.release?.();
      recSession = null;
      detSession = null;
    },
  };
}

export const __internal = { resizeRgb, cropRgb, prepRec, prepDet, dbPostprocess, darkness };
