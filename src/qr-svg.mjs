// Minimal pure-JS ISO/IEC 18004 QR Code (Byte mode, ECC Level L, Versions 1-10) -> SVG.
// Zero external dependencies; renders inline SVG compatible with strict CSP (no external assets).
const EXP = new Uint8Array(512), LOG = new Uint8Array(256);
for (let i = 0, x = 1; i < 255; i++) { EXP[i] = x; LOG[x] = i; x <<= 1; if (x & 256) x ^= 0x11d; }
for (let i = 255; i < 512; i++) EXP[i] = EXP[i - 255];
const gfMul = (a, b) => (a && b ? EXP[LOG[a] + LOG[b]] : 0);

function rsPoly(deg) {
  let p = [1];
  for (let i = 0; i < deg; i++) {
    const q = new Array(p.length + 1).fill(0);
    for (let j = 0; j < p.length; j++) { q[j] ^= p[j]; q[j + 1] ^= gfMul(p[j], EXP[i]); }
    p = q;
  }
  return p;
}
function rsEncode(data, ecLen) {
  const gen = rsPoly(ecLen), out = new Uint8Array(data.length + ecLen);
  out.set(data);
  for (let i = 0; i < data.length; i++) {
    const f = out[i];
    if (f) for (let j = 1; j < gen.length; j++) out[i + j] ^= gfMul(gen[j], f);
  }
  return out.slice(data.length);
}

// Level L table for Versions 1..10: [totalCodewords, ecPerBlock, [[blockCount, dataPerBlock], ...]]
const SPEC_L = [
  null,
  [26, 7, [[1, 19]]],
  [44, 10, [[1, 34]]],
  [70, 15, [[1, 55]]],
  [100, 20, [[1, 80]]],
  [134, 26, [[1, 108]]],
  [172, 18, [[2, 68]]],
  [196, 20, [[2, 78]]],
  [242, 24, [[2, 97]]],
  [292, 30, [[2, 116]]],
  [346, 18, [[2, 68], [2, 69]]]
];
const ALIGN = [null, [], [6, 18], [6, 22], [6, 26], [6, 30], [6, 34], [6, 22, 38], [6, 24, 42], [6, 26, 46], [6, 28, 50]];
// Format info for ECC Level L (01) and masks 0..7 (pre-computed with BCH(15,5) ^ 0x5412)
const FMT_L = [0x77c4, 0x72f3, 0x7daa, 0x789d, 0x662f, 0x6318, 0x6c41, 0x6976];
const VER_BITS = { 7: 0x07c94, 8: 0x085bc, 9: 0x09a99, 10: 0x0a4d3 };

function encodeData(bytes, ver) {
  const [, ecPer, groups] = SPEC_L[ver];
  const dataCap = groups.reduce((s, [c, d]) => s + c * d, 0);
  const bits = [];
  const push = (v, n) => { for (let i = n - 1; i >= 0; i--) bits.push((v >>> i) & 1); };
  push(0b0100, 4); // Byte mode
  push(bytes.length, ver <= 9 ? 8 : 16);
  for (const b of bytes) push(b, 8);
  const maxBits = dataCap * 8;
  for (let i = 0; i < 4 && bits.length < maxBits; i++) bits.push(0);
  while (bits.length % 8) bits.push(0);
  const cw = [];
  for (let i = 0; i < bits.length; i += 8) {
    let v = 0; for (let j = 0; j < 8; j++) v = (v << 1) | bits[i + j]; cw.push(v);
  }
  for (let pad = 0; cw.length < dataCap; pad++) cw.push(pad & 1 ? 0x11 : 0xec);
  const dataBlocks = [], ecBlocks = [];
  let off = 0;
  for (const [count, dLen] of groups) {
    for (let i = 0; i < count; i++) {
      const blk = Uint8Array.from(cw.slice(off, off + dLen));
      off += dLen;
      dataBlocks.push(blk);
      ecBlocks.push(rsEncode(blk, ecPer));
    }
  }
  const out = [];
  const maxD = Math.max(...dataBlocks.map(b => b.length));
  for (let i = 0; i < maxD; i++) for (const b of dataBlocks) if (i < b.length) out.push(b[i]);
  for (let i = 0; i < ecPer; i++) for (const b of ecBlocks) out.push(b[i]);
  return out;
}

