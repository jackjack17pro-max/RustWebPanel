'use strict';
// Компактный JPEG-кодировщик (baseline, 4:2:0, стандартные таблицы Хаффмана). Без зависимостей: нужен, чтобы карта 4096×4096 весила мегабайты, а не десятки мегабайт, как PNG.
// encode(rgb, width, height, quality) -> Buffer; rgb — Buffer/Uint8Array из R,G,B подряд.

const ZZ = [0, 1, 8, 16, 9, 2, 3, 10, 17, 24, 32, 25, 18, 11, 4, 5, 12, 19, 26, 33, 40, 48, 41, 34, 27, 20, 13, 6, 7, 14, 21, 28, 35, 42, 49, 56, 57, 50, 43, 36, 29, 22, 15, 23, 30, 37, 44, 51, 58, 59, 52, 45, 38, 31, 39, 46, 53, 60, 61, 54, 47, 55, 62, 63];
const QY = [16, 11, 10, 16, 24, 40, 51, 61, 12, 12, 14, 19, 26, 58, 60, 55, 14, 13, 16, 24, 40, 57, 69, 56, 14, 17, 22, 29, 51, 87, 80, 62, 18, 22, 37, 56, 68, 109, 103, 77, 24, 35, 55, 64, 81, 104, 113, 92, 49, 64, 78, 87, 103, 121, 120, 101, 72, 92, 95, 98, 112, 100, 103, 99];
const QC = [17, 18, 24, 47, 99, 99, 99, 99, 18, 21, 26, 66, 99, 99, 99, 99, 24, 26, 56, 99, 99, 99, 99, 99, 47, 66, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99];
const DC_L = { bits: [0, 1, 5, 1, 1, 1, 1, 1, 1, 0, 0, 0, 0, 0, 0, 0], vals: [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11] };
const DC_C = { bits: [0, 3, 1, 1, 1, 1, 1, 1, 1, 1, 1, 0, 0, 0, 0, 0], vals: [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11] };
const AC_L = {
    bits: [0, 2, 1, 3, 3, 2, 4, 3, 5, 5, 4, 4, 0, 0, 1, 0x7d],
    vals: [0x01, 0x02, 0x03, 0x00, 0x04, 0x11, 0x05, 0x12, 0x21, 0x31, 0x41, 0x06, 0x13, 0x51, 0x61, 0x07, 0x22, 0x71, 0x14, 0x32, 0x81, 0x91, 0xa1, 0x08, 0x23, 0x42, 0xb1, 0xc1, 0x15, 0x52, 0xd1, 0xf0,
        0x24, 0x33, 0x62, 0x72, 0x82, 0x09, 0x0a, 0x16, 0x17, 0x18, 0x19, 0x1a, 0x25, 0x26, 0x27, 0x28, 0x29, 0x2a, 0x34, 0x35, 0x36, 0x37, 0x38, 0x39, 0x3a, 0x43, 0x44, 0x45, 0x46, 0x47, 0x48, 0x49,
        0x4a, 0x53, 0x54, 0x55, 0x56, 0x57, 0x58, 0x59, 0x5a, 0x63, 0x64, 0x65, 0x66, 0x67, 0x68, 0x69, 0x6a, 0x73, 0x74, 0x75, 0x76, 0x77, 0x78, 0x79, 0x7a, 0x83, 0x84, 0x85, 0x86, 0x87, 0x88, 0x89,
        0x8a, 0x92, 0x93, 0x94, 0x95, 0x96, 0x97, 0x98, 0x99, 0x9a, 0xa2, 0xa3, 0xa4, 0xa5, 0xa6, 0xa7, 0xa8, 0xa9, 0xaa, 0xb2, 0xb3, 0xb4, 0xb5, 0xb6, 0xb7, 0xb8, 0xb9, 0xba, 0xc2, 0xc3, 0xc4, 0xc5,
        0xc6, 0xc7, 0xc8, 0xc9, 0xca, 0xd2, 0xd3, 0xd4, 0xd5, 0xd6, 0xd7, 0xd8, 0xd9, 0xda, 0xe1, 0xe2, 0xe3, 0xe4, 0xe5, 0xe6, 0xe7, 0xe8, 0xe9, 0xea, 0xf1, 0xf2, 0xf3, 0xf4, 0xf5, 0xf6, 0xf7, 0xf8, 0xf9, 0xfa]
};
const AC_C = {
    bits: [0, 2, 1, 2, 4, 4, 3, 4, 7, 5, 4, 4, 0, 1, 2, 0x77],
    vals: [0x00, 0x01, 0x02, 0x03, 0x11, 0x04, 0x05, 0x21, 0x31, 0x06, 0x12, 0x41, 0x51, 0x07, 0x61, 0x71, 0x13, 0x22, 0x32, 0x81, 0x08, 0x14, 0x42, 0x91, 0xa1, 0xb1, 0xc1, 0x09, 0x23, 0x33, 0x52, 0xf0,
        0x15, 0x62, 0x72, 0xd1, 0x0a, 0x16, 0x24, 0x34, 0xe1, 0x25, 0xf1, 0x17, 0x18, 0x19, 0x1a, 0x26, 0x27, 0x28, 0x29, 0x2a, 0x35, 0x36, 0x37, 0x38, 0x39, 0x3a, 0x43, 0x44, 0x45, 0x46, 0x47, 0x48,
        0x49, 0x4a, 0x53, 0x54, 0x55, 0x56, 0x57, 0x58, 0x59, 0x5a, 0x63, 0x64, 0x65, 0x66, 0x67, 0x68, 0x69, 0x6a, 0x73, 0x74, 0x75, 0x76, 0x77, 0x78, 0x79, 0x7a, 0x82, 0x83, 0x84, 0x85, 0x86, 0x87,
        0x88, 0x89, 0x8a, 0x92, 0x93, 0x94, 0x95, 0x96, 0x97, 0x98, 0x99, 0x9a, 0xa2, 0xa3, 0xa4, 0xa5, 0xa6, 0xa7, 0xa8, 0xa9, 0xaa, 0xb2, 0xb3, 0xb4, 0xb5, 0xb6, 0xb7, 0xb8, 0xb9, 0xba, 0xc2, 0xc3,
        0xc4, 0xc5, 0xc6, 0xc7, 0xc8, 0xc9, 0xca, 0xd2, 0xd3, 0xd4, 0xd5, 0xd6, 0xd7, 0xd8, 0xd9, 0xda, 0xe2, 0xe3, 0xe4, 0xe5, 0xe6, 0xe7, 0xe8, 0xe9, 0xea, 0xf2, 0xf3, 0xf4, 0xf5, 0xf6, 0xf7, 0xf8, 0xf9, 0xfa]
};
for (const t of [DC_L, DC_C, AC_L, AC_C]) if (t.bits.reduce((a, b) => a + b, 0) !== t.vals.length) throw new Error('jpeg: таблица Хаффмана повреждена');

