import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import * as ort from "../../vendor/ort/ort.wasm.min.mjs";
import { createOcrEngine, __internal } from "../../ocr/ppocr-core.mjs";
import { normalizeCaptcha } from "../../shared/config.js";

const require = createRequire(import.meta.url);
const { PNG } = require("pngjs");

// 1. normalizeCaptcha checks
assert.equal(normalizeCaptcha('  Captcha: "７ｆ58n"\nignored'), "7f58n");
assert.equal(normalizeCaptcha("Kết quả - ab 12!"), "ab12");
assert.equal(normalizeCaptcha("  a  b  ", { alnumOnly: false }), "a b");

// 2. cropRgb out-of-bounds clamp (must not throw or bleed across rows)
const src = new Uint8Array([
  10, 20, 30, 40, 50, 60,
  70, 80, 90, 100, 110, 120,
]); // 2x2 RGB
const cropped = __internal.cropRgb(src, 2, 2, 1, 0, 2, 2);
assert.equal(cropped.length, 2 * 2 * 3);
assert.deepEqual(Array.from(cropped.slice(0, 6)), [40, 50, 60, 255, 255, 255]);
assert.deepEqual(Array.from(cropped.slice(6, 12)), [100, 110, 120, 255, 255, 255]);

// 3. prepRec honors maxW
const wide = new Uint8Array(1000 * 10 * 3).fill(255);
const prepped = __internal.prepRec(wide, 1000, 10, { maxW: 320, imgH: 48 });
assert.deepEqual(prepped.dims, [1, 3, 48, 320]);

// 4. End-to-end English PP-OCRv5 ONNX (WASM) on transparent PNG captcha via raw RGBA
ort.env.wasm.wasmPaths = {
  mjs: new URL("../../vendor/ort/ort-wasm-simd-threaded.mjs", import.meta.url).href,
  wasm: new URL("../../vendor/ort/ort-wasm-simd-threaded.wasm", import.meta.url).href,
};
ort.env.wasm.numThreads = 1;
ort.env.wasm.proxy = false;
ort.env.logLevel = "error";

const dict = readFileSync("../../models/ppocrv5/dict.txt", "utf8");
const rec = readFileSync("../../models/ppocrv5/rec.onnx");
const png = PNG.sync.read(
  readFileSync("../../.cloud-attachments/adf7465c99f4b149c4c12fa31f5edcc73c7cd39771ae629b8d06ec3a7fc0f55a.png"),
);

const eng = createOcrEngine({ ort, rec, dict, executionProviders: ["wasm"] });
try {
  for (const tta of [false, true]) {
    const r = await eng.recognize({ data: png.data, width: png.width, height: png.height }, { mode: "line", tta });
    assert.equal(r.text, "7f58n", `Expected 7f58n with tta=${tta}, got ${JSON.stringify(r.text)}`);
    console.log(`PASS tta=${tta}: text=${r.text} score=${r.lines[0].score.toFixed(4)} ms=${r.ms}`);
  }
} finally {
  await eng.dispose();
}

console.log("ALL SELF-CHECKS PASSED");
