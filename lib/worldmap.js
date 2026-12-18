'use strict';
// Простая карта мира без плагина: рисуем её из файла мира сервера (server/<identity>/proceduralmap.<размер>.<seed>.<версия>.map).
// Формат: 4 байта версии, затем поток LZ4 (формат lz4net: блоки «флаги, длина, [длина сжатых], данные»), внутри — protobuf WorldData
// { size, maps[{name, data}], prefabs, paths }. Рельеф: «terrain»/«height»/«water» — 16-битные высоты, «splat» — 8 слоёв поверхности (по байту), «biome» — 4 биома.
// Формат разобран по открытому проекту RustWorldJS (Dezinater, MIT).
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const crypto = require('crypto');

class MapError extends Error {}

// ---- LZ4: блок ----
function lz4Block(src, dst, dp) {
    let sp = 0;
    const n = src.length;
    while (sp < n) {
        const tok = src[sp++];
        let lit = tok >> 4;
        if (lit === 15) { let b; do { b = src[sp++]; lit += b; } while (b === 255); }
        if (dp + lit > dst.length) throw new MapError('повреждённый блок LZ4');
        for (let i = 0; i < lit; i++) dst[dp++] = src[sp++];
        if (sp >= n) break;
        const off = src[sp] | (src[sp + 1] << 8); sp += 2;
        let ml = tok & 15;
        if (ml === 15) { let b; do { b = src[sp++]; ml += b; } while (b === 255); }
        ml += 4;
        if (off === 0 || off > dp || dp + ml > dst.length) throw new MapError('повреждённый блок LZ4');
        for (let i = 0; i < ml; i++, dp++) dst[dp] = dst[dp - off];
    }
    return dp;
}
// ---- LZ4: поток lz4net ----
function lz4Stream(buf) {
    let pos = 0;
    const varint = () => {
        let r = 0, shift = 0, b;
        for (;;) {
            if (pos >= buf.length) return null;
            b = buf[pos++];
            r += (b & 0x7f) * Math.pow(2, shift); shift += 7;
            if (!(b & 0x80) || shift >= 64) break;
        }
        return r;
    };
    const parts = [];
    for (;;) {
        const flags = varint();
        if (flags === null) break;
        const orig = varint();
        if (orig === null || orig === 0) break;     // конец потока (нулевой маркер)
        const comp = (flags & 1) ? varint() : orig;
        if (comp === null || comp > orig || pos + comp > buf.length) throw new MapError('файл карты повреждён');
        if (flags & 1) {
            if ((flags >> 2) !== 0) throw new MapError('неподдерживаемый формат сжатия');
            const out = Buffer.alloc(orig);
            lz4Block(buf.subarray(pos, pos + comp), out, 0);
            parts.push(out);
        } else parts.push(buf.subarray(pos, pos + comp));
        pos += comp;
        if (orig < 1024 * 1024) break;     // последний блок короче 1 МБ
    }
    return Buffer.concat(parts);
}
// ---- LZ4: «legacy»-формат (так пишет современный Rust): магия 0x184C2102, затем блоки [4 байта длины сжатых данных][данные], блок распаковывается не больше чем в 8 МБ ----
function lz4Legacy(buf) {
    let pos = 4;
    const parts = [];
    while (pos + 4 <= buf.length) {
        const clen = buf.readUInt32LE(pos); pos += 4;
        if (clen === 0x184C2102) continue;                       // склеенные потоки
        if (clen === 0) break;
        if (clen > buf.length - pos) throw new MapError('файл карты повреждён (обрезан блок данных)');
        const out = Buffer.alloc(8 * 1024 * 1024);
        const n = lz4Block(buf.subarray(pos, pos + clen), out, 0);
        parts.push(out.subarray(0, n));
        pos += clen;
    }
    return Buffer.concat(parts);
}
// ---- protobuf (только нужное) ----
function pbRead(buf, onField) {
    let p = 0;
    const vi = () => { let r = 0, s = 0, b; do { b = buf[p++]; r += (b & 0x7f) * Math.pow(2, s); s += 7; } while (b & 0x80 && p < buf.length); return r; };
    while (p < buf.length) {
        const k = vi(), f = Math.floor(k / 8), w = k & 7;
        if (w === 0) onField(f, vi());
        else if (w === 2) { const l = vi(); onField(f, buf.subarray(p, p + l)); p += l; }
        else if (w === 5) p += 4;
        else if (w === 1) p += 8;
        else throw new MapError('неизвестный формат данных карты');
    }
}
function readWorld(file) {
    const raw = fs.readFileSync(file);
    if (raw.length < 16) throw new MapError('файл карты слишком мал');
    // заголовок: версия формата (uint32); начиная с версии 10 за ней идёт ещё 8 байт (время создания)
    const ver = raw.readUInt32LE(0);
    const body = raw.subarray(ver >= 10 ? 12 : 4);
    const data = body.length > 4 && body.readUInt32LE(0) === 0x184C2102 ? lz4Legacy(body) : lz4Stream(body);
    const world = { size: 0, maps: {} };
    pbRead(data, (f, v) => {
        if (f === 1) world.size = v;
        else if (f === 2 && Buffer.isBuffer(v)) {
            let name = '', d = null;
            pbRead(v, (ff, vv) => { if (ff === 1) name = vv.toString('utf8'); else if (ff === 2) d = vv; });
            if (name && d) world.maps[name] = d;
        }
    });
    if (!world.size || !world.maps.terrain && !world.maps.height) throw new MapError('в файле нет данных рельефа (версия формата ' + ver + ', размер ' + world.size + ', найдены слои: ' + (Object.keys(world.maps).join(', ') || 'нет') + ')');
    return world;
}

