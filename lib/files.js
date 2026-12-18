'use strict';
// Файловый API панели: /api/files/*. Все пути — относительно папки сервера (server.dir из настроек).
// Выйти за её пределы нельзя: имена проверяются по одному, а существующие пути ещё и сверяются через realpath (защита от симлинков).
// Без зависимостей: ZIP пишется вручную (zlib deflate, потоково).
const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const zlib = require('zlib');

const isWin = process.platform === 'win32';
const MAX_TEXT = 2 * 1024 * 1024;

class HttpErr extends Error {
    constructor(code, msg) { super(msg); this.code = code; }
}

function bad(s) {
    return typeof s !== 'string' || !s || s === '.' || s === '..' || s.length > 255 || /[\\/:*?"<>|\0]/.test(s);
}

// 'a/b' или ['a','b'] -> ['a','b'] с проверкой каждого имени
function segs(p) {
    const a = Array.isArray(p) ? p : String(p || '').split('/').filter(Boolean);
    for (const s of a) if (bad(s)) throw new HttpErr(400, 'Недопустимый путь.');
    return a;
}
function checkName(s) {
    if (bad(s)) throw new HttpErr(400, 'Недопустимое имя: ' + String(s).slice(0, 80));
    return s;
}
function names(v) {
    if (!Array.isArray(v) || !v.length || v.length > 5000) throw new HttpErr(400, 'Не выбрано ни одного элемента.');
    return v.map(checkName);
}

function fsError(e) {
    if (e instanceof HttpErr) return e;
    switch (e && e.code) {
        case 'ENOENT': return new HttpErr(404, 'Файл или папка не найдены.');
        case 'EEXIST': return new HttpErr(409, 'Файл или папка с таким именем уже существует.');
        case 'ENOTDIR': return new HttpErr(400, 'Это не папка.');
        case 'EISDIR': return new HttpErr(400, 'Это папка, а не файл.');
        case 'ENOTEMPTY': return new HttpErr(409, 'Папка не пуста.');
        case 'EACCES': case 'EPERM': return new HttpErr(403, 'Нет доступа (возможно, файл занят сервером).');
        case 'EBUSY': return new HttpErr(409, 'Файл занят другим процессом.');
        case 'ENOSPC': return new HttpErr(507, 'Недостаточно места на диске.');
    }
    return new HttpErr(500, 'Ошибка: ' + (e && e.message ? e.message : e));
}

function modeStr(m) {
    let s = '';
    for (let i = 2; i >= 0; i--) { const b = (m >> (i * 3)) & 7; s += (b & 4 ? 'r' : '-') + (b & 2 ? 'w' : '-') + (b & 1 ? 'x' : '-'); }
    return s;
}

const CRC = (() => {
    const t = new Uint32Array(256);
    for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xEDB88320 ^ (c >>> 1) : c >>> 1; t[n] = c >>> 0; }
    return t;
})();
function crcUpdate(crc, buf) {
    for (let i = 0; i < buf.length; i++) crc = CRC[(crc ^ buf[i]) & 255] ^ (crc >>> 8);
    return crc;
}

