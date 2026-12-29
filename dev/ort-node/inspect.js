const ort = require('onnxruntime-node');
(async () => {
  for (const f of ['ppocrv5/rec']) {
    const s = await ort.InferenceSession.create(`../../models/${f}.onnx`);
    console.log('===', f);
    console.log('inputs:', JSON.stringify(s.inputNames));
    console.log('outputs:', JSON.stringify(s.outputNames));
    console.log('inputMeta:', JSON.stringify(s.inputMetadata));
    console.log('outputMeta:', JSON.stringify(s.outputMetadata));
    const md = s.modelMetadata || {};
    console.log('modelMetadata keys:', Object.keys(md), 'custom:', md.customMetadataMap ? Object.keys(md.customMetadataMap) : null);
    const cm = md.customMetadataMap || {};
    if (cm.character) {
      const ch = cm.character.split('\n');
      console.log('character count:', ch.length, 'first:', JSON.stringify(ch.slice(0,12)), 'last:', JSON.stringify(ch.slice(-5)));
    }
  }
})().catch(e=>{console.error('FATAL',e);process.exit(1)});