// ---- картинка ----
const crcT = (() => { const t = new Int32Array(256); for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; t[n] = c; } return t; })();
const crc32 = (b) => { let c = -1; for (let i = 0; i < b.length; i++) c = crcT[(c ^ b[i]) & 255] ^ (c >>> 8); return (c ^ -1) >>> 0; };
function png(w, h, rgb) {
    const chunk = (type, data) => { const o = Buffer.alloc(12 + data.length); o.writeUInt32BE(data.length, 0); o.write(type, 4, 'latin1'); data.copy(o, 8); o.writeUInt32BE(crc32(o.subarray(4, 8 + data.length)), 8 + data.length); return o; };
    const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4); ihdr[8] = 8; ihdr[9] = 2;
    const rows = Buffer.alloc((w * 3 + 1) * h);
    for (let y = 0; y < h; y++) rgb.copy(rows, y * (w * 3 + 1) + 1, y * w * 3, (y + 1) * w * 3);
    return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', ihdr), chunk('IDAT', zlib.deflateSync(rows, { level: 4 })), chunk('IEND', Buffer.alloc(0))]);
}
// цвета слоёв поверхности (Dirt, Snow, Sand, Rock, Grass, Forest, Stones, Gravel)
const SPLAT = [[134, 112, 78], [236, 240, 244], [196, 176, 118], [118, 112, 106], [104, 138, 66], [52, 96, 48], [128, 124, 118], [150, 140, 122]];

// высоты хранятся 16-битными числами: 16384 — уровень моря (0 м), шаг 2000/65535 м
const M0 = 16384, M1 = 2000 / 65535;
// быстрый целочисленный хэш → [0,1)
const hash2 = (x, y) => { let h = (Math.imul(x, 374761393) + Math.imul(y, 668265263)) | 0; h = Math.imul(h ^ (h >>> 13), 1274126177); return ((h ^ (h >>> 16)) >>> 0) / 4294967296; };
// плавный value-noise
const vnoise = (x, y) => {
    const xi = Math.floor(x), yi = Math.floor(y), fx = x - xi, fy = y - yi, u = fx * fx * (3 - 2 * fx), v = fy * fy * (3 - 2 * fy);
    const a = hash2(xi, yi), b = hash2(xi + 1, yi), c = hash2(xi, yi + 1), d = hash2(xi + 1, yi + 1);
    return a + (b - a) * u + (c - a) * v + (a - b - c + d) * u * v;
};
const RENDER_VERSION = 2;

