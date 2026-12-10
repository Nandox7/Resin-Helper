// node tools/test_core.js file.goo
const fs = require('fs');
const path = require('path');
const core = require(path.join(__dirname, '..', 'src', 'core.js'));
const file = process.argv[2];
const b = fs.readFileSync(file);
const buf = b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength);
const res = core.analyze(buf, {}, () => {});
const h = res.header;
console.log(`${h.machineName} ${h.resolutionX}x${h.resolutionY} layers=${h.layerCount} header=${h.headerSize} t=${res.seconds}s`);
for (const s of res.settings) console.log('SETTING', s.severity, s.title);
for (const i of res.issues) console.log(i.severity, i.type.padEnd(8), `${i.first}-${i.last}`.padEnd(8), JSON.stringify(i.bbox), JSON.stringify(i.m));