// коды: symbol -> [code, length]
function codes(t) {
    const c = [];
    let code = 0, k = 0;
    for (let len = 1; len <= 16; len++) {
        for (let i = 0; i < t.bits[len - 1]; i++) c[t.vals[k++]] = [code++, len];
        code <<= 1;
    }
    return c;
}
const HDC_L = codes(DC_L), HDC_C = codes(DC_C), HAC_L = codes(AC_L), HAC_C = codes(AC_C);

// косинусы для DCT 8×8
const COS = new Float64Array(64);
for (let u = 0; u < 8; u++) for (let x = 0; x < 8; x++) COS[u * 8 + x] = (u === 0 ? Math.SQRT1_2 : 1) * Math.cos((2 * x + 1) * u * Math.PI / 16) / 2;

function qtable(base, quality) {
    const q = Math.max(1, Math.min(100, quality));
    const s = q < 50 ? 5000 / q : 200 - q * 2;
    return base.map(v => Math.max(1, Math.min(255, Math.floor((v * s + 50) / 100))));
}

function encode(rgb, width, height, quality) {
    quality = quality || 85;
    const qy = qtable(QY, quality), qc = qtable(QC, quality);
    // обратные значения в порядке «зигзаг»: коэффициент в позиции zigzag[k] делим на q[k]
    const iqy = new Float64Array(64), iqc = new Float64Array(64);
    for (let k = 0; k < 64; k++) { iqy[k] = 1 / qy[ZZ[k]]; iqc[k] = 1 / qc[ZZ[k]]; }
    const mw = Math.ceil(width / 16), mh = Math.ceil(height / 16);
    const pw = mw * 16, ph = mh * 16;                   // размер с добавкой до целых блоков 16×16
    const Y = new Float32Array(pw * ph), CB = new Float32Array((pw >> 1) * (ph >> 1)), CR = new Float32Array((pw >> 1) * (ph >> 1));
    const cw = pw >> 1;
    for (let y = 0; y < ph; y++) {
        const sy = Math.min(y, height - 1);
        for (let x = 0; x < pw; x++) {
            const o = (sy * width + Math.min(x, width - 1)) * 3;
            Y[y * pw + x] = 0.299 * rgb[o] + 0.587 * rgb[o + 1] + 0.114 * rgb[o + 2] - 128;
        }
    }
    for (let y = 0; y < ph; y += 2) {
        for (let x = 0; x < pw; x += 2) {
            let r = 0, g = 0, b = 0;
            for (let dy = 0; dy < 2; dy++) for (let dx = 0; dx < 2; dx++) {
                const o = (Math.min(y + dy, height - 1) * width + Math.min(x + dx, width - 1)) * 3;
                r += rgb[o]; g += rgb[o + 1]; b += rgb[o + 2];
            }
            r /= 4; g /= 4; b /= 4;
            const i = (y >> 1) * cw + (x >> 1);
            CB[i] = -0.168736 * r - 0.331264 * g + 0.5 * b;
            CR[i] = 0.5 * r - 0.418688 * g - 0.081312 * b;
        }
    }

    let out = Buffer.alloc(1 << 20), op = 0;
    const need = (n) => { if (op + n > out.length) { const nb = Buffer.alloc(Math.max(out.length * 2, op + n)); out.copy(nb, 0, 0, op); out = nb; } };
    const b1 = (v) => { need(1); out[op++] = v; };
    const b2 = (v) => { need(2); out[op++] = v >> 8; out[op++] = v & 255; };
    const seg = (marker, bytes) => { b2(0xFF00 | marker); b2(bytes.length + 2); need(bytes.length); for (const v of bytes) out[op++] = v; };

    b2(0xFFD8);
    const dqt = (id, q) => { const a = [id]; for (let k = 0; k < 64; k++) a.push(q[ZZ[k]]); return a; };
    seg(0xDB, dqt(0, qy)); seg(0xDB, dqt(1, qc));
    seg(0xC0, [8, height >> 8, height & 255, width >> 8, width & 255, 3, 1, 0x22, 0, 2, 0x11, 1, 3, 0x11, 1]);
    const dht = (cls, id, t) => [(cls << 4) | id].concat(t.bits, t.vals);
    seg(0xC4, dht(0, 0, DC_L)); seg(0xC4, dht(1, 0, AC_L)); seg(0xC4, dht(0, 1, DC_C)); seg(0xC4, dht(1, 1, AC_C));
    seg(0xDA, [3, 1, 0x00, 2, 0x11, 3, 0x11, 0, 63, 0]);

    // побитовая запись с вставкой 0x00 после 0xFF
    let acc = 0, nb = 0;
    const put = (code, len) => {
        acc = (acc << len) | code; nb += len;
        while (nb >= 8) {
            nb -= 8;
            const v = (acc >> nb) & 255;
            need(2); out[op++] = v; if (v === 255) out[op++] = 0;
        }
        acc &= (1 << nb) - 1;
    };
    const blk = new Float64Array(64), tmp = new Float64Array(64), q = new Int32Array(64);
    const preds = [0, 0, 0];
    function block(plane, stride, bx, by, iq, hdc, hac, ci) {
        for (let y = 0; y < 8; y++) for (let x = 0; x < 8; x++) blk[y * 8 + x] = plane[(by + y) * stride + bx + x];
        // строки
        for (let y = 0; y < 8; y++) for (let u = 0; u < 8; u++) {
            let s = 0; for (let x = 0; x < 8; x++) s += blk[y * 8 + x] * COS[u * 8 + x];
            tmp[y * 8 + u] = s;
        }
        // столбцы
        for (let u = 0; u < 8; u++) for (let v = 0; v < 8; v++) {
            let s = 0; for (let y = 0; y < 8; y++) s += tmp[y * 8 + u] * COS[v * 8 + y];
            blk[v * 8 + u] = s;
        }
        for (let k = 0; k < 64; k++) q[k] = Math.round(blk[ZZ[k]] * iq[k]);
        const diff = q[0] - preds[ci]; preds[ci] = q[0];
        let a = Math.abs(diff), cat = 0; while (a) { cat++; a >>= 1; }
        put(hdc[cat][0], hdc[cat][1]);
        if (cat) put(diff < 0 ? (diff + (1 << cat) - 1) : diff, cat);
        let run = 0;
        for (let k = 1; k < 64; k++) {
            const v = q[k];
            if (v === 0) { run++; continue; }
            while (run > 15) { put(hac[0xF0][0], hac[0xF0][1]); run -= 16; }
            let m = Math.abs(v), c = 0; while (m) { c++; m >>= 1; }
            const h = hac[(run << 4) | c];
            put(h[0], h[1]);
            put(v < 0 ? (v + (1 << c) - 1) : v, c);
            run = 0;
        }
        if (run > 0) put(hac[0][0], hac[0][1]);
    }
    for (let my = 0; my < mh; my++) {
        for (let mx = 0; mx < mw; mx++) {
            block(Y, pw, mx * 16, my * 16, iqy, HDC_L, HAC_L, 0);
            block(Y, pw, mx * 16 + 8, my * 16, iqy, HDC_L, HAC_L, 0);
            block(Y, pw, mx * 16, my * 16 + 8, iqy, HDC_L, HAC_L, 0);
            block(Y, pw, mx * 16 + 8, my * 16 + 8, iqy, HDC_L, HAC_L, 0);
            block(CB, cw, mx * 8, my * 8, iqc, HDC_C, HAC_C, 1);
            block(CR, cw, mx * 8, my * 8, iqc, HDC_C, HAC_C, 2);
        }
    }
    if (nb > 0) put((1 << (8 - nb)) - 1, 8 - nb);       // добиваем последний байт единицами
    b2(0xFFD9);
    return out.subarray(0, op);
}

module.exports = { encode };