function render(world, maxPx) {
    const h16 = (world.maps.terrain || world.maps.height);
    const res = Math.round(Math.sqrt(h16.length / 2));
    if (res * res * 2 !== h16.length) throw new MapError('неожиданный размер карты высот');
    const H = new Uint16Array(res * res);
    for (let i = 0; i < H.length; i++) H[i] = h16.readUInt16LE(i * 2);
    const wat = world.maps.water && world.maps.water.length === h16.length ? world.maps.water : null;
    let spl = world.maps.splat || world.maps.ground;
    let sres = spl ? Math.round(Math.sqrt(spl.length / 8)) : 0;
    if (spl && sres * sres * 8 !== spl.length) { spl = null; sres = 0; }     // неожиданная раскладка слоёв — красим по высоте
    const out = Math.max(256, Math.min(maxPx || 4096, 8192));
    const rgb = Buffer.alloc(out * out * 3);
    const hAt = (x, y) => (H[Math.min(res - 1, Math.max(0, y)) * res + Math.min(res - 1, Math.max(0, x))] - M0) * M1;     // метры
    // 1) гладкая карта высот в полном выходном разрешении (билинейная интерполяция), метры; для воды — поверхность воды
    const HF = new Float32Array(out * out), WD = wat ? new Float32Array(out * out) : null;
    const k = (res - 1) / (out - 1);
    for (let oy = 0; oy < out; oy++) {
        const fy = (out - 1 - oy) * k, y0 = Math.floor(fy), ty = fy - y0;       // север сверху
        for (let ox = 0; ox < out; ox++) {
            const fx = ox * k, x0 = Math.floor(fx), tx = fx - x0;
            const h = (hAt(x0, y0) * (1 - tx) + hAt(x0 + 1, y0) * tx) * (1 - ty) + (hAt(x0, y0 + 1) * (1 - tx) + hAt(x0 + 1, y0 + 1) * tx) * ty;
            HF[oy * out + ox] = h;
            if (wat) {
                const w = (x, y) => (wat.readUInt16LE((Math.min(res - 1, y) * res + Math.min(res - 1, x)) * 2) - M0) * M1;
                const wh = (w(x0, y0) * (1 - tx) + w(x0 + 1, y0) * tx) * (1 - ty) + (w(x0, y0 + 1) * (1 - tx) + w(x0 + 1, y0 + 1) * tx) * ty;
                WD[oy * out + ox] = wh - h;
            }
        }
    }
    const step = world.size / (out - 1);       // метров на пиксель
    const plane = sres * sres, sk = sres > 1 ? (sres - 1) / (out - 1) : 0;
    const cw = new Float32Array(8);
    for (let oy = 0; oy < out; oy++) {
        const sfy = (out - 1 - oy) * sk, sy0 = Math.min(sres - 2, Math.floor(sfy)), sty = sfy - sy0;
        for (let ox = 0; ox < out; ox++) {
            const i = oy * out + ox, hh = HF[i], wd = WD ? WD[i] : 0;
            let r, g, b;
            if (hh < 0 || wd > 0.3) {
                const depth = Math.min(1, Math.max(0, wd > 0.3 ? wd / 25 : -hh / 25));
                const wv = (vnoise(ox / 9, oy / 9) - 0.5) * 7 * (1 - depth);       // лёгкая рябь на мелководье
                r = 74 - 52 * depth + wv; g = 140 - 78 * depth + wv; b = 196 - 56 * depth + wv;
            } else {
                let cr = 0, cg = 0, cb = 0, ws = 0;
                cw.fill(0);
                if (spl) {
                    const sfx = ox * sk, sx0 = Math.min(sres - 2, Math.floor(sfx)), stx = sfx - sx0;
                    for (let c = 0; c < 8; c++) {
                        const o0 = c * plane + sy0 * sres + sx0;
                        const w = (spl[o0] * (1 - stx) + spl[o0 + 1] * stx) * (1 - sty) + (spl[o0 + sres] * (1 - stx) + spl[o0 + sres + 1] * stx) * sty;
                        cw[c] = w; cr += SPLAT[c][0] * w; cg += SPLAT[c][1] * w; cb += SPLAT[c][2] * w; ws += w;
                    }
                }
                if (ws > 0) { r = cr / ws; g = cg / ws; b = cb / ws; for (let c = 0; c < 8; c++) cw[c] /= ws; } else { r = 120; g = 140; b = 90; }
                // мелкая фактура: лес — тёмные «кроны», камни/скалы — светлые и тёмные крапинки, трава/земля — мягкая неровность
                const grain = hash2(ox, oy) - 0.5, soft = vnoise(ox / 5, oy / 5) - 0.5, mid = vnoise(ox / 17, oy / 17) - 0.5;
                const forest = cw[5], rock = cw[3] + cw[6], other = 1 - forest - rock;
                const tex = forest * (soft * 0.55 + grain * 0.35) + rock * (grain * 0.55 + soft * 0.3) + Math.max(0, other) * (soft * 0.18 + mid * 0.14 + grain * 0.06);
                // тени и свет от рельефа: свет с северо-запада (разность высот соседних пикселей)
                const xl = HF[i - (ox > 0 ? 1 : 0)], xr = HF[i + (ox < out - 1 ? 1 : 0)], yu = HF[i - (oy > 0 ? out : 0)], yd = HF[i + (oy < out - 1 ? out : 0)];
                const dx = (xr - xl) / (2 * step), dy = (yu - yd) / (2 * step);       // dy: вверх по экрану = на север
                const sh = Math.max(0.5, Math.min(1.4, 1 + (dx - dy) * 0.9));
                const hl = 0.9 + Math.min(1, hh / 300) * 0.2;
                const f = sh * hl * (1 + tex * 0.5);
                r *= f; g *= f; b *= f;
            }
            const o = i * 3;
            rgb[o] = r < 0 ? 0 : r > 255 ? 255 : r; rgb[o + 1] = g < 0 ? 0 : g > 255 ? 255 : g; rgb[o + 2] = b < 0 ? 0 : b > 255 ? 255 : b;
        }
    }
    return { size: world.size, px: out, png: png(out, out, rgb) };
}

