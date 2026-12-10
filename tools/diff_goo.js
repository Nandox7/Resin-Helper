// node tools/diff_goo.js good.goo bad.goo  – where do two slices of the same model differ?
const core = require('../src/core.js');
const fs = require('fs');
const ld = (f) => { const b = fs.readFileSync(f); return b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength); };
const A = ld(process.argv[2]), B = ld(process.argv[3]);
const ha = core.parseHeader(A), hb = core.parseHeader(B);
const ia = core.indexLayers(A, ha), ib = core.indexLayers(B, hb);
const W = ha.resolutionX, H = ha.resolutionY, px = ha.displayWidth / W, py = ha.displayHeight / H;
const ba = new Uint8Array(A), bb = new Uint8Array(B);
const N = Math.min(ha.layerCount, hb.layerCount);
// a minus b, per row
function minus(R, S) {
  const out = [];
  for (let y = R.minY; y <= R.maxY && R.n; y++) {
    let j = S.n && y >= S.minY && y <= S.maxY ? S.rowPtr[y] : 0; const je = S.n && y >= S.minY && y <= S.maxY ? S.rowPtr[y + 1] : 0;
    for (let i = R.rowPtr[y]; i < R.rowPtr[y + 1]; i++) {
      let a = R.x0[i]; const e = R.x1[i];
      while (j < je && S.x1[j] <= a) j++;
      let k = j;
      while (k < je && S.x0[k] < e) { if (S.x0[k] > a) out.push([y, a, S.x0[k]]); a = Math.max(a, S.x1[k]); k++; }
      if (a < e) out.push([y, a, e]);
    }
  }
  return out;
}
const groups = [];
let removedTotal = 0, addedTotal = 0;
for (let L = 0; L < N; L++) {
  const ra = core.decodeRuns(ba, ia.dataOff[L], ia.dataLen[L], W, H, 128);
  const rb = core.decodeRuns(bb, ib.dataOff[L], ib.dataLen[L], W, H, 128);
  const rem = minus(ra, rb), add = minus(rb, ra);
  for (const [, a, b] of add) addedTotal += (b - a) * px * py;
  // cluster removed pixels of this layer into boxes (merge boxes within 1 mm)
  const boxes = [];
  for (const [y, a, b] of rem) {
    removedTotal += (b - a) * px * py;
    const m = Math.round(1 / px);
    let bx = boxes.find((q) => a <= q.x1 + m && b >= q.x0 - m && y <= q.y1 + m && y >= q.y0 - m);
    if (!bx) boxes.push((bx = { x0: a, x1: b, y0: y, y1: y, area: 0 }));
    bx.x0 = Math.min(bx.x0, a); bx.x1 = Math.max(bx.x1, b); bx.y1 = Math.max(bx.y1, y); bx.area += (b - a) * px * py;
  }
  for (const bx of boxes) {
    const m = Math.round(1.5 / px);
    let g = groups.find((q) => q.last >= L - 1 && bx.x0 <= q.x1 + m && bx.x1 >= q.x0 - m && bx.y0 <= q.y1 + m && bx.y1 >= q.y0 - m);
    if (!g) groups.push((g = { first: L, last: L, x0: bx.x0, x1: bx.x1, y0: bx.y0, y1: bx.y1, vol: 0 }));
    g.last = L; g.x0 = Math.min(g.x0, bx.x0); g.x1 = Math.max(g.x1, bx.x1); g.y0 = Math.min(g.y0, bx.y0); g.y1 = Math.max(g.y1, bx.y1);
    g.vol += bx.area * ha.layerHeight;
  }
}
console.log(`removed ${(removedTotal * ha.layerHeight).toFixed(1)} mm³, added ${(addedTotal * ha.layerHeight).toFixed(1)} mm³`);
for (const g of groups.filter((g) => g.vol > 0.05).sort((a, b) => a.first - b.first))
  console.log(`removed: layers ${g.first}-${g.last} (Z ${((g.first + 1) * ha.layerHeight).toFixed(2)}-${((g.last + 1) * ha.layerHeight).toFixed(2)}) at x ${(g.x0 * px).toFixed(1)}-${(g.x1 * px).toFixed(1)} y ${(g.y0 * py).toFixed(1)}-${(g.y1 * py).toFixed(1)} mm, ${g.vol.toFixed(2)} mm³`);
