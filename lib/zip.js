'use strict';
// ZIP для бэкапов (без зависимостей).
// Запись: потоковая, архивы больше 4 ГБ (ZIP64), комментарий архива, права Unix и время файлов.
// Чтение: оглавление (в том числе ZIP64), распаковка одной записи с проверкой размера и контрольной суммы.
const fs = require('fs');
const fsp = fs.promises;
const zlib = require('zlib');
const { Transform } = require('stream');
const { pipeline } = require('stream/promises');

const U32 = 0xFFFFFFFF;

// CRC-32: встроенная в Node 22+, иначе таблица. crc хранится в «готовом» виде (начальное значение 0)
let crcFn;
if (typeof zlib.crc32 === 'function') crcFn = (crc, buf) => zlib.crc32(buf, crc);
else {
    const T = new Uint32Array(256);
    for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xEDB88320 ^ (c >>> 1) : c >>> 1; T[n] = c >>> 0; }
    crcFn = (crc, buf) => { let c = (crc ^ U32) >>> 0; for (let i = 0; i < buf.length; i++) c = T[(c ^ buf[i]) & 255] ^ (c >>> 8); return (c ^ U32) >>> 0; };
}

function dosTime(ms) {
    const d = new Date(ms);
    let y = d.getFullYear();
    if (!(y >= 1980)) return [0, (1 << 5) | 1];
    if (y > 2107) y = 2107;
    return [(d.getHours() << 11) | (d.getMinutes() << 5) | (d.getSeconds() >> 1), ((y - 1980) << 9) | ((d.getMonth() + 1) << 5) | d.getDate()];
}
function dosToMs(dt, dd) {
    if (!dd) return 0;
    return new Date(1980 + (dd >> 9), ((dd >> 5) & 15) - 1, dd & 31, dt >> 11, (dt >> 5) & 63, (dt & 31) * 2).getTime();
}