// ---- поиск файла и кэш ----
function findMapFile(installDir, identity) {
    const root = path.join(installDir, 'server');
    const dirs = [];
    if (identity) dirs.push(path.join(root, identity));
    try { for (const e of fs.readdirSync(root, { withFileTypes: true })) if (e.isDirectory() && !dirs.includes(path.join(root, e.name))) dirs.push(path.join(root, e.name)); } catch (e) { /* папки server ещё нет */ }
    let best = null;
    for (const d of dirs) {
        let ents; try { ents = fs.readdirSync(d); } catch (e) { continue; }
        for (const n of ents) {
            if (!/\.map$/i.test(n)) continue;
            const f = path.join(d, n);
            let st; try { st = fs.statSync(f); } catch (e) { continue; }
            if (!st.isFile()) continue;
            const prefer = identity && d === path.join(root, identity) ? 1 : 0;
            if (!best || prefer > best.prefer || (prefer === best.prefer && st.mtimeMs > best.mtime)) best = { file: f, mtime: st.mtimeMs, size: st.size, prefer };
        }
    }
    return best;
}
const mem = new Map();
function getMap(file, cacheDir) {
    const st = fs.statSync(file);
    const key = crypto.createHash('sha1').update(file + '|' + st.size + '|' + st.mtimeMs + '|v' + RENDER_VERSION).digest('hex').slice(0, 16);
    if (mem.has(key)) return mem.get(key);
    const cf = cacheDir ? path.join(cacheDir, 'worldmap-' + key + '.png') : null;
    const m = /proceduralmap\.(\d+)\.(\d+)\./i.exec(path.basename(file));
    let r;
    if (cf && fs.existsSync(cf) && fs.existsSync(cf + '.json')) {
        try { r = Object.assign(JSON.parse(fs.readFileSync(cf + '.json', 'utf8')), { png: fs.readFileSync(cf) }); } catch (e) { r = null; }
    }
    if (!r) {
        const rr = render(readWorld(file), 4096);
        r = { size: rr.size, px: rr.px, png: rr.png };
        if (cf) { try { fs.mkdirSync(cacheDir, { recursive: true }); fs.writeFileSync(cf, r.png); fs.writeFileSync(cf + '.json', JSON.stringify({ size: r.size, px: r.px }));
            for (const f of fs.readdirSync(cacheDir)) if (/^worldmap-.*\.png(\.json)?$/.test(f) && !f.startsWith(path.basename(cf))) fs.rmSync(path.join(cacheDir, f), { force: true }); } catch (e) { /* кэш не обязателен */ } }
    }
    r.seed = m ? m[2] : null; r.name = path.basename(file); r.key = key;
    mem.clear(); mem.set(key, r);
    return r;
}

module.exports = { MapError, readWorld, render, findMapFile, getMap, lz4Block, lz4Stream };
