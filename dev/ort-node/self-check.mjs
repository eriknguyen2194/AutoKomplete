import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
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

// 2. prepRec honors maxW
const wide = new Uint8Array(1000 * 10 * 3).fill(255);
const prepped = __internal.prepRec(wide, 1000, 10, { maxW: 320, imgH: 48 });
assert.deepEqual(prepped.dims, [1, 3, 48, 320]);

// 3. Optional end-to-end English PP-OCRv5 ONNX (WASM) check: pass PNG path via argv[2]
const imgPath = process.argv[2];
if (!imgPath || !existsSync(imgPath)) {
  console.log("SKIP: pass a captcha PNG path as argv[2] to run end-to-end ONNX check");
  console.log("ALL SELF-CHECKS PASSED");
  process.exit(0);
}

ort.env.wasm.wasmPaths = {
  mjs: new URL("../../vendor/ort/ort-wasm-simd-threaded.mjs", import.meta.url).href,
  wasm: new URL("../../vendor/ort/ort-wasm-simd-threaded.wasm", import.meta.url).href,
};
ort.env.wasm.numThreads = 1;
ort.env.wasm.proxy = false;
ort.env.logLevel = "error";

const dict = readFileSync("../../models/ppocrv5/dict.txt", "utf8");
const rec = readFileSync("../../models/ppocrv5/rec.onnx");
const png = PNG.sync.read(readFileSync(imgPath));

const eng = createOcrEngine({ ort, rec, dict, executionProviders: ["wasm"] });
try {
  for (const tta of [false, true]) {
    const r = await eng.recognize({ data: png.data, width: png.width, height: png.height }, { tta });
    assert.ok(r.text.length > 0, `Expected non-empty OCR text with tta=${tta}`);
    console.log(`PASS tta=${tta}: text=${r.text} score=${r.lines[0].score.toFixed(4)} ms=${r.ms}`);
  }
} finally {
  await eng.dispose();
}

console.log("ALL SELF-CHECKS PASSED");
