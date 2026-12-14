/*
 * Resin Helper – analysis core for Elegoo .goo sliced files.
 * Runs in the browser (main thread + Web Worker) and in Node (for tests).
 *
 * Layers are never expanded to full bitmaps: each layer is decoded straight
 * from the RLE stream into horizontal "runs" of solid pixels, and every check
 * works on those runs, so even 16K screens stay fast and light on memory.
 */
(function (root) {
  'use strict';

  const MAGIC = [0x07, 0x00, 0x00, 0x00, 0x44, 0x4C, 0x50, 0x00];
  const HEADER_READ_BYTES = 200000;
  const LAYERDEF_SIZE = 70;

  const DEFAULT_OPTS = {
    threshold: 128,             // grey value at or above which a pixel counts as cured
    islandMinArea: 0.02,        // mm²  – ignore specks smaller than this
    bridgeLayers: 2,            // a tiny island that joins the plate-connected model within this many layers…
    bridgeMaxArea: 0.5,         // mm²  …and never gets bigger than this is the first sliver of a bridge, not an island
    weakMinArea: 5,             // mm²  – only judge support strength for parts at least this big
    peelMode: 'auto',           // 'auto' | 'measured' | 'tilt' | 'lift'  (auto: printer's measured profile if known, else tilt for "Ultra" printers)
    plateTerm: 'on',            // measured model: include the build-plate-near-the-film pull in the first millimetres
    profile: null,              // printer profile (peel + timing); null = pick a built-in one from the printer name
    tiltAxis: 'worst',          // 'worst' | 'x' | 'y'  – direction the peel line sweeps across the screen
    strengthFactor: 1,          // calibration multiplier on support strength (1 = uncalibrated default)
    minSafety: 1,               // flag parts whose estimated safety factor is below this
    liftRefSpeed: 60,           // mm/min – lift speed the straight-lift model is normalised to
    cellMm: 0.4,                // grid size for the straight-lift suction model
    overhangCheckMinArea: 0.3,  // mm²  – new (unsupported) area needed before measuring distance
    overhangMaxDist: 1.5,       // mm   – new area further than this from the layer below is flagged
    jumpMinArea: 150,           // mm²  – minimum increase for an area-jump warning
    jumpPct: 100,               // %    – and the layer must grow by at least this much
    cupMinArea: 4,              // mm²  – hollow cross-section that can create suction
    cupMinDepth: 0.5,           // mm   – shallower hollows (e.g. raft lattice openings) are ignored
    gridMaxAngle: 3,            // deg  – straight walls this close to the pixel grid show stepping lines
    gridMinLength: 4,           // mm   – shortest straight wall to check
    supportReach: 2.5,          // mm   – underside further than this from any support needs one
    selfSupportAngle: 22,       // deg  – undersides steeper than this hold themselves up
    supportMinArea: 1.5,        // mm²  – ignore smaller unsupported patches
    weakSelfSupportAngle: 60,   // deg  – on parts flagged as weakly supported, only steeper slopes count
    coverageCell: 0.25,         // mm   – grid size for the support-coverage check
    trapMinVolume: 2,           // mm³  – enclosed volume worth reporting
    maxIssues: 3000,
  };

  // ---------------------------------------------------------------- header
  function readStr(dv, off, len) {
    let s = '';
    for (let i = 0; i < len; i++) {
      const c = dv.getUint8(off + i);
      if (!c) break;
      s += String.fromCharCode(c);
    }
    return s.trim();
  }

  // ---------------------------------------------------------------- formats
  // Elegoo .goo (open, big-endian) and unencrypted Chitubox .ctb v2–v4 (little-endian).
  // Encrypted Chitubox files are recognised but not read: the app explains how to convert them.
  const CTB_MAGIC = 0x12FD0086, CTB4_MAGIC = 0x12FD0106, CTB_ENC_MAGIC = 0x12FD0107, CBDDLP_MAGIC = 0x12FD0019;
  const CONVERT_HINT = 'Open it in the free UVtools and use File › Convert to › .goo, then load the .goo here.';

  function detectFormat(buf) {
    if (buf.byteLength < 112) return 'unknown';
    const dv = new DataView(buf);
    let goo = buf.byteLength >= 12;
    for (let i = 0; i < 8 && goo; i++) if (dv.getUint8(4 + i) !== MAGIC[i]) goo = false;
    if (goo) return 'goo';
    const m = dv.getUint32(0, true);
    if (m === CTB_MAGIC || m === CTB4_MAGIC) return 'ctb';
    if (m === CTB_ENC_MAGIC) return 'ctb-encrypted';
    if (m === CBDDLP_MAGIC) return 'cbddlp';
    return 'unknown';
  }

  function parseHeader(buf) {
    const f = detectFormat(buf);
    if (f === 'goo') return parseGooHeader(buf);
    if (f === 'ctb') return parseCtbHeader(buf);
    if (f === 'ctb-encrypted') throw new Error('This .ctb file is encrypted (the format used by newer Chitubox versions), so Resin Helper cannot read it. ' + CONVERT_HINT);
    if (f === 'cbddlp') throw new Error('This is an older .cbddlp / .photon file, which Resin Helper does not read yet. ' + CONVERT_HINT);
    throw new Error('This is not a .goo or .ctb file that Resin Helper recognises.');
  }

  function readStrLE(dv, off, len) {
    let s = '';
    for (let i = 0; i < len && off + i < dv.byteLength; i++) { const c = dv.getUint8(off + i); if (!c) break; s += String.fromCharCode(c); }
    return s.trim();
  }

  // Unencrypted Chitubox CTB (v2–v4). Field order from the open catibo spec / UVtools.
  // Optional blocks are read only if they fall inside `buf`, so a partial read (for the
  // preview) never fails.
  function parseCtbHeader(buf) {
    const dv = new DataView(buf);
    const u32 = (o) => dv.getUint32(o, true), f32 = (o) => dv.getFloat32(o, true), u16 = (o) => dv.getUint16(o, true);
    const inBuf = (o, n) => o > 0 && o + n <= buf.byteLength;
    const h = { format: 'ctb' };
    h.version = u32(4);
    h.displayWidth = f32(8); h.displayHeight = f32(12); h.machineZ = f32(16);
    h.layerHeight = f32(32); h.exposureTime = f32(36); h.bottomExposureTime = f32(40); h.lightOffDelay = f32(44);
    h.bottomLayerCount = u32(48); h.resolutionX = u32(52); h.resolutionY = u32(56);
    h.previewLargeOffset = u32(60); h.layerDefAddress = u32(64); h.layerCount = u32(68); h.previewSmallOffset = u32(72);
    h.printTime = u32(76); h.projectorType = u32(80);
    const ppOff = u32(84), ppSize = u32(88);
    h.antiAliasingLevel = u32(92); h.lightPWM = u16(96); h.bottomLightPWM = u16(98);
    h.encryptionKey = u32(100);
    const siOff = u32(104), siSize = u32(108);
    h.headerSize = 112;
    h.mirrorX = h.projectorType === 1; h.mirrorY = false;
    h.softwareName = 'Chitubox format'; h.softwareVersion = 'CTB v' + h.version;
    h.machineName = ''; h.machineType = '';
    h.liftHeight = 0; h.liftSpeed = 0; h.bottomLiftHeight = 0; h.bottomLiftSpeed = 0; h.retractSpeed = 0;
    h.volume = 0; h.transitionLayerCount = 0;
    if (ppSize >= 44 && inBuf(ppOff, 44)) {
      h.bottomLiftHeight = f32(ppOff); h.bottomLiftSpeed = f32(ppOff + 4);
      h.liftHeight = f32(ppOff + 8); h.liftSpeed = f32(ppOff + 12); h.retractSpeed = f32(ppOff + 16);
      h.volume = f32(ppOff + 20); h.materialGrams = f32(ppOff + 24); h.materialCost = f32(ppOff + 28);
    }
    if (siSize >= 64 && inBuf(siOff, 64)) {
      const nameAddr = u32(siOff + 28), nameSize = u32(siOff + 32);
      if (nameSize > 0 && nameSize < 512 && inBuf(nameAddr, nameSize)) h.machineName = readStrLE(dv, nameAddr, nameSize);
      const aa = u32(siOff + 44); if (aa > 0 && aa <= 16) h.antiAliasingLevel = aa;
      h.transitionLayerCount = u32(siOff + 60);
      if (h.transitionLayerCount > 10000) h.transitionLayerCount = 0;
    }
    if (!h.resolutionX || !h.resolutionY || !h.layerCount) throw new Error('This .ctb file has an empty resolution or layer count.');
    if (h.encryptionKey !== 0) throw new Error('This .ctb file stores its layer images in a scrambled form, so Resin Helper cannot read them. ' + CONVERT_HINT);
    return h;
  }

  function parseGooHeader(buf) {
    const dv = new DataView(buf);
    if (buf.byteLength < 195500) throw new Error('File is too small to be a .goo file.');
    let o = 0;
    const h = {};
    const str = (n) => { const s = readStr(dv, o, n); o += n; return s; };
    const u8 = () => dv.getUint8(o++);
    const u16 = () => { const v = dv.getUint16(o, false); o += 2; return v; };
    const u32 = () => { const v = dv.getUint32(o, false); o += 4; return v; };
    const f32 = () => { const v = dv.getFloat32(o, false); o += 4; return v; };

    h.version = str(4);
    for (let i = 0; i < 8; i++) {
      if (dv.getUint8(o + i) !== MAGIC[i]) throw new Error('This is not an Elegoo .goo file (header signature not found).');
    }
    o += 8;
    h.softwareName = str(32); h.softwareVersion = str(24); h.fileCreateTime = str(24);
    h.machineName = str(32); h.machineType = str(32); h.profileName = str(32);
    h.antiAliasingLevel = u16(); h.greyLevel = u16(); h.blurLevel = u16();
    h.smallPreviewOffset = o; o += 116 * 116 * 2 + 2;
    h.bigPreviewOffset = o; o += 290 * 290 * 2 + 2;
    h.layerCount = u32(); h.resolutionX = u16(); h.resolutionY = u16();
    h.mirrorX = !!u8(); h.mirrorY = !!u8();
    h.displayWidth = f32(); h.displayHeight = f32(); h.machineZ = f32(); h.layerHeight = f32(); h.exposureTime = f32();
    h.delayMode = u8();
    h.lightOffDelay = f32(); h.bottomWaitTimeAfterCure = f32(); h.bottomWaitTimeAfterLift = f32(); h.bottomWaitTimeBeforeCure = f32();
    h.waitTimeAfterCure = f32(); h.waitTimeAfterLift = f32(); h.waitTimeBeforeCure = f32();
    h.bottomExposureTime = f32(); h.bottomLayerCount = u32();
    h.bottomLiftHeight = f32(); h.bottomLiftSpeed = f32(); h.liftHeight = f32(); h.liftSpeed = f32();
    h.bottomRetractHeight = f32(); h.bottomRetractSpeed = f32(); h.retractHeight = f32(); h.retractSpeed = f32();
    h.bottomLiftHeight2 = f32(); h.bottomLiftSpeed2 = f32(); h.liftHeight2 = f32(); h.liftSpeed2 = f32();
    h.bottomRetractHeight2 = f32(); h.bottomRetractSpeed2 = f32(); h.retractHeight2 = f32(); h.retractSpeed2 = f32();
    h.bottomLightPWM = u16(); h.lightPWM = u16(); h.perLayerSettings = !!u8();
    h.printTime = u32(); h.volume = f32(); h.materialGrams = f32(); h.materialCost = f32();
    h.currency = str(8); h.layerDefAddress = u32(); h.grayScaleLevel = u8(); h.transitionLayerCount = u16();
    h.headerSize = o;
    h.format = 'goo';
    if (!h.resolutionX || !h.resolutionY || !h.layerCount) throw new Error('Header has an empty resolution or layer count.');
    return h;
  }

  // 290×290 RGB565 big-endian preview → RGBA bytes
  function decodePreview(buf, h, big) {
    if (h.format !== 'goo') return null;
    const size = big ? 290 : 116;
    const off = big ? h.bigPreviewOffset : h.smallPreviewOffset;
    const dv = new DataView(buf);
    const out = new Uint8ClampedArray(size * size * 4);
    for (let i = 0; i < size * size; i++) {
      const v = dv.getUint16(off + i * 2, false);
      out[i * 4] = ((v >> 11) & 31) * 255 / 31;
      out[i * 4 + 1] = ((v >> 5) & 63) * 255 / 63;
      out[i * 4 + 2] = (v & 31) * 255 / 31;
      out[i * 4 + 3] = 255;
    }
    return { width: size, height: size, data: out };
  }

  // ---------------------------------------------------------------- layer index
  function u32be(b, o) { return ((b[o] << 24) >>> 0) + (b[o + 1] << 16) + (b[o + 2] << 8) + b[o + 3]; }

  function validLayerAt(bytes, off) {
    if (off < 0 || off + LAYERDEF_SIZE > bytes.length) return false;
    if (bytes[off + 64] !== 0x0D || bytes[off + 65] !== 0x0A) return false;
    const len = u32be(bytes, off + 66);
    if (off + LAYERDEF_SIZE + len + 2 > bytes.length) return false;
    if (len > 3 && bytes[off + LAYERDEF_SIZE] !== 0x55) return false;
    return true;
  }

  function indexLayers(buf, h) {
    return h.format === 'ctb' ? indexCtbLayers(buf, h) : indexGooLayers(buf, h);
  }

  function indexCtbLayers(buf, h) {
    const dv = new DataView(buf), n = h.layerCount;
    const L = {
      codec: 'ctb',
      dataOff: new Float64Array(n), dataLen: new Uint32Array(n),
      posZ: new Float32Array(n), exposure: new Float32Array(n),
      liftHeight: new Float32Array(n), liftSpeed: new Float32Array(n), pwm: new Uint16Array(n),
      waitBeforeCure: new Float32Array(n), waitAfterCure: new Float32Array(n), waitAfterLift: new Float32Array(n),
    };
    const t = h.layerDefAddress;
    if (t + n * 36 > buf.byteLength) throw new Error('The .ctb layer table is truncated.');
    for (let i = 0; i < n; i++) {
      const o = t + i * 36;
      L.posZ[i] = dv.getFloat32(o, true);
      L.exposure[i] = dv.getFloat32(o + 4, true);
      const addr = dv.getUint32(o + 20, true) * 4294967296 + dv.getUint32(o + 12, true);
      const len = dv.getUint32(o + 16, true);
      if (addr + len > buf.byteLength) throw new Error('Layer ' + i + ' points outside the file (damaged or truncated .ctb).');
      L.dataOff[i] = addr; L.dataLen[i] = len;
      L.liftHeight[i] = h.liftHeight; L.liftSpeed[i] = h.liftSpeed; L.pwm[i] = h.lightPWM;
      L.waitBeforeCure[i] = dv.getFloat32(o + 8, true); // CTB: light-off delay before the exposure
      // v3+ keeps per-layer lift settings in an 84-byte record just before the image
      if (h.version >= 3 && addr >= 84) {
        const e = addr - 84;
        const lhh = dv.getFloat32(e + 40, true), lss = dv.getFloat32(e + 44, true);
        if (lhh >= 0 && lhh < 100 && lss >= 0 && lss < 10000) { L.liftHeight[i] = lhh; L.liftSpeed[i] = lss; }
      }
    }
    return L;
  }

  function indexGooLayers(buf, h) {
    const bytes = new Uint8Array(buf);
    const dv = new DataView(buf);
    let start = -1;
    for (const c of [h.layerDefAddress, h.headerSize]) {
      if (validLayerAt(bytes, c)) { start = c; break; }
    }
    if (start < 0) {
      for (let c = h.headerSize - 256; c < h.headerSize + 8192; c++) {
        if (validLayerAt(bytes, c)) { start = c; break; }
      }
    }
    if (start < 0) throw new Error('Could not find the layer data in this file.');
    const n = h.layerCount;
    const L = {
      codec: 'goo',
      dataOff: new Float64Array(n), dataLen: new Uint32Array(n),
      posZ: new Float32Array(n), exposure: new Float32Array(n),
      liftHeight: new Float32Array(n), liftSpeed: new Float32Array(n), pwm: new Uint16Array(n),
      waitBeforeCure: new Float32Array(n), waitAfterCure: new Float32Array(n), waitAfterLift: new Float32Array(n),
    };
    let o = start;
    for (let i = 0; i < n; i++) {
      if (!validLayerAt(bytes, o)) throw new Error('Layer ' + i + ' is damaged or truncated (byte ' + o + ').');
      L.posZ[i] = dv.getFloat32(o + 6, false);
      L.exposure[i] = dv.getFloat32(o + 10, false);
      L.liftHeight[i] = dv.getFloat32(o + 30, false);
      L.liftSpeed[i] = dv.getFloat32(o + 34, false);
      L.pwm[i] = dv.getUint16(o + 62, false);
      L.waitAfterCure[i] = dv.getFloat32(o + 18, false);
      L.waitAfterLift[i] = dv.getFloat32(o + 22, false);
      L.waitBeforeCure[i] = dv.getFloat32(o + 26, false);
      const len = u32be(bytes, o + 66);
      L.dataOff[i] = o + LAYERDEF_SIZE;
      L.dataLen[i] = len;
      o += LAYERDEF_SIZE + len + 2;
    }
    return L;
  }

  // ---------------------------------------------------------------- runs
  class Runs {
    constructor(cap) {
      this.cap = cap || 1024; this.n = 0;
      this.y = new Int32Array(this.cap); this.x0 = new Int32Array(this.cap); this.x1 = new Int32Array(this.cap);
      this.rowPtr = null; this.minY = 0; this.maxY = -1; this.checksumOk = true; this.grey = 0;
    }
    push(y, a, b) {
      if (this.n === this.cap) {
        const c = this.cap * 2;
        const ny = new Int32Array(c); ny.set(this.y); this.y = ny;
        const n0 = new Int32Array(c); n0.set(this.x0); this.x0 = n0;
        const n1 = new Int32Array(c); n1.set(this.x1); this.x1 = n1;
        this.cap = c;
      }
      this.y[this.n] = y; this.x0[this.n] = a; this.x1[this.n] = b; this.n++;
    }
    finalize(H) {
      const rp = new Int32Array(H + 2);
      let k = 0;
      for (let y = 0; y <= H + 1; y++) {
        while (k < this.n && this.y[k] < y) k++;
        rp[y] = k;
      }
      this.rowPtr = rp;
      if (this.n) { this.minY = this.y[0]; this.maxY = this.y[this.n - 1]; }
      return this;
    }
  }

  // Decode one layer's RLE stream into runs of pixels >= threshold.
  function decodeRuns(bytes, off, len, W, H, thr, codec) {
    if (codec === 'ctb') return decodeRunsCtb(bytes, off, len, W, H, thr);
    const R = new Runs(1024);
    if (len <= 3) return R.finalize(H);
    if (bytes[off] !== 0x55) throw new Error('Layer image data does not start with the expected marker.');
    const last = off + len - 1;
    const total = W * H;
    let sum = 0;
    for (let k = off + 1; k < last; k++) sum += bytes[k];
    R.checksumOk = ((~sum) & 0xFF) === bytes[last];

    let i = off + 1, p = 0, prev = 0;
    while (i < last && p < total) {
      const b = bytes[i];
      const t = b >> 6;
      let color, stride;
      if (t === 2) {
        const d = b & 15, dt = (b >> 4) & 3;
        color = (dt & 2) ? prev - d : prev + d;
        if (dt & 1) stride = bytes[++i]; else stride = 1;
        i++;
      } else {
        if (t === 0) color = 0; else if (t === 3) color = 255; else color = bytes[++i];
        const nib = b & 15, lt = (b >> 4) & 3;
        if (lt === 0) stride = nib;
        else if (lt === 1) { stride = (bytes[i + 1] << 4) + nib; i += 1; }
        else if (lt === 2) { stride = (bytes[i + 1] << 12) + (bytes[i + 2] << 4) + nib; i += 2; }
        else { stride = (bytes[i + 1] << 20) + (bytes[i + 2] << 12) + (bytes[i + 3] << 4) + nib; i += 3; }
        i++;
      }
      prev = color;
      if (stride <= 0) continue;
      if (p + stride > total) stride = total - p;
      if (color > 0 && color < 255) R.grey += stride; // anti-aliased (grey) pixels
      if (color >= thr) {
        let a = p;
        const e = p + stride;
        while (a < e) {
          const y = (a / W) | 0;
          const rs = y * W;
          const ee = e < rs + W ? e : rs + W;
          const x0 = a - rs, x1 = ee - rs;
          const n = R.n;
          if (n > 0 && R.y[n - 1] === y && R.x1[n - 1] === x0) R.x1[n - 1] = x1;
          else R.push(y, x0, x1);
          a = ee;
        }
      }
      p += stride;
    }
    return R.finalize(H);
  }

  // CTB "RLE7": one byte per record, bits 6–0 = grey (0–127), bit 7 = a run length follows.
  // Run length: 1–4 big-endian bytes, prefix 0 / 10 / 110 / 1110 gives 7 / 14 / 21 / 28 bits.
  function decodeRunsCtb(bytes, off, len, W, H, thr) {
    const R = new Runs(1024);
    const end = off + len, total = W * H;
    let i = off, p = 0;
    while (i < end && p < total) {
      const b = bytes[i++];
      const v7 = b & 0x7F;
      let stride = 1;
      if (b & 0x80) {
        const c = bytes[i];
        if ((c & 0x80) === 0) { stride = c; i += 1; }
        else if ((c & 0xC0) === 0x80) { stride = ((c & 0x3F) << 8) | bytes[i + 1]; i += 2; }
        else if ((c & 0xE0) === 0xC0) { stride = ((c & 0x1F) << 16) | (bytes[i + 1] << 8) | bytes[i + 2]; i += 3; }
        else if ((c & 0xF0) === 0xE0) { stride = ((c & 0x0F) * 16777216) + (bytes[i + 1] << 16) + (bytes[i + 2] << 8) + bytes[i + 3]; i += 4; }
        else throw new Error('Unexpected run length in .ctb layer data.');
      }
      if (stride <= 0) continue;
      if (p + stride > total) stride = total - p;
      const color = (v7 << 1) | (v7 & 1); // 127 → 255
      if (v7 > 0 && v7 < 127) R.grey += stride;
      if (color >= thr) {
        let a = p;
        const e = p + stride;
        while (a < e) {
          const y = (a / W) | 0;
          const rs = y * W;
          const ee = e < rs + W ? e : rs + W;
          const x0 = a - rs, x1 = ee - rs;
          const n = R.n;
          if (n > 0 && R.y[n - 1] === y && R.x1[n - 1] === x0) R.x1[n - 1] = x1;
          else R.push(y, x0, x1);
          a = ee;
        }
      }
      p += stride;
    }
    return R.finalize(H);
  }

  // ---------------------------------------------------------------- connected components
  function makeUF(n) {
    const par = new Int32Array(n);
    for (let i = 0; i < n; i++) par[i] = i;
    const find = (a) => { while (par[a] !== a) { par[a] = par[par[a]]; a = par[a]; } return a; };
    const uni = (a, b) => { a = find(a); b = find(b); if (a !== b) { if (a < b) par[b] = a; else par[a] = b; } };
    return { find, uni };
  }

  // eight = true → 8-connectivity (solids), false → 4-connectivity (background)
  function label(R, eight) {
    const n = R.n, { rowPtr, x0, x1 } = R;
    const uf = makeUF(n);
    for (let y = R.minY; y < R.maxY; y++) {
      let i = rowPtr[y], j = rowPtr[y + 1];
      const ie = rowPtr[y + 1], je = rowPtr[y + 2];
      while (i < ie && j < je) {
        const touch = eight ? (x0[j] <= x1[i] && x0[i] <= x1[j]) : (x0[j] < x1[i] && x0[i] < x1[j]);
        if (touch) uf.uni(i, j);
        if (x1[i] < x1[j]) i++; else j++;
      }
    }
    const comp = new Int32Array(n);
    const map = new Int32Array(n).fill(-1);
    let nc = 0;
    for (let i = 0; i < n; i++) {
      const r = uf.find(i);
      if (map[r] < 0) map[r] = nc++;
      comp[i] = map[r];
    }
    const area = new Float64Array(nc);
    const bx0 = new Int32Array(nc).fill(0x7fffffff), by0 = new Int32Array(nc).fill(0x7fffffff);
    const bx1 = new Int32Array(nc).fill(-1), by1 = new Int32Array(nc).fill(-1);
    for (let i = 0; i < n; i++) {
      const c = comp[i];
      area[c] += x1[i] - x0[i];
      if (x0[i] < bx0[c]) bx0[c] = x0[i];
      if (x1[i] > bx1[c]) bx1[c] = x1[i];
      const y = R.y[i];
      if (y < by0[c]) by0[c] = y;
      if (y > by1[c]) by1[c] = y;
    }
    return { comp, nc, area, bx0, by0, bx1, by1 };
  }

  // Background (empty) runs between solid runs, rows minY..maxY only.
  // Rows outside that band are completely empty, so anything touching the band edge is "outside".
  function buildBackground(R, W, H) {
    const B = new Runs(R.n + (R.maxY - R.minY + 1) + 16);
    for (let y = R.minY; y <= R.maxY; y++) {
      let prevEnd = 0;
      for (let i = R.rowPtr[y]; i < R.rowPtr[y + 1]; i++) {
        if (R.x0[i] > prevEnd) B.push(y, prevEnd, R.x0[i]);
        prevEnd = R.x1[i];
      }
      if (prevEnd < W) B.push(y, prevEnd, W);
    }
    B.finalize(H);
    const lab = label(B, false);
    const outside = new Uint8Array(lab.nc);
    for (let i = 0; i < B.n; i++) {
      if (B.x0[i] === 0 || B.x1[i] === W || B.y[i] === R.minY || B.y[i] === R.maxY) outside[lab.comp[i]] = 1;
    }
    lab.outside = outside;
    return { B, lab };
  }

  // Overlap (same pixels) between two run sets, reported per component pair.
  function overlapPairs(A, compA, P, compP, cb) {
    if (!A.n || !P.n) return;
    const y0 = Math.max(A.minY, P.minY), y1 = Math.min(A.maxY, P.maxY);
    for (let y = y0; y <= y1; y++) {
      let i = A.rowPtr[y], j = P.rowPtr[y];
      const ie = A.rowPtr[y + 1], je = P.rowPtr[y + 1];
      while (i < ie && j < je) {
        const s = A.x0[i] > P.x0[j] ? A.x0[i] : P.x0[j];
        const e = A.x1[i] < P.x1[j] ? A.x1[i] : P.x1[j];
        if (e > s) cb(compA[i], compP[j], e - s);
        if (A.x1[i] < P.x1[j]) i++; else j++;
      }
    }
  }

  // ---------------------------------------------------------------- overhang distance
  // Distance (mm) from this layer's new, unsupported pixels of component c to the
  // part of c that does rest on the layer below. Computed on a coarse grid.
  function overhangDistance(R, comp, c, bb, P, pxMm, pyMm, thrMm) {
    const pxAvg = (pxMm + pyMm) / 2;
    let cell = Math.max(1, Math.round(0.1 / pxAvg));
    const bw = bb.x1 - bb.x0, bh = bb.y1 - bb.y0 + 1;
    while (Math.ceil(bw / cell) * Math.ceil(bh / cell) > 1200000) cell = Math.ceil(cell * 1.5);
    const gw = Math.ceil(bw / cell), gh = Math.ceil(bh / cell);
    const INF = 1e9;
    const dist = new Float32Array(gw * gh).fill(INF);
    const isNew = new Uint8Array(gw * gh);
    let anySupport = false;
    const mark = (gy, a, b, sup) => {
      const cx0 = ((a - bb.x0) / cell) | 0, cx1 = ((b - 1 - bb.x0) / cell) | 0;
      const row = gy * gw;
      if (sup) { for (let cx = cx0; cx <= cx1; cx++) dist[row + cx] = 0; anySupport = true; }
      else for (let cx = cx0; cx <= cx1; cx++) isNew[row + cx] = 1;
    };
    for (let y = bb.y0; y <= bb.y1; y++) {
      const gy = ((y - bb.y0) / cell) | 0;
      const hasP = P && P.n && y >= P.minY && y <= P.maxY;
      let j = hasP ? P.rowPtr[y] : 0;
      const je = hasP ? P.rowPtr[y + 1] : 0;
      for (let i = R.rowPtr[y]; i < R.rowPtr[y + 1]; i++) {
        if (comp[i] !== c) continue;
        const a = R.x0[i], e = R.x1[i];
        while (j < je && P.x1[j] <= a) j++;
        let k = j, cur = a;
        while (k < je && P.x0[k] < e) {
          const s = P.x0[k] > a ? P.x0[k] : a;
          const t = P.x1[k] < e ? P.x1[k] : e;
          if (s > cur) mark(gy, cur, s, false);
          if (t > s) mark(gy, s, t, true);
          cur = t > cur ? t : cur;
          if (P.x1[k] <= e) k++; else break;
        }
        if (cur < e) mark(gy, cur, e, false);
      }
    }
    if (!anySupport) return { maxMm: Infinity, box: null };
    const D = 1.4142;
    for (let y = 0; y < gh; y++) {
      for (let x = 0; x < gw; x++) {
        const k = y * gw + x;
        let d = dist[k];
        if (d === 0) continue;
        if (x > 0 && dist[k - 1] + 1 < d) d = dist[k - 1] + 1;
        if (y > 0) {
          if (dist[k - gw] + 1 < d) d = dist[k - gw] + 1;
          if (x > 0 && dist[k - gw - 1] + D < d) d = dist[k - gw - 1] + D;
          if (x < gw - 1 && dist[k - gw + 1] + D < d) d = dist[k - gw + 1] + D;
        }
        dist[k] = d;
      }
    }
    for (let y = gh - 1; y >= 0; y--) {
      for (let x = gw - 1; x >= 0; x--) {
        const k = y * gw + x;
        let d = dist[k];
        if (d === 0) continue;
        if (x < gw - 1 && dist[k + 1] + 1 < d) d = dist[k + 1] + 1;
        if (y < gh - 1) {
          if (dist[k + gw] + 1 < d) d = dist[k + gw] + 1;
          if (x < gw - 1 && dist[k + gw + 1] + D < d) d = dist[k + gw + 1] + D;
          if (x > 0 && dist[k + gw - 1] + D < d) d = dist[k + gw - 1] + D;
        }
        dist[k] = d;
      }
    }
    const cellMm = cell * pxAvg;
    let maxMm = 0, fx0 = Infinity, fy0 = Infinity, fx1 = -1, fy1 = -1;
    for (let k = 0; k < gw * gh; k++) {
      if (!isNew[k]) continue;
      const mm = dist[k] * cellMm;
      if (mm > maxMm) maxMm = mm;
      if (mm >= thrMm) {
        const x = k % gw, y = (k / gw) | 0;
        if (x < fx0) fx0 = x; if (x > fx1) fx1 = x;
        if (y < fy0) fy0 = y; if (y > fy1) fy1 = y;
      }
    }
    const box = fx1 < 0 ? null : {
      x0: bb.x0 + fx0 * cell, y0: bb.y0 + fy0 * cell,
      x1: Math.min(bb.x1, bb.x0 + (fx1 + 1) * cell), y1: Math.min(bb.y1, bb.y0 + (fy1 + 1) * cell - 1),
    };
    return { maxMm, box };
  }

  // ---------------------------------------------------------------- peel models
  // Relative peel load per part. Units are model-specific "load index" values; the
  // safety factor turns them into a margin using an (uncalibrated) strength constant.
  const STRENGTH_BASE = {
    tilt: 13,    // index per mm of peel-line width, per mm² of support  (SF≈1 ≈ 20 mm wide part on 1.5 mm²)
    lift: 3700,  // suction index per mm² of support (SF≈1 ≈ Ø20 mm disc on 1.5 mm² at the reference speed)
    measured: 280, // grams per mm² of support (≈2.7 MPa): lower bound from the MG996R lid v3 print, which came
                   // out perfect although its most thinly held part needed ≈277 g/mm² with this model
  };

  // Printer profiles measured from printer logs. Peel loads are in grams (calibrated force sensor).
  // Layers before timing.slowLayers peel at the printer's slower tilt speed: pull × slowFactor.
  // The extra pull after the long bottom exposures (plateA) fades with time (plateTau, s) counted
  // from the first layer printed at normal exposure. Per part: kArea·area + kEdge·(edge length along
  // screen Y). Whole layer adds a constant baseline and a pull from the build plate being close to
  // the film, fading with height: plateA·exp(−Z/plateLambda).
  // Timing: extra seconds per layer on top of the file's own exposure and wait-before-cure.
  const BUILTIN_PROFILES = [
    {
      match: /saturn 4 ultra/i,
      name: 'Elegoo Saturn 4 Ultra',
      source: 'measured: MG996R lid v3 + v4 printer logs (v4 with the calibrated force sensor), 14 Dec 2026',
      peel: { units: 'g', base: 226, kArea: 3.957, kEdge: 3.37, plateA: 35486, plateTau: 163.8, slowFactor: 0.521 },
      timing: { startup: 126, bottom: 52, transition: 19.5, slow: 8.6, slowLayers: 50, normal: 4.5 },
    },
  ];
  function profileFor(h, opts) {
    if (opts && opts.profile) return opts.profile;
    const ident = (h.machineName || '') + ' ' + (h.machineType || '');
    return BUILTIN_PROFILES.find((p) => p.match.test(ident)) || null;
  }

  // First layer printed at the normal exposure: the end of the bottom (burn-in) and transition
  // layers, read from the file's own per-layer exposure times, so any layer counts work.
  function firstNormalLayer(h, idx) {
    const N = h.layerCount, normal = h.exposureTime > 0 ? h.exposureTime : idx.exposure[N - 1];
    let fromFile = N - 1;
    for (let L = 1; L < N; L++) if (idx.exposure[L] <= normal * 1.05 + 0.01) { fromFile = L; break; }
    // printers recompute the transition steps from the header's counts (the Saturn 4 Ultra reached
    // normal exposure one layer later than the file's own per-layer values), so take the later one
    const fromHeader = (h.bottomLayerCount || 0) + (h.transitionLayerCount || 0);
    return Math.min(N - 1, Math.max(fromFile, fromHeader));
  }

  // Print time: file's exposure + wait-before-cure per layer, plus the printer's own overheads.
  function estimateTime(h, idx, timing) {
    if (!timing) return null;
    const N = h.layerCount, nb = h.bottomLayerCount || 0, nt = h.transitionLayerCount || 0;
    let t = timing.startup || 0;
    const parts = { startup: t, bottom: 0, transition: 0, slow: 0, normal: 0 };
    const start = new Float64Array(N);
    for (let L = 0; L < N; L++) {
      start[L] = t;
      const cat = L < nb ? 'bottom' : L < nb + nt ? 'transition' : L < (timing.slowLayers || 0) ? 'slow' : 'normal';
      const dt = (idx.exposure[L] || 0) + (idx.waitBeforeCure[L] || 0) + (idx.waitAfterCure[L] || 0) + (idx.waitAfterLift[L] || 0) + (timing[cat] || 0);
      parts[cat] += dt; t += dt;
    }
    return { seconds: t, parts, start };
  }

  // Tilt release: the film comes away along a line sweeping across the layer, so the peak
  // pull follows the widest cross-section along that line, not the total area.
  function tiltLoads(R, S, pxMm, pyMm, W, minPx, axis) {
    const nc = S.nc;
    const load = new Float64Array(nc);
    const rows = new Array(nc), cols = new Array(nc);
    for (let c = 0; c < nc; c++) {
      if (S.area[c] < minPx) continue;
      rows[c] = new Float64Array(S.by1[c] - S.by0[c] + 1);
      cols[c] = new Int32Array(S.bx1[c] - S.bx0[c] + 2);
    }
    const colAll = new Int32Array(W + 2);
    let rowMax = 0, curY = -1, curSum = 0;
    for (let i = 0; i < R.n; i++) {
      const y = R.y[i], a = R.x0[i], b = R.x1[i], c = S.comp[i];
      if (y !== curY) { if (curSum > rowMax) rowMax = curSum; curY = y; curSum = 0; }
      curSum += b - a;
      colAll[a]++; colAll[b]--;
      if (rows[c]) { rows[c][y - S.by0[c]] += b - a; cols[c][a - S.bx0[c]]++; cols[c][b - S.bx0[c]]--; }
    }
    if (curSum > rowMax) rowMax = curSum;
    let colMax = 0, run = 0;
    for (let x = 0; x <= W; x++) { run += colAll[x]; if (run > colMax) colMax = run; }
    const pick = (alongX, alongY) => axis === 'x' ? alongX : axis === 'y' ? alongY : Math.max(alongX, alongY);
    // alongX: peel line sweeps along X (line parallel to Y) → column counts; alongY → row sums
    const layerLoad = pick(colMax * pyMm, rowMax * pxMm);
    for (let c = 0; c < nc; c++) {
      if (!rows[c]) continue;
      let rm = 0; for (const v of rows[c]) if (v > rm) rm = v;
      let cm = 0, r = 0; for (const v of cols[c]) { r += v; if (r > cm) cm = r; }
      load[c] = pick(cm * pyMm, rm * pxMm);
    }
    return { load, layerLoad };
  }

  // Straight lift: viscous suction (Stefan adhesion). Resin can only refill the gap from the
  // edges, so the pull is ∫φ dA with ∇²φ = −1 inside the layer and φ = 0 on its edges —
  // a solid disc pulls ~R⁴, a thin ring hardly at all. Solved on a coarse grid, warm-started
  // from the previous layer, plus a small term proportional to area for film adhesion.
  class SuctionGrid {
    constructor(W, H, pxMm, pyMm, cellMm) {
      let sx = Math.max(1, Math.round(cellMm / pxMm)), sy = Math.max(1, Math.round(cellMm / pyMm));
      while (Math.ceil(W / sx) * Math.ceil(H / sy) > 600000) { sx++; sy++; }
      this.sx = sx; this.sy = sy; this.gw = Math.ceil(W / sx); this.gh = Math.ceil(H / sy);
      this.hx = sx * pxMm; this.hy = sy * pyMm; this.H = H;
      const n = this.gw * this.gh;
      this.phi = new Float32Array(n); this.stamp = new Int32Array(n).fill(-2); this.cellComp = new Int32Array(n);
    }
    update(L, R, S) {
      const { sx, sy, gw, gh, phi, stamp, cellComp } = this;
      const list = [];
      let fresh = 0;
      for (let gy = 0; gy < gh && R.n; gy++) {
        const y = Math.min(this.H - 1, gy * sy + (sy >> 1));
        if (y < R.minY || y > R.maxY) continue;
        for (let i = R.rowPtr[y]; i < R.rowPtr[y + 1]; i++) {
          const cx0 = Math.max(0, Math.ceil((R.x0[i] - (sx >> 1)) / sx));
          const cx1 = Math.min(gw - 1, Math.floor((R.x1[i] - 1 - (sx >> 1)) / sx));
          for (let cx = cx0; cx <= cx1; cx++) {
            const k = gy * gw + cx;
            if (stamp[k] !== L - 1) { phi[k] = 0; fresh++; }
            stamp[k] = L; cellComp[k] = S.comp[i]; list.push(k);
          }
        }
      }
      const hx2 = this.hx * this.hx, hy2 = this.hy * this.hy;
      const den = 2 * (hx2 + hy2), src = hx2 * hy2;
      const sweeps = fresh > list.length * 0.05 ? Math.min(300, 20 + 2 * Math.ceil(Math.sqrt(fresh))) : 10;
      const w = 1.8;
      for (let it = 0; it < sweeps; it++) {
        for (let q = 0; q < list.length; q++) {
          const k = list[q], x = k % gw;
          const e = x < gw - 1 && stamp[k + 1] === L ? phi[k + 1] : 0;
          const wv = x > 0 && stamp[k - 1] === L ? phi[k - 1] : 0;
          const nv = k >= gw && stamp[k - gw] === L ? phi[k - gw] : 0;
          const sv = k + gw < gw * gh && stamp[k + gw] === L ? phi[k + gw] : 0;
          const g = (hy2 * (e + wv) + hx2 * (nv + sv) + src) / den;
          phi[k] += w * (g - phi[k]);
        }
      }
      const suction = new Float64Array(S.nc);
      const cellA = this.hx * this.hy;
      for (let q = 0; q < list.length; q++) suction[cellComp[list[q]]] += phi[list[q]] * cellA;
      return suction;
    }
  }

  // ---------------------------------------------------------------- walls nearly lined up with the pixel grid
  // A straight wall a fraction of a degree off the screen's pixel grid can't be drawn smoothly: its
  // edge stays in one pixel column/row, then jumps one pixel, at regular intervals. Every layer
  // jumps at the same places, so the jumps stack into lines up the wall. Detected on the outer
  // edges of each part: long runs where the edge moves only in single-pixel steps, all in the same
  // direction, at regular spacing (curved surfaces step at changing spacing and are skipped).
  function gridWalls(R, S, pxMm, pyMm, opts) {
    const out = [];
    const maxTan = Math.tan(opts.gridMaxAngle * Math.PI / 180);
    const scan = (seq, pitchMm, stepMm, axis, side, posOf, c) => {
      // seq: edge coordinate per row (or column), -1 where the part is absent
      const minN = Math.ceil(opts.gridMinLength / pitchMm);
      let a = 0;
      while (a < seq.length) {
        while (a < seq.length && seq[a] < 0) a++;
        let b = a + 1, dir = 0;
        while (b < seq.length && seq[b] >= 0) {
          const d = seq[b] - seq[b - 1];
          if (d === 0) { b++; continue; }
          if (Math.abs(d) !== 1 || (dir && d !== dir)) break;
          dir = d; b++;
        }
        const n = b - a;
        if (n >= minN && dir) {
          const steps = [];
          for (let k = a + 1; k < b; k++) if (seq[k] !== seq[k - 1]) steps.push(k);
          const gaps = []; for (let k = 1; k < steps.length; k++) gaps.push(steps[k] - steps[k - 1]);
          let regular = true;
          if (gaps.length >= 2) {
            const m = gaps.reduce((x, y) => x + y, 0) / gaps.length;
            const sd = Math.sqrt(gaps.reduce((x, y) => x + (y - m) ** 2, 0) / gaps.length);
            regular = sd <= 0.2 * m + 1.5;
          }
          // angle from the spacing between steps (precise), not from steps ÷ length (coarse
          // when only a few steps fit on the wall); needs at least two steps
          const g2 = gaps.slice().sort((x, y) => x - y);
          const tanA = g2.length ? stepMm / (g2[g2.length >> 1] * pitchMm) : Infinity;
          if (regular && tanA <= maxTan && steps.length >= 2) {
            out.push({ axis, side, dir, tan: tanA, steps: steps.length, lenMm: n * pitchMm, comp: c, box: posOf(a, b, seq) });
          }
        }
        a = Math.max(b, a + 1);
      }
    };
    for (let c = 0; c < S.nc; c++) {
      const w = S.bx1[c] - S.bx0[c], hgt = S.by1[c] - S.by0[c] + 1;
      if (w * pxMm < opts.gridMinLength && hgt * pyMm < opts.gridMinLength) continue;
      // left/right edge per row → walls running along screen Y
      const left = new Int32Array(hgt).fill(-1), right = new Int32Array(hgt).fill(-1);
      // top/bottom edge per column → walls running along screen X
      const top = new Int32Array(w + 1).fill(-1), bot = new Int32Array(w + 1).fill(-1);
      for (let y = S.by0[c]; y <= S.by1[c]; y++) {
        for (let i = R.rowPtr[y]; i < R.rowPtr[y + 1]; i++) {
          if (S.comp[i] !== c) continue;
          const k = y - S.by0[c];
          if (left[k] < 0 || R.x0[i] < left[k]) left[k] = R.x0[i];
          if (R.x1[i] - 1 > right[k]) right[k] = R.x1[i] - 1;
          for (let x = R.x0[i]; x < R.x1[i]; x++) {
            const q = x - S.bx0[c];
            if (top[q] < 0) top[q] = y;
            bot[q] = y;
          }
        }
      }
      const rowsBox = (a, b, seq) => { let lo = Infinity, hi = -1; for (let k = a; k < b; k++) { lo = Math.min(lo, seq[k]); hi = Math.max(hi, seq[k]); } return { x0: lo, x1: hi + 1, y0: S.by0[c] + a, y1: S.by0[c] + b - 1 }; };
      const colsBox = (a, b, seq) => { let lo = Infinity, hi = -1; for (let k = a; k < b; k++) { lo = Math.min(lo, seq[k]); hi = Math.max(hi, seq[k]); } return { x0: S.bx0[c] + a, x1: S.bx0[c] + b, y0: lo, y1: hi }; };
      scan(left, pyMm, pxMm, 'y', 'left', rowsBox, c);
      scan(right, pyMm, pxMm, 'y', 'right', rowsBox, c);
      scan(top, pxMm, pyMm, 'x', 'top', colsBox, c);
      scan(bot, pxMm, pyMm, 'x', 'bottom', colsBox, c);
    }
    return out;
  }

  // ---------------------------------------------------------------- grouping
  function near(a, b, m) {
    return a.x0 - m <= b.x1 && b.x0 - m <= a.x1 && a.y0 - m <= b.y1 && b.y0 - m <= a.y1;
  }
  function unionBox(a, b) {
    return { x0: Math.min(a.x0, b.x0), y0: Math.min(a.y0, b.y0), x1: Math.max(a.x1, b.x1), y1: Math.max(a.y1, b.y1) };
  }

  class Grouper {
    constructor(margin) { this.margin = margin; this.open = {}; this.groups = []; this.layer = -1; }
    add(r) {
      if (r.layer !== this.layer) {
        for (const t in this.open) this.open[t] = this.open[t].filter((g) => g.last >= r.layer - 1);
        this.layer = r.layer;
      }
      const list = this.open[r.type] || (this.open[r.type] = []);
      let g = null;
      for (const c of list) {
        if (c.last === r.layer && (near(c.curBox, r.bbox, this.margin) || (c.prevBox && near(c.prevBox, r.bbox, this.margin)))) { g = c; break; }
        if (c.last === r.layer - 1 && near(c.curBox, r.bbox, this.margin)) { g = c; break; }
      }
      if (!g) {
        g = { type: r.type, first: r.layer, last: r.layer, bbox: { ...r.bbox }, curBox: { ...r.bbox }, prevBox: null, layerBoxes: [], m: {} };
        list.push(g); this.groups.push(g);
      } else {
        if (r.layer === g.last) g.curBox = unionBox(g.curBox, r.bbox);
        else { g.prevBox = g.curBox; g.curBox = { ...r.bbox }; g.last = r.layer; }
        g.bbox = unionBox(g.bbox, r.bbox);
      }
      g.layerBoxes.push([r.layer, r.bbox.x0, r.bbox.y0, r.bbox.x1, r.bbox.y1]);
      for (const k in r.m) {
        const v = r.m[k];
        if (k === 'startsFree') g.m[k] = g.m[k] === undefined ? v : g.m[k];
        else if (k.startsWith('min')) g.m[k] = g.m[k] === undefined ? v : Math.min(g.m[k], v);
        else g.m[k] = g.m[k] === undefined ? v : Math.max(g.m[k], v);
      }
    }
  }

  // ---------------------------------------------------------------- analysis
  function analyze(buf, userOpts, onProgress) {
    const opts = Object.assign({}, DEFAULT_OPTS, userOpts || {});
    const t0 = Date.now();
    const h = parseHeader(buf);
    const idx = indexLayers(buf, h);
    const bytes = new Uint8Array(buf);
    const W = h.resolutionX, H = h.resolutionY, N = h.layerCount;
    const pxMm = h.displayWidth / W, pyMm = h.displayHeight / H, pxArea = pxMm * pyMm;
    const lh = h.layerHeight || (N > 1 ? idx.posZ[1] - idx.posZ[0] : 0.05);
    const islandMinPx = Math.max(2, opts.islandMinArea / pxArea);
    const ident = (h.machineName + ' ' + h.machineType).toLowerCase();
    const profile = profileFor(h, opts);
    let peelMode = ['tilt', 'lift', 'measured'].includes(opts.peelMode) ? opts.peelMode : (profile && profile.peel ? 'measured' : (/ultra|tilt/.test(ident) ? 'tilt' : 'lift'));
    if (peelMode === 'measured' && !(profile && profile.peel)) peelMode = /ultra|tilt/.test(ident) ? 'tilt' : 'lift';
    const PP = peelMode === 'measured' ? profile.peel : null;
    const plateOn = opts.plateTerm !== 'off';
    const time = estimateTime(h, idx, profile && profile.timing);
    const normalFrom = firstNormalLayer(h, idx);
    // seconds since the first normal-exposure layer started (from the time model, or 8 s per layer)
    const sinceBottom = (L) => (time ? time.start[L] - time.start[normalFrom] : (L - normalFrom) * 8);
    const layerEdgeY = new Float32Array(N), platePull = new Float32Array(N);
    const grid = peelMode === 'lift' ? new SuctionGrid(W, H, pxMm, pyMm, opts.cellMm) : null;
    const strengthK = STRENGTH_BASE[peelMode] * opts.strengthFactor;
    const loadMinPx = 1 / pxArea; // parts under 1 mm² carry negligible peel load
    const peelLoad = new Float32Array(N), minSafety = new Float32Array(N).fill(Infinity);
    const grouper = new Grouper(Math.ceil(2 / pxMm));
    const areaMm2 = new Float32Array(N);
    let rawCount = 0, truncated = false, checksumBad = 0;

    const joins = []; // [layer, x0, y0, x1, y1] where floating material joins the plate-connected model
    let greyPixels = 0, litPixels = 0;
    const wallHits = []; // walls nearly lined up with the pixel grid, per sampled layer
    const firstSample = Math.min(N - 1, (h.bottomLayerCount || 0) + (h.transitionLayerCount || 0) + 1);
    const sampleEvery = Math.max(1, Math.floor((N - firstSample) / 200));
    const raw = (type, layer, bbox, m) => {
      if (rawCount > opts.maxIssues * 40) { truncated = true; return; }
      rawCount++;
      grouper.add({ type, layer, bbox, m });
    };

    // cavity (hollow) tracking across layers
    const cav = { par: [], vent: [], sealed: [], entries: [] };
    const cavNew = (layer, sealed) => {
      const id = cav.par.length;
      cav.par.push(id); cav.vent.push(Infinity); cav.sealed.push(sealed); cav.entries.push([]);
      return id;
    };
    const cavFind = (a) => { while (cav.par[a] !== a) { cav.par[a] = cav.par[cav.par[a]]; a = cav.par[a]; } return a; };
    const cavUnion = (a, b) => {
      a = cavFind(a); b = cavFind(b);
      if (a === b) return a;
      if (b < a) { const t = a; a = b; b = t; }
      cav.par[b] = a;
      cav.vent[a] = Math.min(cav.vent[a], cav.vent[b]);
      cav.sealed[a] = cav.sealed[a] || cav.sealed[b];
      const ea = cav.entries[a], eb = cav.entries[b];
      for (let k = 0; k < eb.length; k++) ea.push(eb[k]);
      cav.entries[b] = null;
      return a;
    };
    const cavVent = (a, layer) => { a = cavFind(a); if (layer < cav.vent[a]) cav.vent[a] = layer; };

    let P = null, PS = null, pAnch = null, pStr = null, PB = null, pHoleCav = null;
    const mb = { x0: Infinity, y0: Infinity, x1: -1, y1: -1, l0: -1, l1: -1 };
    let prevTot = 0;

    for (let L = 0; L < N; L++) {
      const R = decodeRuns(bytes, idx.dataOff[L], idx.dataLen[L], W, H, opts.threshold, idx.codec);
      if (!R.checksumOk) checksumBad++;
      const S = label(R, true);
      layerEdgeY[L] = R.n * 2 * pyMm; // edge length along screen Y: every run has two ends, one pixel row tall
      if (R.n) {
        if (mb.l0 < 0) mb.l0 = L;
        mb.l1 = L;
        if (R.minY < mb.y0) mb.y0 = R.minY;
        if (R.maxY > mb.y1) mb.y1 = R.maxY;
        for (let c = 0; c < S.nc; c++) { if (S.bx0[c] < mb.x0) mb.x0 = S.bx0[c]; if (S.bx1[c] > mb.x1) mb.x1 = S.bx1[c]; }
      }
      let tot = 0;
      for (let c = 0; c < S.nc; c++) tot += S.area[c];
      areaMm2[L] = tot * pxArea;

      // ---- solid support analysis
      const anch = new Uint8Array(S.nc), ovSum = new Float64Array(S.nc), strSum = new Float64Array(S.nc);
      const strength = new Float64Array(S.nc);
      if (L === 0) {
        anch.fill(1);
        for (let c = 0; c < S.nc; c++) strength[c] = S.area[c];
      } else {
        if (P) {
          // total overlap per (current part, part below) pair first, then cap by the strength below
          const pairs = new Map();
          const K = PS.nc + 1;
          overlapPairs(R, S.comp, P, PS.comp, (c, p, ov) => {
            const key = c * K + p;
            pairs.set(key, (pairs.get(key) || 0) + ov);
          });
          const fromFloating = new Uint8Array(S.nc);
          for (const [key, ov] of pairs) {
            const c = Math.floor(key / K), p = key - c * K;
            ovSum[c] += ov;
            if (pAnch[p]) { anch[c] = 1; strSum[c] += Math.min(pStr[p], ov); }
            else fromFloating[c] = 1;
          }
          // a floating piece that merges into plate-connected material here: remember where
          for (let c = 0; c < S.nc; c++) if (anch[c] && fromFloating[c]) joins.push([L, S.bx0[c], S.by0[c], S.bx1[c], S.by1[c]]);
        }
        for (let c = 0; c < S.nc; c++) strength[c] = Math.min(S.area[c], strSum[c]);
      }

      // ---- peel load per part
      let load;
      if (peelMode === 'measured') {
        // edge length along screen Y = each run end is one pixel row tall
        const edge = new Float64Array(S.nc);
        for (let i = 0; i < R.n; i++) edge[S.comp[i]] += 2 * pyMm;
        load = new Float64Array(S.nc);
        const slow = PP.slowFactor > 0 && profile.timing && L < (profile.timing.slowLayers || 0) ? PP.slowFactor : 1;
        let tl = PP.base, te = 0;
        for (let c = 0; c < S.nc; c++) {
          load[c] = slow * (PP.kArea * S.area[c] * pxArea + PP.kEdge * edge[c]);
          tl += load[c]; te += edge[c];
        }
        tl = PP.base * slow + (tl - PP.base);
        const z = idx.posZ[L] || (L + 1) * lh;
        // Extra pull after the long bottom exposures, fading with time once normal layers start
        // (older profiles: fading with height, plateLambda).
        if (!plateOn || !(PP.plateA > 0)) platePull[L] = 0;
        else if (PP.plateTau > 0) platePull[L] = slow * PP.plateA * Math.exp(-Math.max(0, sinceBottom(L)) / PP.plateTau);
        else if (PP.plateLambda > 0) platePull[L] = PP.plateA * Math.exp(-z / PP.plateLambda);
        else platePull[L] = 0;
        peelLoad[L] = tl + platePull[L];
      } else if (peelMode === 'tilt') {
        const t = tiltLoads(R, S, pxMm, pyMm, W, loadMinPx, opts.tiltAxis);
        load = t.load; peelLoad[L] = t.layerLoad;
      } else {
        const suction = grid.update(L, R, S);
        const ls = idx.liftSpeed[L] > 0 ? idx.liftSpeed[L] : (h.liftSpeed || opts.liftRefSpeed);
        const vf = ls / opts.liftRefSpeed;
        load = new Float64Array(S.nc);
        let tl = 0;
        for (let c = 0; c < S.nc; c++) {
          load[c] = suction[c] * vf + 5 * S.area[c] * pxArea;
          tl += load[c];
        }
        peelLoad[L] = tl;
      }

      for (let c = 0; c < S.nc; c++) {
        const bbox = { x0: S.bx0[c], y0: S.by0[c], x1: S.bx1[c], y1: S.by1[c] };
        const aMm = S.area[c] * pxArea;
        if (!anch[c]) {
          if (S.area[c] >= islandMinPx) raw('island', L, bbox, { area: aMm, startsFree: ovSum[c] === 0 ? 1 : 0 });
          continue;
        }
        if (L === 0) continue;
        if (aMm >= opts.weakMinArea && strength[c] > 0 && load[c] > 0) {
          const sf = strengthK * strength[c] * pxArea / load[c];
          if (sf < minSafety[L]) minSafety[L] = sf;
          if (sf < opts.minSafety) raw('weak', L, bbox, { area: aMm, minSupport: strength[c] * pxArea, load: load[c], minSf: sf });
        }
        const newMm = (S.area[c] - ovSum[c]) * pxArea;
        if (newMm >= opts.overhangCheckMinArea) {
          const d = overhangDistance(R, S.comp, c, bbox, P, pxMm, pyMm, opts.overhangMaxDist);
          if (d.maxMm >= opts.overhangMaxDist && d.box) raw('overhang', L, d.box, { dist: d.maxMm, newArea: newMm });
        }
      }

      // ---- sudden area increase
      if (L > 0 && prevTot > 0) {
        const inc = (tot - prevTot) * pxArea;
        if (inc >= opts.jumpMinArea && tot >= prevTot * (1 + opts.jumpPct / 100)) {
          let bb = null;
          for (let c = 0; c < S.nc; c++) {
            const b = { x0: S.bx0[c], y0: S.by0[c], x1: S.bx1[c], y1: S.by1[c] };
            bb = bb ? unionBox(bb, b) : b;
          }
          raw('jump', L, bb, { from: prevTot * pxArea, to: tot * pxArea, inc });
        }
      }

      // ---- hollows: suction cups and resin traps
      let CB = null, holeCav = null;
      if (R.n) {
        CB = buildBackground(R, W, H);
        const lab = CB.lab;
        holeCav = new Int32Array(lab.nc).fill(-1);
        let anyHole = false;
        for (let k = 0; k < lab.nc; k++) if (!lab.outside[k]) { anyHole = true; break; }
        const prevHasHoles = PB && pHoleCav && pHoleCav.some((v) => v >= 0);
        if (anyHole || prevHasHoles) {
          const ventNow = new Uint8Array(lab.nc);
          const parents = new Map();
          for (let k = 0; k < lab.nc; k++) {
            if (lab.outside[k]) continue;
            if (L > 0 && (!PB || lab.by0[k] < PB.B.minY || lab.by1[k] > PB.B.maxY)) ventNow[k] = 1;
          }
          if (PB) {
            overlapPairs(CB.B, lab.comp, PB.B, PB.lab.comp, (h, p, ov) => {
              const curOut = lab.outside[h], prevOut = PB.lab.outside[p];
              if (!curOut) {
                if (prevOut) ventNow[h] = 1;
                else {
                  let s = parents.get(h);
                  if (!s) { s = new Set(); parents.set(h, s); }
                  s.add(pHoleCav[p]);
                }
              } else if (!prevOut) cavVent(pHoleCav[p], L);
            });
            // previous hollows in rows that are now completely empty have opened up
            for (let p = 0; p < PB.lab.nc; p++) {
              if (PB.lab.outside[p] || pHoleCav[p] < 0) continue;
              if (PB.lab.by0[p] < CB.B.minY || PB.lab.by1[p] > CB.B.maxY) cavVent(pHoleCav[p], L);
            }
          }
          for (let k = 0; k < lab.nc; k++) {
            if (lab.outside[k]) continue;
            const ps = parents.get(k);
            let c;
            // At layer 0 the "lid" is the build plate itself (e.g. openings in a raft): not a suction cup.
            if (!ps || !ps.size) c = cavNew(L, !ventNow[k] && L > 0);
            else { let it = null; for (const v of ps) it = it === null ? cavFind(v) : cavUnion(it, v); c = it; }
            if (ventNow[k]) cavVent(c, L);
            holeCav[k] = cavFind(c);
            cav.entries[holeCav[k]].push([L, lab.area[k], lab.bx0[k], lab.by0[k], lab.bx1[k], lab.by1[k]]);
          }
        }
      } else if (PB && pHoleCav) {
        for (let p = 0; p < pHoleCav.length; p++) if (pHoleCav[p] >= 0) cavVent(pHoleCav[p], L);
      }

      greyPixels += R.grey; litPixels += tot;
      if (opts.gridMaxAngle > 0 && L >= firstSample && (L - firstSample) % sampleEvery === 0) {
        for (const w of gridWalls(R, S, pxMm, pyMm, opts)) { w.layer = L; wallHits.push(w); }
      }
      P = R; PS = S; pAnch = anch; pStr = strength; prevTot = tot;
      PB = CB; pHoleCav = holeCav;
      if (onProgress && (L % 10 === 0 || L === N - 1)) onProgress(L + 1, N);
    }

    // ---- classify hollows
    const issues = [];
    const lastLayer = N - 1;
    for (let c = 0; c < cav.par.length; c++) {
      if (cav.par[c] !== c) continue;
      const E = cav.entries[c];
      if (!E || !E.length) continue;
      let s = Infinity, e = -1, vol = 0;
      for (const en of E) { if (en[0] < s) s = en[0]; if (en[0] > e) e = en[0]; vol += en[1]; }
      vol *= pxArea * lh;
      const vent = cav.vent[c];
      const trapped = vent === Infinity && e < lastLayer;
      if (trapped && vol >= opts.trapMinVolume) {
        issues.push(makeHollowIssue('trap', E, s, e, { volume: vol, maxArea: maxArea(E, e) * pxArea }));
        continue;
      }
      if (cav.sealed[c]) {
        const cupEnd = Math.min(vent - 1, e);
        if (cupEnd >= s + 1 && (cupEnd - s + 1) * lh >= opts.cupMinDepth) {
          const sub = E.filter((en) => en[0] <= cupEnd);
          const ma = maxArea(sub, cupEnd) * pxArea;
          if (ma >= opts.cupMinArea) issues.push(makeHollowIssue('cup', sub, s, cupEnd, { maxArea: ma, ventedAt: vent === Infinity ? null : vent }));
        }
      }
    }
    function maxArea(E, upto) {
      const per = new Map();
      for (const en of E) if (en[0] <= upto) per.set(en[0], (per.get(en[0]) || 0) + en[1]);
      let m = 0; for (const v of per.values()) if (v > m) m = v;
      return m;
    }
    function makeHollowIssue(type, E, s, e, m) {
      let bb = null;
      const layerBoxes = E.map((en) => {
        const b = { x0: en[2], y0: en[3], x1: en[4], y1: en[5] };
        bb = bb ? unionBox(bb, b) : b;
        return [en[0], en[2], en[3], en[4], en[5]];
      });
      return { type, first: s, last: e, bbox: bb, layerBoxes, m };
    }

    let bridges = 0;
    const margin = Math.ceil(2 / pxMm);
    for (const g of grouper.groups) {
      delete g.curBox; delete g.prevBox;
      if (g.type === 'island') {
        const j = joins.find((q) => q[0] === g.last + 1 && near({ x0: q[1], y0: q[2], x1: q[3], y1: q[4] }, g.bbox, margin));
        if (j) {
          g.m.joinsAt = j[0];
          // The first sliver(s) of a bridge between supports: unconnected for a layer or two, then
          // bonded on both sides. Too small and short-lived to fail, so it isn't reported.
          if (g.last - g.first + 1 <= opts.bridgeLayers && g.m.area <= opts.bridgeMaxArea) { bridges++; continue; }
        }
      }
      issues.push(g);
    }
    if (mb.l0 >= 0 && opts.supportReach > 0) {
      const strict = new Map();
      for (const g of grouper.groups) if (g.type === 'weak') for (const lb of g.layerBoxes) {
        let a = strict.get(lb[0]); if (!a) strict.set(lb[0], (a = [])); a.push([lb[1], lb[2], lb[3], lb[4]]);
      }
      for (const it of supportCoverage(buf, h, idx, mb, opts, strict)) issues.push(it);
    }

    // ---- group wall detections by angle: walls at the same angle share the same fix (one rotation),
    // and on a tilted part the same wall drifts sideways from layer to layer
    const wallGroups = [];
    for (const w of wallHits) {
      const ang = Math.atan(w.tan) * 180 / Math.PI;
      let g = wallGroups.find((q) => q.axis === w.axis && Math.abs(q.ang - ang) < Math.max(0.03, 0.1 * q.ang));
      if (!g) { g = { axis: w.axis, ang, angs: [], first: w.layer, last: w.layer, bbox: { ...w.box }, hits: [], lenMm: 0 }; wallGroups.push(g); }
      g.angs.push(ang); g.hits.push(w);
      g.first = Math.min(g.first, w.layer); g.last = Math.max(g.last, w.layer);
      g.bbox = unionBox(g.bbox, w.box); g.lenMm = Math.max(g.lenMm, w.lenMm);
      g.ang = g.angs.reduce((x, y) => x + y, 0) / g.angs.length;
    }
    const noAA = greyPixels === 0;
    for (const g of wallGroups) {
      const layersSeen = new Set(g.hits.map((w) => w.layer)).size;
      if (layersSeen < 5) continue; // seen on at least 5 sampled layers
      const ang = g.angs.slice().sort((x, y) => x - y)[g.angs.length >> 1];
      const stepMm = g.axis === 'y' ? pxMm : pyMm;
      const spacing = stepMm / Math.tan(ang * Math.PI / 180);
      const layerBoxes = [];
      // highlight continuously between sampled layers of the same wall (up to 3 samples apart)
      const hs = g.hits.slice().sort((x, y) => x.layer - y.layer);
      for (let k = 0; k < hs.length; k++) {
        const w = hs[k], nextL = k + 1 < hs.length ? hs[k + 1].layer : w.layer + sampleEvery;
        const nb = k + 1 < hs.length ? hs[k + 1] : null;
        const bridge = nb && nextL - w.layer <= 3 * sampleEvery;
        const upto = bridge ? nextL : w.layer + sampleEvery;
        for (let L = w.layer; L < Math.min(N, upto); L++) {
          // the wall moves from layer to layer on a sloped part: interpolate between samples
          const f = bridge ? (L - w.layer) / (nextL - w.layer) : 0, lerp = (a, b) => Math.round(a + (b - a) * f);
          const b2 = bridge ? nb.box : w.box;
          layerBoxes.push([L, lerp(w.box.x0, b2.x0), lerp(w.box.y0, b2.y0), lerp(w.box.x1, b2.x1), lerp(w.box.y1, b2.y1)]);
        }
      }
      layerBoxes.sort((a, b) => a[0] - b[0]);
      issues.push({ type: 'grid', first: g.first, last: Math.min(N - 1, g.last + sampleEvery - 1), bbox: g.bbox, layerBoxes, m: { angle: ang, spacing, length: g.lenMm, axis: g.axis, noAA, walls: new Set(g.hits.map((w) => w.side)).size } });
    }

    const fmtG = (g) => (g >= 1000 ? (g / 1000).toFixed(g >= 10000 ? 0 : 1) + ' kg' : Math.round(g) + ' g');
    // describe + rank
    const fmt = (v, d) => (v >= 100 ? v.toFixed(0) : v.toFixed(d === undefined ? 1 : d));
    const z = (l) => (idx.posZ[l] || l * lh).toFixed(2);
    for (const g of issues) {
      const span = g.last - g.first + 1;
      const range = span > 1 ? `layers ${g.first}–${g.last} (Z ${z(g.first)}–${z(g.last)} mm)` : `layer ${g.first} (Z ${z(g.first)} mm)`;
      switch (g.type) {
        case 'island':
          g.title = 'Unsupported island';
          g.severity = 3;
          g.text = `A separate piece of resin starts at layer ${g.first} with nothing beneath it and stays unconnected to the plate for ${span} layer${span > 1 ? 's' : ''} (up to ${fmt(g.m.area, 2)} mm²)` +
            (g.m.joinsAt !== undefined ? `, then joins the rest of the model at layer ${g.m.joinsAt}. Until then it can cure onto the FEP, and a seam or blob often forms where it joins.` : `. It will cure onto the FEP or float in the vat.`) +
            ' Add a support under it.';
          break;
        case 'weak': {
          g.title = 'Weak support';
          g.severity = g.m.minSf < opts.minSafety * 0.4 ? 3 : 2;
          const why = peelMode === 'measured'
            ? `the peel pull on this part reaches about ${fmtG(g.m.load)}`
            : peelMode === 'tilt'
              ? `the tilt peel pulls across up to ${fmt(g.m.load, 1)} mm of this part`
              : `the lift suction on this part reaches a load index of ${fmt(g.m.load, 0)}`;
          g.text = `Estimated safety factor ${g.m.minSf.toFixed(2)}× (below ${opts.minSafety}×), ${range}: ${why}, but at its narrowest it is held by only about ${fmt(g.m.minSupport, 2)} mm² of support. The tips may snap or the part may tear off. Add more or thicker supports.${opts.strengthFactor === 1 ? (peelMode === 'measured' ? ' (Peel pull measured for this printer; support strength is a default based on what your earlier prints held.)' : ' (Uncalibrated estimate.)') : ''}`;
          break;
        }
        case 'overhang':
          g.title = 'Unsupported overhang';
          g.severity = g.m.dist > opts.overhangMaxDist * 2 ? 3 : 2;
          g.text = `New resin is cured up to ${fmt(g.m.dist, 1)} mm away from anything in the layer below, ${range}. Large flat overhangs tend to sag, delaminate or stick to the FEP. Add supports under this edge or tilt the model.`;
          break;
        case 'jump':
          g.title = 'Sudden area increase';
          g.severity = g.m.inc > opts.jumpMinArea * 4 ? 2 : 1;
          g.text = `Cured area jumps by ${fmt(g.m.inc, 0)} mm² in one layer (to ${fmt(g.m.to, 0)} mm²) at ${range}. A large flat face against the FEP gives a strong peel force. Tilting the model usually fixes this.`;
          break;
        case 'cup':
          g.title = 'Suction cup';
          g.severity = g.m.maxArea >= 50 ? 3 : 2;
          g.text = `A hollow of up to ${fmt(g.m.maxArea)} mm² is closed on the build-plate side and open toward the FEP, ${range}. Each lift pulls a vacuum on it, which can tear the part or the supports. Add a vent hole near the closed end or reorient the model.${g.m.ventedAt ? ` It opens to the outside at layer ${g.m.ventedAt}.` : ''}`;
          break;
        case 'support': {
          g.title = 'Add supports here';
          g.severity = g.m.area >= 10 ? 3 : 2;
          const pts = g.points.slice(0, 6).map((p) => `(${(p.x * pxMm).toFixed(1)}, ${(p.y * pyMm).toFixed(1)}, Z ${z(p.layer)})`).join(', ');
          g.text = `About ${fmt(g.m.area)} mm² of the underside, ${range}, is more than ${opts.supportReach} mm from any support and too flat to hold itself up. Add ${g.m.count} support${g.m.count > 1 ? 's' : ''} at the green markers, lowest first. Screen X, Y in mm: ${pts}${g.points.length > 6 ? ', …' : ''}.`;
          break;
        }
        case 'grid': {
          g.title = 'Lines on a wall (pixel grid)';
          g.severity = g.m.noAA ? 2 : 1;
          const along = g.m.axis === 'y' ? 'Y' : 'X';
          g.text = `${g.m.walls > 1 ? 'Straight walls' : 'A straight wall'} (up to ${fmt(g.m.length, 0)} mm long), ${range}, ${g.m.walls > 1 ? 'run' : 'runs'} ${g.m.angle.toFixed(2)}° off the printer's ${along} axis. ` +
            `The edge can't follow that exactly, so it jumps one pixel (${Math.round((g.m.axis === 'y' ? pxMm : pyMm) * 1000)} µm) every ${g.m.spacing >= 10 ? g.m.spacing.toFixed(0) : g.m.spacing.toFixed(1)} mm, and the jumps line up from layer to layer into ${g.m.spacing >= 0.5 ? 'visible vertical lines' : 'fine vertical lines'} on the wall${g.m.walls > 1 ? 's' : ''}. ` +
            `To remove them, rotate the model about the vertical axis by ${g.m.angle.toFixed(2)}° so the wall${g.m.walls > 1 ? 's line' : ' lines'} up exactly with the axis (if the lines get closer together instead, rotate the other way)` +
            (g.m.noAA ? ', or turn on anti-aliasing in the slicer to soften them.' : '. Anti-aliasing is already on, so they should be faint.');
          break;
        }
        case 'trap':
          g.title = 'Resin trap';
          g.severity = 3;
          g.text = `A fully enclosed hollow of about ${fmt(g.m.volume, 0)} mm³, ${range}. Uncured resin will be sealed inside and can crack the part later. While it is being printed it also acts as a suction cup. Add drain holes near the plate-side end and the opposite end.`;
          break;
      }
      g.bboxMm = { x0: g.bbox.x0 * pxMm, y0: g.bbox.y0 * pyMm, x1: g.bbox.x1 * pxMm, y1: (g.bbox.y1 + 1) * pyMm };
    }
    issues.sort((a, b) => b.severity - a.severity || a.first - b.first);
    if (issues.length > opts.maxIssues) { issues.length = opts.maxIssues; truncated = true; }

    const settings = checkSettings(h, idx, areaMm2, checksumBad);
    if (litPixels > 0) {
      const aa = h.antiAliasingLevel || 0;
      if (noAA) settings.push({ severity: 2, title: 'Anti-aliasing is off', text: `None of the layers contains a single grey pixel, so every edge is a hard step between fully on and fully off pixels` + (aa > 1 ? ` (the file's header says anti-aliasing level ${aa}, but no anti-aliasing was applied to the layer images)` : '') + `. Turning anti-aliasing on in the slicer smooths walls and curves, and softens the lines on walls that are nearly lined up with the pixel grid.` });
    }
    const skip = Math.min(N - 1, (h.bottomLayerCount || 0) + (h.transitionLayerCount || 0));
    let pk = skip; for (let i = skip + 1; i < N; i++) if (peelLoad[i] > peelLoad[pk]) pk = i;
    if (N > 1 && peelLoad[pk] > 0) {
      const plateShare = peelLoad[pk] > 0 ? platePull[pk] / peelLoad[pk] : 0;
      settings.push({ severity: 1, title: 'Highest peel load', text: `Layer ${pk} (Z ${(idx.posZ[pk] || 0).toFixed(2)} mm) has the strongest estimated peel pull above the bottom layers${peelMode === 'tilt' ? ` (peel line ${peelLoad[pk].toFixed(1)} mm wide)` : ''}` +
        (peelMode === 'measured' ? ` (about ${fmtG(peelLoad[pk])})` : '') +
        (plateShare > 0.5 ? (PP.plateTau > 0
          ? `, mostly from the extra pull that follows the long bottom exposures: it fades over the first ~${Math.round(3 * PP.plateTau / 60)} minutes after layer ${normalFrom}, the first at normal exposure. The support bases just above the raft take this load.`
          : `, mostly because the build plate is still close to the film there (the first ~${(3 * PP.plateLambda).toFixed(1)} mm pull hardest on this printer). The support bases just above the raft take this load.`) : '.') + ' If prints fail, check this height first.' });
    }
    return {
      header: h, opts,
      index: { codec: idx.codec, dataOff: idx.dataOff, dataLen: idx.dataLen, posZ: idx.posZ, exposure: idx.exposure, waitBeforeCure: idx.waitBeforeCure, waitAfterCure: idx.waitAfterCure, waitAfterLift: idx.waitAfterLift },
      areaMm2, issues, settings, truncated, bridges, normalFrom, peelMode, peelLoad, minSafety, layerEdgeY, platePull, time,
      profile: profile ? { name: profile.name, source: profile.source, peel: profile.peel, timing: profile.timing } : null, modelBox: mb.l0 < 0 ? null : mb,
      pixelMm: [pxMm, pyMm], seconds: (Date.now() - t0) / 1000,
    };
  }

  // ---------------------------------------------------------------- print settings sanity checks
  function checkSettings(h, idx, areaMm2, checksumBad) {
    const out = [];
    const add = (sev, title, text) => out.push({ severity: sev, title, text });
    if (checksumBad) add(3, 'Damaged layer data', `${checksumBad} layer(s) failed the file's own checksum. The file may be corrupted; slice and export it again.`);
    if (h.layerHeight > 0.1) add(2, 'Thick layers', `Layer height is ${h.layerHeight.toFixed(3)} mm. Above 0.1 mm most resins need much longer exposure and peel forces rise.`);
    if (h.bottomLayerCount < 2) add(2, 'Very few bottom layers', `Only ${h.bottomLayerCount} bottom layer(s). Plate adhesion may be weak; 3–6 is typical.`);
    else if (h.bottomLayerCount > 12) add(1, 'Many bottom layers', `${h.bottomLayerCount} bottom layers. This is usually more than needed and can cause elephant-foot on the base.`);
    if (h.exposureTime > 0 && (h.exposureTime < 0.8 || h.exposureTime > 12)) add(1, 'Unusual exposure time', `Normal exposure is ${h.exposureTime.toFixed(2)} s. Check this against your resin's recommended settings.`);
    if (h.exposureTime > 0 && h.bottomExposureTime > 0 && h.bottomExposureTime < h.exposureTime * 4) add(2, 'Short bottom exposure', `Bottom exposure (${h.bottomExposureTime.toFixed(1)} s) is under 4× the normal exposure (${h.exposureTime.toFixed(1)} s). Prints may not stick to the plate.`);
    if (h.liftHeight > 0 && h.liftHeight < 3) add(2, 'Low lift height', `Lift height is ${h.liftHeight.toFixed(1)} mm. The FEP may not fully release before the next layer.`);
    if (h.bottomLiftHeight > 0 && h.bottomLiftHeight < 3) add(2, 'Low bottom lift height', `Bottom lift height is ${h.bottomLiftHeight.toFixed(1)} mm.`);
    if (h.liftSpeed > 300) add(2, 'Fast lift speed', `Lift speed is ${h.liftSpeed.toFixed(0)} mm/min. Fast lifts increase peel forces on large layers and thin supports.`);
    let maxA = 0, maxL = 0;
    for (let i = Math.min(h.bottomLayerCount, areaMm2.length - 1); i < areaMm2.length; i++) if (areaMm2[i] > maxA) { maxA = areaMm2[i]; maxL = i; }
    const plate = h.displayWidth * h.displayHeight;
    if (plate > 0 && maxA > plate * 0.3) add(2, 'Very large layer', `Layer ${maxL} cures ${maxA.toFixed(0)} mm² (${(maxA / plate * 100).toFixed(0)}% of the screen). Expect high peel forces; slow the lift for those layers.`);
    if (areaMm2.length && areaMm2[0] > 0 && areaMm2[0] < 20 && maxA > 200) add(2, 'Small plate contact', `The first layer touches the plate with only ${areaMm2[0].toFixed(1)} mm² while later layers reach ${maxA.toFixed(0)} mm². The print may come off the plate.`);
    if (areaMm2.length && areaMm2[0] === 0) add(3, 'Empty first layer', 'Layer 0 has nothing to cure, so nothing will stick to the plate.');
    return out;
  }

  // ---------------------------------------------------------------- 3D preview
  // Rebuild a coarse voxel volume from the layers (value = fraction of each voxel that is
  // cured, 0–255), then extract a smooth surface with "surface nets".
  function buildVolume(buf, h, idx, box, opts, onProgress) {
    const bytes = new Uint8Array(buf);
    const W = h.resolutionX, H = h.resolutionY;
    const pxMm = h.displayWidth / W, pyMm = h.displayHeight / H, lh = h.layerHeight || 0.05;
    const maxVox = (opts && opts.maxVoxels) || 24e6;
    const thr = (opts && opts.threshold) || 128;
    const bw = (box.x1 - box.x0) * pxMm, bd = (box.y1 - box.y0 + 1) * pyMm, bh = (box.l1 - box.l0 + 1) * lh;
    const v = Math.max(pxMm, pyMm, lh, (opts && opts.voxelMm) || 0, Math.cbrt(bw * bd * bh / maxVox));
    // opts.native: one voxel per screen pixel per layer (close-up view)
    const sx = opts && opts.native ? 1 : Math.max(1, Math.round(v / pxMm));
    const sy = opts && opts.native ? 1 : Math.max(1, Math.round(v / pyMm));
    const lz = opts && opts.native ? 1 : Math.max(1, Math.round(v / lh));
    const nx = Math.ceil((box.x1 - box.x0) / sx) + 2, ny = Math.ceil((box.y1 - box.y0 + 1) / sy) + 2;
    const nz = Math.ceil((box.l1 - box.l0 + 1) / lz) + 2;
    const vol = new Uint8Array(nx * ny * nz);
    const slab = new Float32Array(nx * ny);
    const norm = 255 / (sx * sy * lz);
    for (let k = 0; k < nz - 2; k++) {
      slab.fill(0);
      for (let L = box.l0 + k * lz; L < Math.min(box.l1 + 1, box.l0 + (k + 1) * lz); L++) {
        const R = decodeRuns(bytes, idx.dataOff[L], idx.dataLen[L], W, H, thr, idx.codec);
        for (let i = 0; i < R.n; i++) {
          const cy = ((R.y[i] - box.y0) / sy | 0) + 1;
          const a = R.x0[i] - box.x0, b = R.x1[i] - box.x0;
          const c0 = (a / sx) | 0, c1 = ((b - 1) / sx) | 0;
          const row = cy * nx + 1;
          for (let cx = c0; cx <= c1; cx++) {
            const s0 = cx * sx, s1 = s0 + sx;
            slab[row + cx] += (b < s1 ? b : s1) - (a > s0 ? a : s0);
          }
        }
        if (onProgress && L % 20 === 0) onProgress(L - box.l0, box.l1 - box.l0 + 1);
      }
      const base = (k + 1) * nx * ny;
      for (let q = 0; q < nx * ny; q++) { const val = slab[q] * norm; vol[base + q] = val > 255 ? 255 : val; }
    }
    // voxel index → mm (voxel centres)
    const map = {
      ox: (box.x0 - sx * 0.5) * pxMm, dx: sx * pxMm,
      oy: (box.y0 - sy * 0.5) * pyMm, dy: sy * pyMm,
      oz: (box.l0 - lz * 0.5) * lh, dz: lz * lh,
    };
    return { vol, nx, ny, nz, map, sx, sy, lz, voxelMm: [sx * pxMm, sy * pyMm, lz * lh] };
  }

  // Undersides that are too far from any support. An underside cell is where material starts
  // with empty space directly beneath it. It counts as supported when, within `reach`, some column
  // has material running at least `depth` further down at that height – a support, or the part's
  // own slope (depth = reach · tan(self-support angle)). Unsupported patches get suggested
  // support points, placed lowest-first and `reach` apart.
  function supportCoverage(buf, h, idx, box, opts, strictBoxes) {
    const V = buildVolume(buf, h, idx, box, { voxelMm: opts.coverageCell, maxVoxels: 40e6, threshold: opts.threshold });
    const { vol, nx, ny, nz, sx, sy, lz } = V;
    const [vx, vy, vz] = V.voxelMm;
    const sxy = nx * ny;
    const SOLID = 64;                 // ≥ 25 % of the cube cured: counts as part of a surface
    const PRESENT = 12;               // ≥ ~5 %: enough to be a thin support tip passing through
    const binsFor = (deg) => Math.max(1, Math.round(opts.supportReach * Math.tan(Math.min(deg, 85) * Math.PI / 180) / vz));
    const depthBins = binsFor(opts.selfSupportAngle);
    // Weakly held parts must be carried by real supports, so their own slope counts only when steep.
    const strictBins = binsFor(opts.weakSelfSupportAngle);
    const strictDeep = strictBoxes && strictBoxes.size ? new Uint8Array(vol.length) : null;
    const groundZ = 1 + Math.max(1, Math.ceil(0.3 / vz)); // the plate / first raft layers
    // deep[z,y,x] = solid here and for depthBins cubes below
    const deep = new Uint8Array(vol.length);
    const starts = [];
    for (let y = 1; y < ny - 1; y++) {
      for (let x = 1; x < nx - 1; x++) {
        let run = 0;
        for (let z = 1; z < nz - 1; z++) {
          const k = z * sxy + y * nx + x;
          const v = vol[k];
          if (v >= SOLID && vol[k - sxy] < SOLID && z > groundZ) starts.push(x, y, z);
          if (v >= PRESENT) {
            run++;
            if (run > depthBins) deep[k] = 1;
            if (strictDeep && run > strictBins) strictDeep[k] = 1;
          } else run = 0;
        }
      }
    }
    const rX = Math.ceil(opts.supportReach / vx), rY = Math.ceil(opts.supportReach / vy);
    const r2 = opts.supportReach * opts.supportReach;
    const layerAt = (cz) => box.l0 + (cz - 1) * lz;
    const margin = 1 / ((vx + vy) / 2) * Math.max(sx, sy); // ≈1 mm in pixels
    const isStrict = (x, y, z) => {
      if (!strictDeep) return false;
      const px = box.x0 + (x - 1) * sx + sx / 2, py = box.y0 + (y - 1) * sy + sy / 2;
      for (let L = layerAt(z); L < layerAt(z) + lz; L++) {
        const list = strictBoxes.get(L); if (!list) continue;
        for (const b of list) if (px >= b[0] - margin && px <= b[2] + margin && py >= b[1] - margin && py <= b[3] + margin) return true;
      }
      return false;
    };
    const unsup = [];
    for (let q = 0; q < starts.length; q += 3) {
      const x = starts[q], y = starts[q + 1], z = starts[q + 2];
      const base = z * sxy;
      const D = isStrict(x, y, z) ? strictDeep : deep;
      let ok = false;
      for (let dy = -rY; dy <= rY && !ok; dy++) {
        const yy = y + dy; if (yy < 1 || yy >= ny - 1) continue;
        for (let dx = -rX; dx <= rX; dx++) {
          const xx = x + dx; if (xx < 1 || xx >= nx - 1) continue;
          if ((dx * vx) ** 2 + (dy * vy) ** 2 > r2) continue;
          if (D[base + yy * nx + xx]) { ok = true; break; }
        }
      }
      if (!ok) unsup.push(x, y, z);
    }
    // cluster unsupported cells (neighbouring columns, heights within 2 cubes)
    const n = unsup.length / 3;
    const par = new Int32Array(n); for (let i = 0; i < n; i++) par[i] = i;
    const find = (a) => { while (par[a] !== a) { par[a] = par[par[a]]; a = par[a]; } return a; };
    const byCol = new Map();
    for (let i = 0; i < n; i++) {
      const key = unsup[i * 3 + 1] * nx + unsup[i * 3];
      let a = byCol.get(key); if (!a) byCol.set(key, (a = [])); a.push(i);
    }
    for (let i = 0; i < n; i++) {
      const x = unsup[i * 3], y = unsup[i * 3 + 1], z = unsup[i * 3 + 2];
      for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) {
        const a = byCol.get((y + dy) * nx + x + dx); if (!a) continue;
        for (const j of a) if (j !== i && Math.abs(unsup[j * 3 + 2] - z) <= 2) { const ra = find(i), rb = find(j); if (ra !== rb) par[ra] = rb; }
      }
    }
    const regions = new Map();
    for (let i = 0; i < n; i++) { const r = find(i); let a = regions.get(r); if (!a) regions.set(r, (a = [])); a.push(i); }
    const cellArea = vx * vy;
    const pxX = (cx) => box.x0 + (cx - 1) * sx + sx / 2, pxY = (cy) => box.y0 + (cy - 1) * sy + sy / 2;
    const layerOf = (cz) => Math.min(box.l1, box.l0 + (cz - 1) * lz);
    const out = [];
    for (const cells of regions.values()) {
      const area = cells.length * cellArea;
      if (area < opts.supportMinArea) continue;
      cells.sort((a, b) => unsup[a * 3 + 2] - unsup[b * 3 + 2]);
      const covered = new Uint8Array(cells.length);
      const points = [];
      for (let c = 0; c < cells.length; c++) {
        if (covered[c]) continue;
        const i = cells[c], x = unsup[i * 3], y = unsup[i * 3 + 1], z = unsup[i * 3 + 2];
        points.push({ x: pxX(x), y: pxY(y), layer: layerOf(z) });
        for (let d = c; d < cells.length; d++) {
          if (covered[d]) continue;
          const j = cells[d];
          const ex = (unsup[j * 3] - x) * vx, ey = (unsup[j * 3 + 1] - y) * vy, ez = (unsup[j * 3 + 2] - z) * vz;
          if (ex * ex + ey * ey <= r2 && Math.abs(ez) <= opts.supportReach) covered[d] = 1;
        }
      }
      // per-layer boxes so both views can highlight the patch
      const perBin = new Map();
      let zmin = Infinity, zmax = -1;
      for (const i of cells) {
        const x = unsup[i * 3], y = unsup[i * 3 + 1], z = unsup[i * 3 + 2];
        if (z < zmin) zmin = z; if (z > zmax) zmax = z;
        let b = perBin.get(z);
        if (!b) perBin.set(z, (b = { x0: Infinity, y0: Infinity, x1: -1, y1: -1 }));
        const px0 = box.x0 + (x - 1) * sx, py0 = box.y0 + (y - 1) * sy;
        b.x0 = Math.min(b.x0, px0); b.y0 = Math.min(b.y0, py0); b.x1 = Math.max(b.x1, px0 + sx); b.y1 = Math.max(b.y1, py0 + sy - 1);
      }
      const layerBoxes = [];
      let bb = null;
      for (const [z, b] of perBin) {
        for (let L = layerOf(z); L < Math.min(box.l1 + 1, layerOf(z) + lz); L++) layerBoxes.push([L, b.x0, b.y0, b.x1, b.y1]);
        bb = bb ? unionBox(bb, b) : { ...b };
      }
      layerBoxes.sort((a, b) => a[0] - b[0]);
      out.push({ type: 'support', first: layerOf(zmin), last: Math.min(box.l1, layerOf(zmax) + lz - 1), bbox: bb, layerBoxes, points, m: { area, count: points.length } });
    }
    return out;
  }

  function surfaceNets(V, iso) {
    const { vol, nx, ny, nz, map } = V;
    let vcap = 1 << 16, icap = 1 << 17, vn = 0, inn = 0;
    let pos = new Float32Array(vcap * 3), ind = new Uint32Array(icap);
    const cw = nx - 1, ch = ny - 1;
    let bufPrev = new Int32Array(cw * ch).fill(-1), bufCur = new Int32Array(cw * ch).fill(-1);
    const sxy = nx * ny;
    const cv = new Float32Array(8);
    const EDGES = [[0, 1], [2, 3], [4, 5], [6, 7], [0, 2], [1, 3], [4, 6], [5, 7], [0, 4], [1, 5], [2, 6], [3, 7]];
    const quad = (a, b, c, d, flip) => {
      if (inn + 6 > icap) { icap *= 2; const n = new Uint32Array(icap); n.set(ind); ind = n; }
      if (flip) { ind[inn++] = a; ind[inn++] = c; ind[inn++] = b; ind[inn++] = b; ind[inn++] = c; ind[inn++] = d; }
      else { ind[inn++] = a; ind[inn++] = b; ind[inn++] = c; ind[inn++] = b; ind[inn++] = d; ind[inn++] = c; }
    };
    for (let z = 0; z < nz - 1; z++) {
      const t = bufPrev; bufPrev = bufCur; bufCur = t; bufCur.fill(-1);
      for (let y = 0; y < ny - 1; y++) {
        for (let x = 0; x < nx - 1; x++) {
          const b0 = z * sxy + y * nx + x;
          cv[0] = vol[b0]; cv[1] = vol[b0 + 1]; cv[2] = vol[b0 + nx]; cv[3] = vol[b0 + nx + 1];
          cv[4] = vol[b0 + sxy]; cv[5] = vol[b0 + sxy + 1]; cv[6] = vol[b0 + sxy + nx]; cv[7] = vol[b0 + sxy + nx + 1];
          let mask = 0;
          for (let i = 0; i < 8; i++) if (cv[i] > iso) mask |= 1 << i;
          if (mask === 0 || mask === 255) continue;
          let px = 0, py = 0, pz = 0, cnt = 0;
          for (const [i, j] of EDGES) {
            const a = (mask >> i) & 1, b = (mask >> j) & 1;
            if (a === b) continue;
            const tt = (iso - cv[i]) / (cv[j] - cv[i]);
            px += (i & 1) + tt * ((j & 1) - (i & 1));
            py += ((i >> 1) & 1) + tt * (((j >> 1) & 1) - ((i >> 1) & 1));
            pz += ((i >> 2) & 1) + tt * (((j >> 2) & 1) - ((i >> 2) & 1));
            cnt++;
          }
          if (vn >= vcap) { vcap *= 2; const n = new Float32Array(vcap * 3); n.set(pos); pos = n; }
          pos[vn * 3] = map.ox + (x + px / cnt) * map.dx;
          pos[vn * 3 + 1] = map.oy + (y + py / cnt) * map.dy;
          pos[vn * 3 + 2] = map.oz + (z + pz / cnt) * map.dz;
          const me = vn++;
          bufCur[y * cw + x] = me;
          const inside0 = mask & 1;
          // edge along x from corner 0 → shared by cells (x,y,z), (x,y-1,z), (x,y,z-1), (x,y-1,z-1)
          if (((mask >> 1) & 1) !== inside0 && y > 0 && z > 0) {
            const a = bufCur[y * cw + x], b = bufCur[(y - 1) * cw + x], c = bufPrev[y * cw + x], d = bufPrev[(y - 1) * cw + x];
            if (a >= 0 && b >= 0 && c >= 0 && d >= 0) quad(a, b, c, d, !inside0);
          }
          // edge along y → cells (x,y,z), (x-1,y,z), (x,y,z-1), (x-1,y,z-1)
          if (((mask >> 2) & 1) !== inside0 && x > 0 && z > 0) {
            const a = bufCur[y * cw + x], b = bufCur[y * cw + x - 1], c = bufPrev[y * cw + x], d = bufPrev[y * cw + x - 1];
            if (a >= 0 && b >= 0 && c >= 0 && d >= 0) quad(a, b, c, d, inside0);
          }
          // edge along z → cells (x,y,z), (x-1,y,z), (x,y-1,z), (x-1,y-1,z)
          if (((mask >> 4) & 1) !== inside0 && x > 0 && y > 0) {
            const a = bufCur[y * cw + x], b = bufCur[y * cw + x - 1], c = bufCur[(y - 1) * cw + x], d = bufCur[(y - 1) * cw + x - 1];
            if (a >= 0 && b >= 0 && c >= 0 && d >= 0) quad(a, b, c, d, !inside0);
          }
        }
      }
    }
    return { positions: pos.slice(0, vn * 3), indices: ind.slice(0, inn) };
  }

  function buildMesh(buf, opts, box, onProgress) {
    const h = parseHeader(buf);
    const idx = indexLayers(buf, h);
    const V = buildVolume(buf, h, idx, box, opts, onProgress);
    const iso = (opts && opts.iso !== undefined) ? opts.iso : 80;
    const m = surfaceNets(V, iso);
    m.voxelMm = V.voxelMm;
    return m;
  }

  const api = { BUILTIN_PROFILES, profileFor, estimateTime, detectFormat, buildVolume, surfaceNets, buildMesh, SuctionGrid, DEFAULT_OPTS, HEADER_READ_BYTES, parseHeader, decodePreview, indexLayers, decodeRuns, label, buildBackground, overlapPairs, analyze };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.ResinCore = api;
})(typeof self !== 'undefined' ? self : this);
