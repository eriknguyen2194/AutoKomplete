import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import * as ort from '../../vendor/ort/ort.wasm.min.mjs';
import { createOcrEngine } from '../../ocr/ppocr-core.mjs';
const require = createRequire(import.meta.url);
const { PNG } = require('pngjs');

ort.env.wasm.wasmPaths = {
  mjs: new URL('../../vendor/ort/ort-wasm-simd-threaded.mjs', import.meta.url).href,
  wasm: new URL('../../vendor/ort/ort-wasm-simd-threaded.wasm', import.meta.url).href,
};
ort.env.wasm.numThreads = 1;
ort.env.logLevel = 'error';

const dict = readFileSync('../../models/ppocrv5/dict.txt', 'utf8');
const engine = createOcrEngine({ ort, rec: readFileSync('../../models/ppocrv5/rec.onnx'), dict, log: console.log, executionProviders: ['wasm'] });
const dir = process.argv[2] || process.env.TEMP + '/rec_caps';
const labels = readFileSync(`${dir}/labels.tsv`, 'utf8').trim().split(/\r?\n/).map(l => l.split('\t').map(x => x.trim()));
let ci = 0, exact = 0, tsum = 0;
for (const [f, want] of labels) {
  const g = PNG.sync.read(readFileSync(`${dir}/${f}`));
  const t = Date.now();
  const r = await engine.recognize({ data: g.data, width: g.width, height: g.height }, { mode: 'line', join: 'none', tta: true });
  tsum += Date.now() - t;
  const got = r.text.replace(/\s+/g, '');
  if (got === want) exact++;
  if (got.toLowerCase() === want.toLowerCase()) ci++;
}
console.log(`ORT-WEB(wasm) exact=${exact}/${labels.length} ci=${ci}/${labels.length} ${Math.round(tsum / labels.length)}ms/img`);