function createFiles(getRoot) {
    async function root() {
        const dir = getRoot();
        if (!dir) throw new HttpErr(409, 'Папка сервера не задана: укажите её в «Настройки».');
        try {
            const real = await fsp.realpath(dir);
            if (!(await fsp.stat(real)).isDirectory()) throw new Error('not dir');
            return real;
        } catch (e) { throw new HttpErr(409, 'Папка сервера недоступна: ' + dir); }
    }
    const within = (real, base) => isWin ? (real.toLowerCase() === base.toLowerCase() || real.toLowerCase().startsWith(base.toLowerCase() + path.sep)) : (real === base || real.startsWith(base + path.sep));

    // Абсолютный путь внутри корня; проверяет, что ближайший существующий предок не ведёт за пределы корня
    async function abs(base, parts) {
        const full = path.join(base, ...parts);
        let p = full;
        for (;;) {
            try { const r = await fsp.realpath(p); if (!within(r, base)) throw new HttpErr(403, 'Путь выходит за пределы папки сервера.'); break; }
            catch (e) { if (e instanceof HttpErr) throw e; const up = path.dirname(p); if (up === p) break; p = up; }
        }
        return full;
    }

    async function unique(dir, name) {
        const exists = async n => { try { await fsp.lstat(path.join(dir, n)); return true; } catch (e) { return false; } };
        if (!(await exists(name))) return name;
        const dot = name.lastIndexOf('.');
        const base = dot > 0 ? name.slice(0, dot) : name, ext = dot > 0 ? name.slice(dot) : '';
        for (let i = 1; ; i++) {
            const c = base + ' (копия' + (i > 1 ? ' ' + i : '') + ')' + ext;
            if (!(await exists(c))) return c;
        }
    }

    const json = (res, code, obj) => { res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' }); res.end(JSON.stringify(obj)); };
    function readBody(req, max) {
        return new Promise((resolve, reject) => {
            let n = 0; const ch = [];
            req.on('data', c => { n += c.length; if (n > max) { reject(new HttpErr(413, 'Слишком большой запрос.')); req.destroy(); } else ch.push(c); });
            req.on('end', () => resolve(Buffer.concat(ch)));
            req.on('error', reject);
        });
    }
    async function readJson(req) {
        const b = await readBody(req, 4 * 1024 * 1024);
        try { return JSON.parse(b.toString('utf8') || '{}'); } catch (e) { throw new HttpErr(400, 'Некорректный запрос.'); }
    }

    // ---- ZIP ----
    async function collect(base, dirParts, list) {
        const out = [];
        async function walk(absPath, rel) {
            const st = await fsp.lstat(absPath);
            if (st.isSymbolicLink()) return;
            if (st.isDirectory()) {
                out.push({ rel, abs: absPath, dir: true, mtime: st.mtime });
                for (const n of await fsp.readdir(absPath)) await walk(path.join(absPath, n), rel + '/' + n);
            } else if (st.isFile()) out.push({ rel, abs: absPath, dir: false, mtime: st.mtime });
        }
        for (const n of list) await walk(await abs(base, dirParts.concat(n)), n);
        return out;
    }
    function dosTime(d) {
        const y = Math.max(1980, d.getFullYear());
        return [(d.getHours() << 11) | (d.getMinutes() << 5) | (d.getSeconds() >> 1), ((y - 1980) << 9) | ((d.getMonth() + 1) << 5) | d.getDate()];
    }
    async function zipTo(out, entries) {
        let off = 0;
        const central = [];
        const put = buf => new Promise(r => { off += buf.length; out.write(buf) ? r() : out.once('drain', r); });
        for (const e of entries) {
            const name = Buffer.from(e.rel + (e.dir ? '/' : ''), 'utf8');
            const [dt, dd] = dosTime(e.mtime);
            const flags = e.dir ? 0x0800 : 0x0808, method = e.dir ? 0 : 8;
            const lh = Buffer.alloc(30 + name.length);
            lh.writeUInt32LE(0x04034b50, 0); lh.writeUInt16LE(20, 4); lh.writeUInt16LE(flags, 6); lh.writeUInt16LE(method, 8);
            lh.writeUInt16LE(dt, 10); lh.writeUInt16LE(dd, 12); lh.writeUInt16LE(name.length, 26); name.copy(lh, 30);
            const start = off;
            await put(lh);
            let crc = 0xFFFFFFFF, usize = 0, csize = 0;
            if (!e.dir) {
                await new Promise((resolve, reject) => {
                    const rs = fs.createReadStream(e.abs), df = zlib.createDeflateRaw();
                    rs.on('error', reject); df.on('error', reject);
                    rs.on('data', c => { crc = crcUpdate(crc, c); usize += c.length; });
                    df.on('data', c => { csize += c.length; off += c.length; if (!out.write(c)) { df.pause(); out.once('drain', () => df.resume()); } });
                    df.on('end', resolve);
                    rs.pipe(df);
                });
                crc = (crc ^ 0xFFFFFFFF) >>> 0;
                if (usize > 0xFFFFFFFF || off > 0xFFFFFFFF) throw new Error('Файл или архив больше 4 ГБ — такой ZIP не поддерживается.');
                const dd2 = Buffer.alloc(16);
                dd2.writeUInt32LE(0x08074b50, 0); dd2.writeUInt32LE(crc, 4); dd2.writeUInt32LE(csize, 8); dd2.writeUInt32LE(usize, 12);
                await put(dd2);
            } else crc = 0;
            central.push({ name, flags, method, dt, dd, crc, csize, usize, start });
        }
        const cdStart = off;
        for (const c of central) {
            const b = Buffer.alloc(46 + c.name.length);
            b.writeUInt32LE(0x02014b50, 0); b.writeUInt16LE(20, 4); b.writeUInt16LE(20, 6); b.writeUInt16LE(c.flags, 8); b.writeUInt16LE(c.method, 10);
            b.writeUInt16LE(c.dt, 12); b.writeUInt16LE(c.dd, 14); b.writeUInt32LE(c.crc, 16); b.writeUInt32LE(c.csize, 20); b.writeUInt32LE(c.usize, 24);
            b.writeUInt16LE(c.name.length, 28); b.writeUInt32LE(c.start, 42); c.name.copy(b, 46);
            await put(b);
        }
        const cdSize = off - cdStart;
        const eo = Buffer.alloc(22);
        eo.writeUInt32LE(0x06054b50, 0); eo.writeUInt16LE(central.length, 8); eo.writeUInt16LE(central.length, 10);
        eo.writeUInt32LE(cdSize, 12); eo.writeUInt32LE(cdStart, 16);
        await put(eo);
    }


    // ---- распаковка ZIP ----
    const MAX_ENTRIES = 200000, MAX_TOTAL = 20 * 1024 * 1024 * 1024;
    function decodeName(buf, utf8Flag) {
        if (utf8Flag) return buf.toString('utf8');
        let ascii = true;
        for (const b of buf) if (b > 127) { ascii = false; break; }
        if (ascii) return buf.toString('latin1');
        try { return new TextDecoder('utf-8', { fatal: true }).decode(buf); } catch (e) { /* не UTF-8 */ }
        try { return new TextDecoder('ibm866').decode(buf); } catch (e) { return buf.toString('latin1'); }   // старые архиваторы Windows пишут имена в cp866
    }
    function entryParts(raw) {
        const n = raw.replace(/\\/g, '/');
        if (n.startsWith('/') || /^[a-zA-Z]:/.test(n)) throw new HttpErr(400, 'Небезопасный путь в архиве: ' + raw.slice(0, 100));
        const p = n.split('/').filter(x => x && x !== '.');
        for (const x of p) if (bad(x)) throw new HttpErr(400, 'Небезопасное или недопустимое имя в архиве: ' + raw.slice(0, 100));
        return p;
    }
    async function readAt(fh, pos, len) {
        const b = Buffer.alloc(len);
        const r = await fh.read(b, 0, len, pos);
        if (r.bytesRead !== len) throw new HttpErr(400, 'Архив повреждён или обрезан.');
        return b;
    }
    async function unzipTo(base, zipFile, destParts, overwrite) {
        const fh = await fsp.open(zipFile, 'r');
        try {
            const size = (await fh.stat()).size;
            const tail = Math.min(size, 65557);
            const tb = await readAt(fh, size - tail, tail);
            let e = -1;
            for (let i = tail - 22; i >= 0; i--) if (tb.readUInt32LE(i) === 0x06054b50) { e = i; break; }
            if (e < 0) throw new HttpErr(400, 'Это не ZIP-архив или он повреждён.');
            const total = tb.readUInt16LE(e + 10), cdSize = tb.readUInt32LE(e + 12), cdOff = tb.readUInt32LE(e + 16);
            if (total === 0xFFFF || cdSize === 0xFFFFFFFF || cdOff === 0xFFFFFFFF) throw new HttpErr(400, 'ZIP64 (архивы больше 4 ГБ) не поддерживаются.');
            if (total > MAX_ENTRIES) throw new HttpErr(400, 'В архиве слишком много файлов.');
            if (cdSize > 64 * 1024 * 1024) throw new HttpErr(400, 'Оглавление архива слишком большое.');
            const cd = await readAt(fh, cdOff, cdSize);
            const list = [];
            let pos = 0, sum = 0;
            while (pos + 46 <= cd.length && cd.readUInt32LE(pos) === 0x02014b50) {
                const madeBy = cd.readUInt16LE(pos + 4), flags = cd.readUInt16LE(pos + 8), method = cd.readUInt16LE(pos + 10);
                const crc = cd.readUInt32LE(pos + 16), csize = cd.readUInt32LE(pos + 20), usize = cd.readUInt32LE(pos + 24);
                const nl = cd.readUInt16LE(pos + 28), xl = cd.readUInt16LE(pos + 30), cl = cd.readUInt16LE(pos + 32);
                const ext = cd.readUInt32LE(pos + 38), off = cd.readUInt32LE(pos + 42);
                const raw = decodeName(cd.subarray(pos + 46, pos + 46 + nl), !!(flags & 0x0800));
                pos += 46 + nl + xl + cl;
                if (csize === 0xFFFFFFFF || usize === 0xFFFFFFFF || off === 0xFFFFFFFF) throw new HttpErr(400, 'ZIP64 не поддерживается.');
                const unixMode = (madeBy >> 8) === 3 ? (ext >>> 16) : 0;
                if ((unixMode & 0o170000) === 0o120000) continue;           // символические ссылки пропускаем
                const isDir = raw.endsWith('/') || raw.endsWith('\\');
                const parts = entryParts(raw);
                if (!parts.length) continue;
                if (flags & 1) throw new HttpErr(400, 'Архив защищён паролем — такие архивы не поддерживаются.');
                if (!isDir && method !== 0 && method !== 8) throw new HttpErr(400, 'Неподдерживаемый метод сжатия в архиве (поддерживаются обычный и Deflate).');
                sum += usize;
                if (sum > MAX_TOTAL) throw new HttpErr(400, 'Архив слишком большой после распаковки (больше 20 ГБ).');
                list.push({ parts, isDir, method, crc, csize, usize, off, mode: unixMode & 0o777 });
            }
            let files = 0, dirs = 0, skipped = 0;
            await fsp.mkdir(await abs(base, destParts), { recursive: true });
            for (const en of list) {
                const target = await abs(base, destParts.concat(en.parts));
                if (en.isDir) { await fsp.mkdir(target, { recursive: true }); dirs++; continue; }
                await fsp.mkdir(path.dirname(target), { recursive: true });
                const lh = await readAt(fh, en.off, 30);
                if (lh.readUInt32LE(0) !== 0x04034b50) throw new HttpErr(400, 'Архив повреждён.');
                const ds = en.off + 30 + lh.readUInt16LE(26) + lh.readUInt16LE(28);
                let crc = 0xFFFFFFFF, n = 0;
                try {
                    await new Promise((resolve, reject) => {
                        const out = fs.createWriteStream(target, { flags: overwrite ? 'w' : 'wx' });
                        if (en.csize === 0) { out.on('error', reject); out.on('finish', resolve); out.end(); return; }
                        const rs = fs.createReadStream(zipFile, { start: ds, end: ds + en.csize - 1 });
                        const src = en.method === 8 ? rs.pipe(zlib.createInflateRaw()) : rs;
                        const fail = err => { rs.destroy(); src.destroy(); out.destroy(); reject(err); };
                        rs.on('error', fail); src.on('error', fail); out.on('error', fail);
                        src.on('data', c => { n += c.length; if (n > en.usize) return fail(new Error('Размер файла в архиве не совпадает с заявленным.')); crc = crcUpdate(crc, c); });
                        out.on('finish', resolve);
                        src.pipe(out);
                    });
                } catch (err) {
                    if (err && err.code === 'EEXIST' && !overwrite) { skipped++; continue; }
                    fsp.rm(target, { force: true }).catch(() => {});
                    throw (err instanceof HttpErr || (err && err.code)) ? err : new HttpErr(400, 'Архив повреждён: ' + (err && err.message));
                }
                if (n !== en.usize || ((crc ^ 0xFFFFFFFF) >>> 0) !== en.crc) {
                    fsp.rm(target, { force: true }).catch(() => {});
                    throw new HttpErr(400, 'Архив повреждён (не совпала контрольная сумма): ' + en.parts.join('/'));
                }
                if (!isWin && en.mode) { try { await fsp.chmod(target, en.mode); } catch (x) { /* не критично */ } }
                files++;
            }
            return { files, dirs, skipped };
        } finally { await fh.close(); }
    }

    async function dirInfo(p) {
        let files = 0, dirs = 0, size = 0, cap = 200000;
        async function walk(d) {
            for (const e of await fsp.readdir(d, { withFileTypes: true })) {
                if (--cap < 0) return;
                const f = path.join(d, e.name);
                if (e.isSymbolicLink()) continue;
                if (e.isDirectory()) { dirs++; await walk(f); }
                else { files++; try { size += (await fsp.stat(f)).size; } catch (x) { /* пропускаем */ } }
            }
        }
        await walk(p);
        return { files, dirs, size, partial: cap < 0 };
    }

    // ---- обработчик ----
    async function route(req, res) {
        const u = new URL(req.url, 'http://localhost');
        const op = u.pathname.slice('/api/files/'.length);
        const post = req.method === 'POST';
        if (req.method !== 'GET' && !post) throw new HttpErr(405, 'Метод не поддерживается.');
        if (post && req.headers['x-panel'] !== '1') throw new HttpErr(403, 'Forbidden');
        const base = await root();
        const q = u.searchParams;

        if (!post) {
            const parts = segs(q.get('path'));
            const dir = await abs(base, parts);
            switch (op) {
                case 'list': {
                    const items = [];
                    for (const e of await fsp.readdir(dir, { withFileTypes: true })) {
                        const f = path.join(dir, e.name);
                        let st;
                        try { st = await fsp.stat(f); } catch (x) { try { st = await fsp.lstat(f); } catch (y) { continue; } }
                        items.push({ n: e.name, d: st.isDirectory(), s: st.isDirectory() ? 0 : st.size, m: st.mtimeMs, p: isWin ? '' : modeStr(st.mode & 0o777) });
                    }
                    return json(res, 200, { ok: true, path: parts, perms: !isWin, items });
                }
                case 'dirinfo': return json(res, 200, Object.assign({ ok: true }, await dirInfo(dir)));
                case 'download': {
                    const f = await abs(base, parts.concat(checkName(q.get('name'))));
                    const st = await fsp.stat(f);
                    if (!st.isFile()) throw new HttpErr(400, 'Это папка: используйте «Скачать ZIP».');
                    res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Length': st.size, 'Content-Disposition': "attachment; filename*=UTF-8''" + encodeURIComponent(path.basename(f)), 'Cache-Control': 'no-store' });
                    const rs = fs.createReadStream(f);
                    rs.on('error', () => res.destroy());
                    res.on('close', () => rs.destroy());
                    rs.pipe(res);
                    return;
                }
                case 'zip': {
                    const list = names(q.getAll('n'));
                    const entries = await collect(base, parts, list);
                    const zname = (list.length === 1 ? list[0] : (parts[parts.length - 1] || 'server')) + '.zip';
                    res.writeHead(200, { 'Content-Type': 'application/zip', 'Content-Disposition': "attachment; filename*=UTF-8''" + encodeURIComponent(zname), 'Cache-Control': 'no-store' });
                    try { await zipTo(res, entries); res.end(); } catch (e) { res.destroy(); }
                    return;
                }
                case 'read': {
                    const f = await abs(base, parts.concat(checkName(q.get('name'))));
                    const st = await fsp.stat(f);
                    if (!st.isFile()) throw new HttpErr(400, 'Это папка.');
                    if (st.size > MAX_TEXT) throw new HttpErr(413, 'Файл больше 2 МБ — открыть в редакторе нельзя.');
                    const buf = await fsp.readFile(f);
                    if (buf.includes(0)) throw new HttpErr(415, 'Это бинарный файл.');
                    return json(res, 200, { ok: true, text: buf.toString('utf8'), m: st.mtimeMs });
                }
            }
            throw new HttpErr(404, 'Неизвестная операция.');
        }

        // ---- POST ----
        if (op === 'upload') {
            const parts = segs(q.get('path'));
            const name = checkName(q.get('name'));
            const dir = await abs(base, parts);
            const target = await abs(base, parts.concat(name));
            if (q.get('overwrite') !== '1') { try { await fsp.lstat(target); throw new HttpErr(409, 'Файл «' + name + '» уже существует.'); } catch (e) { if (e instanceof HttpErr) throw e; } }
            const tmp = path.join(dir, '.upload-' + process.pid + '-' + Date.now() + '.tmp');
            try {
                await new Promise((resolve, reject) => {
                    const ws = fs.createWriteStream(tmp);
                    ws.on('error', reject); req.on('error', reject); req.on('aborted', () => reject(new Error('aborted')));
                    ws.on('finish', resolve);
                    req.pipe(ws);
                });
                await fsp.rename(tmp, target);
            } catch (e) { fsp.rm(tmp, { force: true }).catch(() => {}); throw fsError(e); }
            return json(res, 200, { ok: true });
        }

        const b = await readJson(req);
        const parts = segs(b.path);
        const dir = await abs(base, parts);
        switch (op) {
            case 'mkdir': await fsp.mkdir(await abs(base, parts.concat(checkName(b.name)))); break;
            case 'newfile': await fsp.writeFile(await abs(base, parts.concat(checkName(b.name))), '', { flag: 'wx' }); break;
            case 'write': {
                if (typeof b.text !== 'string' || b.text.length > MAX_TEXT) throw new HttpErr(413, 'Слишком большой текст.');
                const f = await abs(base, parts.concat(checkName(b.name)));
                if (typeof b.expect === 'number') {
                    let st = null;
                    try { st = await fsp.stat(f); } catch (e) { /* файл удалён — просто создадим */ }
                    if (st && Math.abs(st.mtimeMs - b.expect) > 1) throw new HttpErr(409, 'Файл изменён на диске после открытия в редакторе.');
                }
                await fsp.writeFile(f, b.text, 'utf8');
                return json(res, 200, { ok: true, m: (await fsp.stat(f)).mtimeMs });
            }
            case 'rename': {
                const from = await abs(base, parts.concat(checkName(b.name)));
                const to = await abs(base, parts.concat(checkName(b.to)));
                try { await fsp.lstat(to); throw new HttpErr(409, 'Файл или папка с таким именем уже существует.'); } catch (e) { if (e instanceof HttpErr) throw e; }
                await fsp.rename(from, to);
                break;
            }
            case 'delete': {
                for (const n of names(b.names)) await fsp.rm(await abs(base, parts.concat(n)), { recursive: true, force: false });
                break;
            }
            case 'copy': case 'move': {
                const dest = segs(b.dest), destDir = await abs(base, dest);
                if (!(await fsp.stat(destDir)).isDirectory()) throw new HttpErr(400, 'Целевая папка не найдена.');
                const done = [];
                for (const n of names(b.names)) {
                    const src = await abs(base, parts.concat(n));
                    if (within(destDir, src)) throw new HttpErr(400, 'Нельзя поместить папку «' + n + '» внутрь самой себя.');
                    if (op === 'move' && path.resolve(destDir) === path.resolve(dir)) continue;
                    const final = await unique(destDir, n);
                    const to = path.join(destDir, final);
                    if (op === 'copy') await fsp.cp(src, to, { recursive: true, errorOnExist: true, force: false });
                    else {
                        try { await fsp.rename(src, to); }
                        catch (e) { if (e.code !== 'EXDEV') throw e; await fsp.cp(src, to, { recursive: true }); await fsp.rm(src, { recursive: true }); }
                    }
                    done.push(final);
                }
                return json(res, 200, { ok: true, names: done });
            }
            case 'chmod': {
                if (isWin) throw new HttpErr(400, 'В Windows права доступа в стиле Unix недоступны.');
                if (!/^[0-7]{3}$/.test(String(b.mode))) throw new HttpErr(400, 'Права: три цифры от 0 до 7.');
                for (const n of names(b.names)) await fsp.chmod(await abs(base, parts.concat(n)), parseInt(b.mode, 8));
                break;
            }
            case 'unzip': {
                const name = checkName(b.name);
                const zf = await abs(base, parts.concat(name));
                if (!(await fsp.stat(zf)).isFile()) throw new HttpErr(400, 'Это не файл.');
                const dest = parts.concat(b.dest ? [checkName(b.dest)] : []);
                const r = await unzipTo(base, zf, dest, b.overwrite === true);
                return json(res, 200, Object.assign({ ok: true, dest: b.dest || '' }, r));
            }
            case 'archive': {
                const list = names(b.names);
                const entries = await collect(base, parts, list);
                const zname = await unique(dir, (list.length === 1 ? list[0] : (parts[parts.length - 1] || 'archive')) + '.zip');
                const target = path.join(dir, zname);
                const ws = fs.createWriteStream(target, { flags: 'wx' });
                try {
                    const fin = new Promise((resolve, reject) => { ws.on('finish', resolve); ws.on('error', reject); });
                    await Promise.race([zipTo(ws, entries.filter(e => e.abs !== target)), new Promise((x, rej) => ws.on('error', rej))]);
                    ws.end(); await fin;
                } catch (e) { ws.destroy(); fsp.rm(target, { force: true }).catch(() => {}); throw fsError(e); }
                return json(res, 200, { ok: true, name: zname });
            }
            default: throw new HttpErr(404, 'Неизвестная операция.');
        }
        json(res, 200, { ok: true });
    }

    async function handle(req, res) {
        try { await route(req, res); }
        catch (e) {
            const err = fsError(e);
            if (res.headersSent) { res.destroy(); return; }
            json(res, err.code, { ok: false, error: err.message });
        }
    }
    return { handle };
}

module.exports = { createFiles };