// Имя записи архива -> части пути; null, если путь небезопасен (абсолютный, с «..», с недопустимыми символами)
function safeParts(raw) {
    const n = String(raw).replace(/\\/g, '/');
    if (n.startsWith('/') || /^[a-zA-Z]:/.test(n)) return null;
    const p = n.split('/').filter(x => x && x !== '.');
    for (const x of p) if (x === '..' || x.length > 255 || /[:*?"<>|\0]/.test(x)) return null;
    return p;
}

function crcTap(st, onBytes) {
    return new Transform({
        transform(chunk, enc, cb) {
            st.crc = crcFn(st.crc, chunk);
            st.n += chunk.length;
            if (onBytes) onBytes(st.n);
            cb(null, chunk);
        }
    });
}

async function* deflateFile(abs, level, st, onBytes) {
    const rs = fs.createReadStream(abs);
    const df = zlib.createDeflateRaw({ level });
    const pl = pipeline(rs, crcTap(st, onBytes), df);
    pl.catch(() => {});
    try {
        for await (const c of df) yield c;
        await pl;
    } finally { rs.destroy(); df.destroy(); }
}

// ---------- запись ----------
// list: [{ rel, abs, dir, size, mtime, mode }]  (каталоги — отдельными записями, перед своим содержимым)
// opts: { level, comment: строка | (info) => строка, onProgress({files, bytes}), zip64Threshold, forceZip64Eocd }
// Возвращает { count, files, bytes, size, skipped: [rel, ...] }. Файлы, которые не удалось прочитать, пропускаются.
async function writeZip(outPath, list, opts) {
    opts = opts || {};
    const level = opts.level == null ? 5 : opts.level;
    const thr = opts.zip64Threshold == null ? 0x7FFFFFFF : opts.zip64Threshold;
    const fh = await fsp.open(outPath, 'w');
    let off = 0, bytes = 0, files = 0, lastP = 0;
    const skipped = [], central = [];

    const wrAt = async (pos, buf) => {
        let p = 0;
        while (p < buf.length) { const r = await fh.write(buf, p, buf.length - p, pos + p); p += r.bytesWritten; }
    };
    const wr = async (buf) => { await wrAt(off, buf); off += buf.length; };
    const progress = (extra, force) => {
        if (!opts.onProgress) return;
        const now = Date.now();
        if (!force && now - lastP < 400) return;
        lastP = now;
        opts.onProgress({ files, bytes: bytes + (extra || 0) });
    };

    try {
        for (const e of list) {
            const nameBuf = Buffer.from(e.rel + (e.dir ? '/' : ''), 'utf8');
            if (nameBuf.length > 65535) { skipped.push(e.rel); continue; }
            const [dt, dd] = dosTime(e.mtime);
            const big = !e.dir && e.size > thr;               // заранее резервируем ZIP64-поле в локальном заголовке
            const method = e.dir ? 0 : 8;
            const extraLen = big ? 20 : 0;
            const lh = Buffer.alloc(30 + nameBuf.length + extraLen);
            lh.writeUInt32LE(0x04034b50, 0); lh.writeUInt16LE(big ? 45 : 20, 4); lh.writeUInt16LE(0x0800, 6); lh.writeUInt16LE(method, 8);
            lh.writeUInt16LE(dt, 10); lh.writeUInt16LE(dd, 12);
            if (big) { lh.writeUInt32LE(U32, 18); lh.writeUInt32LE(U32, 22); }
            lh.writeUInt16LE(nameBuf.length, 26); lh.writeUInt16LE(extraLen, 28); nameBuf.copy(lh, 30);
            if (big) { const x = 30 + nameBuf.length; lh.writeUInt16LE(1, x); lh.writeUInt16LE(16, x + 2); }

            const hOff = off;
            await wr(lh);
            let crc = 0, usize = 0, csize = 0;
            if (!e.dir) {
                const st = { crc: 0, n: 0 };
                try {
                    for await (const chunk of deflateFile(e.abs, level, st, (n) => progress(n))) { await wr(chunk); csize += chunk.length; }
                    usize = st.n; crc = st.crc;
                    if (usize >= U32 && !big) throw new Error('файл вырос во время копирования');
                } catch (err) {
                    off = hOff;                                 // откатываем запись этого файла: следующая запись перекроет его
                    skipped.push(e.rel);
                    continue;
                }
                const p = Buffer.alloc(12);
                p.writeUInt32LE(crc, 0);
                if (big) {
                    p.writeUInt32LE(U32, 4); p.writeUInt32LE(U32, 8);
                    await wrAt(hOff + 14, p);
                    const x = Buffer.alloc(16);
                    x.writeBigUInt64LE(BigInt(usize), 0); x.writeBigUInt64LE(BigInt(csize), 8);
                    await wrAt(hOff + 30 + nameBuf.length + 4, x);
                } else {
                    p.writeUInt32LE(csize, 4); p.writeUInt32LE(usize, 8);
                    await wrAt(hOff + 14, p);
                }
                bytes += usize; files++;
            }
            central.push({ nameBuf, method, dt, dd, crc, csize, usize, off: hOff, big, dir: !!e.dir, mode: e.mode });
            progress(0);
        }
        progress(0, true);

        // центральный каталог
        const cdStart = off;
        let chunks = [], pending = 0;
        const flush = async () => { if (chunks.length) { await wr(Buffer.concat(chunks)); chunks = []; pending = 0; } };
        for (const c of central) {
            const needSizes = c.big || c.usize >= U32 || c.csize >= U32;
            const needOff = c.off >= U32;
            const xl = (needSizes || needOff) ? 4 + (needSizes ? 16 : 0) + (needOff ? 8 : 0) : 0;
            const b = Buffer.alloc(46 + c.nameBuf.length + xl);
            const unix = c.mode !== null && c.mode !== undefined;
            const ver = xl ? 45 : 20;
            b.writeUInt32LE(0x02014b50, 0);
            b.writeUInt16LE(unix ? (3 << 8) | ver : ver, 4); b.writeUInt16LE(ver, 6);
            b.writeUInt16LE(0x0800, 8); b.writeUInt16LE(c.method, 10); b.writeUInt16LE(c.dt, 12); b.writeUInt16LE(c.dd, 14);
            b.writeUInt32LE(c.crc, 16);
            b.writeUInt32LE(needSizes ? U32 : c.csize, 20); b.writeUInt32LE(needSizes ? U32 : c.usize, 24);
            b.writeUInt16LE(c.nameBuf.length, 28); b.writeUInt16LE(xl, 30);
            const ext = unix ? ((((c.dir ? 0o040000 : 0o100000) | (c.mode & 0o7777)) << 16) | (c.dir ? 0x10 : 0)) >>> 0 : (c.dir ? 0x10 : 0);
            b.writeUInt32LE(ext, 38);
            b.writeUInt32LE(needOff ? U32 : c.off, 42);
            c.nameBuf.copy(b, 46);
            if (xl) {
                let x = 46 + c.nameBuf.length;
                b.writeUInt16LE(1, x); b.writeUInt16LE(xl - 4, x + 2); x += 4;
                if (needSizes) { b.writeBigUInt64LE(BigInt(c.usize), x); b.writeBigUInt64LE(BigInt(c.csize), x + 8); x += 16; }
                if (needOff) b.writeBigUInt64LE(BigInt(c.off), x);
            }
            chunks.push(b); pending += b.length;
            if (pending > (1 << 20)) await flush();
        }
        await flush();
        const cdSize = off - cdStart;
        const n = central.length;

        const info = { count: n, files, bytes, skipped };
        let comment = typeof opts.comment === 'function' ? opts.comment(info) : (opts.comment || '');
        let cb = Buffer.from(String(comment), 'utf8');
        if (cb.length > 65000) cb = cb.subarray(0, 65000);

        const z64 = opts.forceZip64Eocd || n >= 0xFFFF || cdSize >= U32 || cdStart >= U32;
        if (z64) {
            const zOff = off;
            const r = Buffer.alloc(56 + 20);
            r.writeUInt32LE(0x06064b50, 0); r.writeBigUInt64LE(44n, 4); r.writeUInt16LE(45, 12); r.writeUInt16LE(45, 14);
            r.writeBigUInt64LE(BigInt(n), 24); r.writeBigUInt64LE(BigInt(n), 32); r.writeBigUInt64LE(BigInt(cdSize), 40); r.writeBigUInt64LE(BigInt(cdStart), 48);
            r.writeUInt32LE(0x07064b50, 56); r.writeBigUInt64LE(BigInt(zOff), 56 + 8); r.writeUInt32LE(1, 56 + 16);
            await wr(r);
        }
        const eo = Buffer.alloc(22 + cb.length);
        eo.writeUInt32LE(0x06054b50, 0);
        eo.writeUInt16LE(z64 && n >= 0xFFFF ? 0xFFFF : (z64 && opts.forceZip64Eocd ? 0xFFFF : n), 8);
        eo.writeUInt16LE(z64 && n >= 0xFFFF ? 0xFFFF : (z64 && opts.forceZip64Eocd ? 0xFFFF : n), 10);
        eo.writeUInt32LE(z64 && (opts.forceZip64Eocd || cdSize >= U32) ? U32 : cdSize, 12);
        eo.writeUInt32LE(z64 && (opts.forceZip64Eocd || cdStart >= U32) ? U32 : cdStart, 16);
        eo.writeUInt16LE(cb.length, 20); cb.copy(eo, 22);
        await wr(eo);

        await fh.truncate(off);
        await fh.sync();
        return { count: n, files, bytes, size: off, skipped };
    } finally {
        await fh.close();
    }
}

// ---------- чтение ----------
function decodeName(buf, utf8) {
    if (utf8) return buf.toString('utf8');
    let ascii = true;
    for (const b of buf) if (b > 127) { ascii = false; break; }
    if (ascii) return buf.toString('latin1');
    try { return new TextDecoder('utf-8', { fatal: true }).decode(buf); } catch (e) { /* не UTF-8 */ }
    try { return new TextDecoder('ibm866').decode(buf); } catch (e) { return buf.toString('latin1'); }
}

async function readAt(fh, pos, len) {
    const b = Buffer.alloc(len);
    let got = 0;
    while (got < len) {
        const r = await fh.read(b, got, len - got, pos + got);
        if (!r.bytesRead) throw new Error('Архив повреждён или обрезан.');
        got += r.bytesRead;
    }
    return b;
}

async function readEocd(fh, size) {
    if (size < 22) throw new Error('Это не ZIP-архив.');
    const tailLen = Math.min(size, 65535 + 22 + 20);
    const tail = await readAt(fh, size - tailLen, tailLen);
    let e = -1;
    for (let i = tailLen - 22; i >= 0; i--) {
        if (tail.readUInt32LE(i) !== 0x06054b50) continue;
        const cl = tail.readUInt16LE(i + 20);
        if (i + 22 + cl > tailLen) continue;
        e = i;
        if (i + 22 + cl === tailLen) break;
    }
    if (e < 0) throw new Error('Это не ZIP-архив или он повреждён.');
    const cl = tail.readUInt16LE(e + 20);
    const comment = tail.subarray(e + 22, e + 22 + cl).toString('utf8');
    let total = tail.readUInt16LE(e + 10), cdSize = tail.readUInt32LE(e + 12), cdOff = tail.readUInt32LE(e + 16);
    if (total === 0xFFFF || cdSize === U32 || cdOff === U32) {
        const lpos = size - tailLen + e - 20;
        if (lpos < 0) throw new Error('ZIP64: не найден указатель на оглавление.');
        const loc = await readAt(fh, lpos, 20);
        if (loc.readUInt32LE(0) !== 0x07064b50) throw new Error('ZIP64: не найден указатель на оглавление.');
        const rec = await readAt(fh, Number(loc.readBigUInt64LE(8)), 56);
        if (rec.readUInt32LE(0) !== 0x06064b50) throw new Error('ZIP64: оглавление повреждено.');
        total = Number(rec.readBigUInt64LE(32)); cdSize = Number(rec.readBigUInt64LE(40)); cdOff = Number(rec.readBigUInt64LE(48));
    }
    return { comment, total, cdSize, cdOff };
}

function parseCentral(cd, total) {
    const out = [];
    let p = 0;
    while (p + 46 <= cd.length && cd.readUInt32LE(p) === 0x02014b50) {
        const madeBy = cd.readUInt16LE(p + 4), flags = cd.readUInt16LE(p + 8), method = cd.readUInt16LE(p + 10);
        const dt = cd.readUInt16LE(p + 12), dd = cd.readUInt16LE(p + 14), crc = cd.readUInt32LE(p + 16);
        let csize = cd.readUInt32LE(p + 20), usize = cd.readUInt32LE(p + 24);
        const nl = cd.readUInt16LE(p + 28), xl = cd.readUInt16LE(p + 30), cl = cd.readUInt16LE(p + 32);
        const ext = cd.readUInt32LE(p + 38);
        let off = cd.readUInt32LE(p + 42);
        if (p + 46 + nl + xl + cl > cd.length) throw new Error('Оглавление архива повреждено.');
        const name = decodeName(cd.subarray(p + 46, p + 46 + nl), !!(flags & 0x0800));
        let x = p + 46 + nl;
        const xe = x + xl;
        while (x + 4 <= xe) {
            const id = cd.readUInt16LE(x), sz = cd.readUInt16LE(x + 2);
            if (id === 1) {
                let q = x + 4;
                const end = x + 4 + sz;
                if (usize === U32 && q + 8 <= end) { usize = Number(cd.readBigUInt64LE(q)); q += 8; }
                if (csize === U32 && q + 8 <= end) { csize = Number(cd.readBigUInt64LE(q)); q += 8; }
                if (off === U32 && q + 8 <= end) { off = Number(cd.readBigUInt64LE(q)); q += 8; }
            }
            x += 4 + sz;
        }
        p += 46 + nl + xl + cl;
        const unix = (madeBy >> 8) === 3;
        const um = unix ? (ext >>> 16) : 0;
        out.push({
            name, isDir: /[\\/]$/.test(name), method, flags, crc, csize, usize, off, mtime: dosToMs(dt, dd),
            mode: unix ? (um & 0o777) : null, isLink: (um & 0o170000) === 0o120000
        });
    }
    if (out.length !== total) throw new Error('Оглавление архива повреждено (не совпало число записей).');
    return out;
}

class ZipReader {
    constructor(file, fh, entries, comment, size) { this.file = file; this.fh = fh; this.entries = entries; this.comment = comment; this.size = size; }

    static async open(file) {
        const fh = await fsp.open(file, 'r');
        try {
            const st = await fh.stat();
            const eo = await readEocd(fh, st.size);
            if (eo.cdSize > (1 << 30) || eo.total > 2000000) throw new Error('Оглавление архива слишком большое.');
            const cd = eo.cdSize ? await readAt(fh, eo.cdOff, eo.cdSize) : Buffer.alloc(0);
            return new ZipReader(file, fh, parseCentral(cd, eo.total), eo.comment, st.size);
        } catch (e) { await fh.close(); throw e; }
    }

    // Распаковывает запись в файл destPath (каталог должен существовать). Размер и CRC проверяются; при ошибке файл удаляется
    async extract(e, destPath) {
        if (e.flags & 1) throw new Error('Архив защищён паролем.');
        if (e.method !== 0 && e.method !== 8) throw new Error('Неподдерживаемый метод сжатия.');
        const lh = await readAt(this.fh, e.off, 30);
        if (lh.readUInt32LE(0) !== 0x04034b50) throw new Error('Архив повреждён (локальный заголовок).');
        const start = e.off + 30 + lh.readUInt16LE(26) + lh.readUInt16LE(28);
        const out = fs.createWriteStream(destPath, { flags: 'w' });
        if (e.csize === 0) {
            await new Promise((res, rej) => { out.on('error', rej); out.on('finish', res); out.end(); });
            if (e.usize !== 0) { await fsp.rm(destPath, { force: true }); throw new Error('Размер не совпал: ' + e.name); }
            return;
        }
        const st = { crc: 0, n: 0 };
        const tap = new Transform({
            transform(chunk, enc, cb) {
                st.n += chunk.length;
                if (st.n > e.usize) return cb(new Error('Размер файла больше заявленного: ' + e.name));
                st.crc = crcFn(st.crc, chunk);
                cb(null, chunk);
            }
        });
        const rs = fs.createReadStream(this.file, { start, end: start + e.csize - 1 });
        try {
            if (e.method === 8) await pipeline(rs, zlib.createInflateRaw(), tap, out);
            else await pipeline(rs, tap, out);
            if (st.n !== e.usize || st.crc !== e.crc) throw new Error('Не совпала контрольная сумма: ' + e.name);
        } catch (err) {
            await fsp.rm(destPath, { force: true }).catch(() => {});
            throw err;
        }
    }

    async close() { try { await this.fh.close(); } catch (e) { /* уже закрыт */ } }
}

async function readComment(file) {
    const fh = await fsp.open(file, 'r');
    try { return (await readEocd(fh, (await fh.stat()).size)).comment; }
    finally { await fh.close(); }
}

module.exports = { writeZip, ZipReader, readComment, safeParts, crcFn, dosToMs };