export function qrMatrix(text) {
  const bytes = Buffer.from(String(text), 'utf8');
  let ver = 0;
  for (let v = 1; v <= 10; v++) {
    const cap = SPEC_L[v][2].reduce((s, [c, d]) => s + c * d, 0);
    const hdr = v <= 9 ? 2 : 3;
    if (bytes.length + hdr <= cap) { ver = v; break; }
  }
  if (!ver) throw Error('QR payload too large');
  const size = ver * 4 + 17;
  const mod = Array.from({ length: size }, () => new Int8Array(size));
  const func = Array.from({ length: size }, () => new Uint8Array(size));
  const set = (r, c, dark, isFunc = true) => {
    if (r < 0 || c < 0 || r >= size || c >= size) return;
    mod[r][c] = dark ? 1 : 0;
    if (isFunc) func[r][c] = 1;
  };
  const finder = (r0, c0) => {
    for (let dr = -1; dr <= 7; dr++) for (let dc = -1; dc <= 7; dc++) {
      const dark = dr >= 0 && dr <= 6 && dc >= 0 && dc <= 6 && (dr === 0 || dr === 6 || dc === 0 || dc === 6 || (dr >= 2 && dr <= 4 && dc >= 2 && dc <= 4));
      set(r0 + dr, c0 + dc, dark);
    }
  };
  finder(0, 0); finder(0, size - 7); finder(size - 7, 0);
  for (let i = 8; i < size - 8; i++) { set(6, i, (i & 1) === 0); set(i, 6, (i & 1) === 0); }
  const pos = ALIGN[ver];
  const first = pos[0], last = pos[pos.length - 1];
  for (const r of pos) for (const c of pos) {
    // Only the three positions overlapping a finder pattern are skipped; those crossing the
    // timing tracks (versions 7+) are required and drawn over them.
    if ((r === first && c === first) || (r === first && c === last) || (r === last && c === first)) continue;
    for (let dr = -2; dr <= 2; dr++) for (let dc = -2; dc <= 2; dc++) {
      set(r + dr, c + dc, Math.max(Math.abs(dr), Math.abs(dc)) !== 1);
    }
  }
  // Reserve format & version areas
  for (let i = 0; i <= 8; i++) { if (i !== 6) { set(8, i, false); set(i, 8, false); } }
  for (let i = 0; i < 8; i++) set(8, size - 1 - i, false);
  for (let i = 0; i < 7; i++) set(size - 1 - i, 8, false);
  set(size - 8, 8, true);
  if (VER_BITS[ver]) {
    const vb = VER_BITS[ver];
    for (let i = 0; i < 18; i++) {
      const bit = Boolean((vb >>> i) & 1), a = Math.floor(i / 3), b = size - 11 + (i % 3);
      set(a, b, bit); set(b, a, bit);
    }
  }
  const codewords = encodeData(bytes, ver);
  let bitIdx = 0;
  for (let col = size - 1; col >= 1; col -= 2) {
    if (col === 6) col--;
    const up = (((size - 1 - col) >> 1) & 1) === 0;
    for (let step = 0; step < size; step++) {
      const row = up ? size - 1 - step : step;
      for (let dc = 0; dc < 2; dc++) {
        const c = col - dc;
        if (func[row][c]) continue;
        const byte = codewords[bitIdx >> 3] ?? 0;
        const bit = Boolean((byte >>> (7 - (bitIdx & 7))) & 1);
        bitIdx++;
        // Mask 0: (row + c) % 2 === 0
        mod[row][c] = (bit !== (((row + c) & 1) === 0)) ? 1 : 0;
      }
    }
  }
  const f = FMT_L[0];
  for (let i = 0; i < 15; i++) {
    const bit = Boolean((f >>> i) & 1);
    if (i < 6) mod[i][8] = bit ? 1 : 0;
    else if (i < 8) mod[i + 1][8] = bit ? 1 : 0;
    else mod[size - 15 + i][8] = bit ? 1 : 0;
    if (i < 8) mod[8][size - 1 - i] = bit ? 1 : 0;
    else if (i < 9) mod[8][15 - i] = bit ? 1 : 0;
    else mod[8][14 - i] = bit ? 1 : 0;
  }
  return mod;
}

export function qrSvg(text, { sizePx = 220, label = 'QR code TOTP NOMADE' } = {}) {
  const m = qrMatrix(text), n = m.length, quiet = 4, total = n + quiet * 2;
  let d = '';
  for (let r = 0; r < n; r++) for (let c = 0; c < n; c++) if (m[r][c]) d += `M${c + quiet},${r + quiet}h1v1h-1z`;
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${total} ${total}" width="${sizePx}" height="${sizePx}" role="img" aria-label="${label}" shape-rendering="crispEdges"><rect width="${total}" height="${total}" fill="#ffffff"/><path d="${d}" fill="#0b1220"/></svg>`;
}
