'use strict';
// Вкладка «Дополнения»: плагины Oxide/Carbon в папке сервера (список, загрузка с компьютера или по ссылке, включение, удаление).
// Статус «загружен / ошибка» панель узнаёт сама через RCON (команда oxide.plugins) — здесь только файлы.
const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const { Transform } = require('stream');
const { pipeline } = require('stream/promises');
const { ZipReader, safeParts } = require('./zip');

const MAX_PLUGIN = 2 * 1024 * 1024;
const MAX_STAGE_FILE = 300 * 1024 * 1024;
const MAX_ITEMS = 5000;
const BATCH_RE = /^[a-z0-9]{6,32}$/;
const BLOCKED = /^(server|steamapps|webpanel-cache)(\/|$)/i;    // сохранения мира и служебные папки патчами не трогаем
const NAME_RE = /^[A-Za-z0-9_.-]{1,100}\.cs$/;

class HttpErr extends Error { constructor(code, msg) { super(msg); this.code = code; } }

function meta(text, file) {
    const info = /\[Info\(\s*"([^"]*)"\s*,\s*"([^"]*)"\s*,\s*"([^"]*)"\s*\)\]/.exec(text);
    const desc = /\[Description\(\s*"((?:[^"\\]|\\.)*)"\s*\)\]/.exec(text);
    return { title: info ? info[1] : file.replace(/\.cs(\.off)?$/, ''), author: info ? info[2] : '', version: info ? info[3] : '', description: desc ? desc[1].replace(/\\"/g, '"') : '' };
}

class Addons {
    // deps: { updater }
    constructor(deps) { Object.assign(this, deps); }

    // Папка плагинов: oxide/plugins, а если есть только Carbon — carbon/plugins
    dir() {
        const root = this.updater.paths().installDir;
        if (!root) return { root: '', dir: '', framework: 'none' };
        const ox = path.join(root, 'oxide', 'plugins'), cb = path.join(root, 'carbon', 'plugins');
        if (fs.existsSync(path.join(root, 'oxide')) || !fs.existsSync(path.join(root, 'carbon'))) return { root, dir: ox, framework: fs.existsSync(path.join(root, 'oxide')) ? 'oxide' : 'none' };
        return { root, dir: cb, framework: 'carbon' };
    }

    async list() {
        const d = this.dir();
        const out = { ok: true, dir: d.dir, framework: d.framework, items: [] };
        if (d.framework === 'none') return out;
        let names = [];
        try { names = await fsp.readdir(d.dir); } catch (e) { return out; }
        const own = new Set(this.libFiles('Mandatory', 'Plugins')), rec = new Set(this.libFiles('Recommended', 'Plugins'));
        // пути конфигов и данных относительно папки сервера (её открывает вкладка «Файлы»)
        const sd = this.updater.paths().serverDir;
        let relBase = null;
        if (sd) { const r = path.relative(sd, d.root); if (!r.startsWith('..') && !path.isAbsolute(r)) relBase = r ? r.split(path.sep) : []; }
        const cfgDir = path.join(d.root, d.framework === 'carbon' ? 'carbon/configs' : 'oxide/config'), dataDir = path.join(d.root, d.framework === 'carbon' ? 'carbon/data' : 'oxide/data');
        const cfgRel = d.framework === 'carbon' ? ['carbon', 'configs'] : ['oxide', 'config'], dataRel = d.framework === 'carbon' ? ['carbon', 'data'] : ['oxide', 'data'];
        for (const f of names) {
            if (!/\.cs(\.off)?$/i.test(f)) continue;
            try {
                const full = path.join(d.dir, f), st = await fsp.stat(full);
                if (!st.isFile()) continue;
                const text = await fsp.readFile(full, 'utf8');
                const off = /\.off$/i.test(f), base = off ? f.slice(0, -4) : f;
                const it = Object.assign({ file: f, base, enabled: !off, own: own.has(base), rec: rec.has(base), size: st.size, mtime: st.mtimeMs }, meta(text, f));
                if (relBase) {
                    const stem = base.replace(/\.cs$/i, '');
                    for (const n of [stem, it.title]) {
                        if (!it.config && fs.existsSync(path.join(cfgDir, n + '.json'))) it.config = relBase.concat(cfgRel, n + '.json').join('/');
                        if (!it.data) {
                            if (fs.existsSync(path.join(dataDir, n + '.json'))) it.data = relBase.concat(dataRel, n + '.json').join('/');
                            else if (fs.existsSync(path.join(dataDir, n))) { it.data = relBase.concat(dataRel, n).join('/'); it.dataDir = true; }
                        }
                    }
                }
                out.items.push(it);
            } catch (e) { /* файл пропал или не читается */ }
        }
        out.items.sort((a, b) => a.title.toLowerCase().localeCompare(b.title.toLowerCase()));
        return out;
    }

    ensureDir() {
        const d = this.dir();
        if (d.framework === 'none') throw new HttpErr(409, 'На сервере не найден Oxide или Carbon: плагины некуда ставить. Установите Oxide на вкладке «Обновление».');
        fs.mkdirSync(d.dir, { recursive: true });
        return d.dir;
    }
    static checkName(n) {
        n = String(n || '');
        if (!NAME_RE.test(n) || n.includes('..')) throw new HttpErr(400, 'Имя файла плагина должно быть вида Имя.cs (латиница, цифры, точка, дефис).');
        return n;
    }
    static checkSource(buf) {
        const t = buf.toString('utf8');
        if (!/\[Info\(\s*"/.test(t) || !/class\s+\w+\s*:\s*\w*Plugin/.test(t)) throw new HttpErr(415, 'Это не похоже на плагин Oxide/Carbon: нет [Info(...)] и класса-наследника плагина.');
    }
    async save(dir, name, buf, overwrite) {
        Addons.checkSource(buf);
        const target = path.join(dir, name);
        if (!overwrite && (fs.existsSync(target) || fs.existsSync(target + '.off'))) throw new HttpErr(409, 'Плагин «' + name + '» уже установлен.');
        const tmp = target + '.panel-tmp';
        await fsp.writeFile(tmp, buf);
        await fsp.rename(tmp, target);
        await fsp.rm(target + '.off', { force: true });     // если лежала выключенная копия — заменена
    }

    // ---------- моды (папка HarmonyMods) и патчи (папка сервера): установка файлов с компьютера ----------
    // Файлы сначала загружаются во временную папку (stage), панель показывает, что именно будет записано, и только после подтверждения копирует.
    // Каждый заменяемый файл копируется в резерв — установку можно откатить.
    kindRoot(kind) {
        if (kind !== 'mods' && kind !== 'patches') throw new HttpErr(400, 'Неизвестный раздел.');
        const root = this.updater.paths().installDir;
        if (!root || !fs.existsSync(root)) throw new HttpErr(409, 'Папка сервера не найдена. Сначала установите сервер (мастер установки или вкладка «Обновление»).');
        return kind === 'mods' ? path.join(root, 'HarmonyMods') : root;
    }
    stageDir(batch) {
        if (!BATCH_RE.test(String(batch || ''))) throw new HttpErr(400, 'Неверный номер загрузки.');
        return path.join(this.dataDir, 'addons-stage', batch);
    }
    serverBusy() { return this.proc && this.proc.state && this.proc.state !== 'stopped'; }
    cleanStage() {
        const base = path.join(this.dataDir, 'addons-stage');
        try { for (const d of fs.readdirSync(base)) { const f = path.join(base, d); if (Date.now() - fs.statSync(f).mtimeMs > 86400e3) fs.rmSync(f, { recursive: true, force: true }); } } catch (e) { /* папки нет */ }
    }
    async stagePut(batch, rel, req) {
        const parts = safeParts(rel);
        if (!parts || !parts.length) throw new HttpErr(400, 'Недопустимый путь файла: ' + rel);
        const dir = this.stageDir(batch), dst = path.join(dir, ...parts);
        await fsp.mkdir(path.dirname(dst), { recursive: true });
        let n = 0;
        const lim = new Transform({ transform(c, e, cb) { n += c.length; cb(n > MAX_STAGE_FILE ? new HttpErr(413, 'Файл больше 300 МБ.') : null, c); } });
        try { await pipeline(req, lim, fs.createWriteStream(dst)); }
        catch (e) { await fsp.rm(dst, { force: true }).catch(() => {}); throw e; }
    }
    async walk(dir, base) {
        const out = [];
        for (const e of await fsp.readdir(dir, { withFileTypes: true })) {
            const full = path.join(dir, e.name);
            if (e.isDirectory()) out.push(...await this.walk(full, base));
            else if (e.isFile()) out.push(path.relative(base, full).split(path.sep).join('/'));
            if (out.length > MAX_ITEMS) throw new HttpErr(413, 'Слишком много файлов (больше ' + MAX_ITEMS + ').');
        }
        return out;
    }
    // Что будет записано: развёрнутый список файлов с учётом .zip и «убрать верхнюю папку»
    async plan(kind, batch, strip) {
        const base = this.kindRoot(kind), sd = this.stageDir(batch);
        if (!fs.existsSync(sd)) throw new HttpErr(404, 'Загруженные файлы не найдены (возможно, истекло время). Загрузите заново.');
        const items = [];
        for (const rel of await this.walk(sd, sd)) {
            const src = path.join(sd, ...rel.split('/'));
            if (/\.zip$/i.test(rel)) {
                const z = await ZipReader.open(src);
                try {
                    for (const e of z.entries) {
                        if (e.isDir || e.isLink) continue;
                        const parts = safeParts(e.name); if (!parts || !parts.length) continue;
                        items.push({ parts, size: e.usize, zip: src, entry: e });
                    }
                } finally { await z.close(); }
            } else items.push({ parts: rel.split('/'), size: fs.statSync(src).size, file: src });
            if (items.length > MAX_ITEMS) throw new HttpErr(413, 'Слишком много файлов (больше ' + MAX_ITEMS + ').');
        }
        for (const it of items) {
            if (strip > 0 && it.parts.length > strip) it.parts = it.parts.slice(strip);
            it.rel = it.parts.join('/');
            it.dst = path.join(base, ...it.parts);
            it.blocked = (kind === 'patches' && BLOCKED.test(it.rel)) || (it.dst !== base && !it.dst.startsWith(base + path.sep));
            it.exists = !it.blocked && fs.existsSync(it.dst);
        }
        return { base, items };
    }
    async apply(kind, batch, strip, name) {
        if (this.serverBusy()) throw new HttpErr(409, 'Остановите сервер: файлы запущенного сервера заменить нельзя.');
        const { base, items } = await this.plan(kind, batch, strip);
        if (!items.length) throw new HttpErr(400, 'Нечего устанавливать.');
        const bad = items.filter(i => i.blocked);
        if (bad.length) throw new HttpErr(400, 'Запрещённые пути (сохранения мира и служебные папки): ' + bad.slice(0, 3).map(i => i.rel).join(', '));
        const id = Date.now().toString(36) + Math.random().toString(36).slice(2, 6), bdir = path.join(this.dataDir, 'addons-backup', id);
        const done = [];
        let err = null;
        const zips = new Map();
        try {
            for (const it of items) {
                await fsp.mkdir(path.dirname(it.dst), { recursive: true });
                const existed = fs.existsSync(it.dst);
                if (existed) { const b = path.join(bdir, ...it.parts); await fsp.mkdir(path.dirname(b), { recursive: true }); await fsp.copyFile(it.dst, b); }
                const part = it.dst + '.panel-new';
                if (it.file) await fsp.copyFile(it.file, part);
                else {
                    let z = zips.get(it.zip); if (!z) { z = await ZipReader.open(it.zip); zips.set(it.zip, z); }
                    await z.extract(it.entry, part);
                }
                try { await fsp.rename(part, it.dst); }
                catch (e) { if (e.code === 'EPERM' || e.code === 'EEXIST' || e.code === 'EBUSY') { await fsp.rm(it.dst, { force: true }); await fsp.rename(part, it.dst); } else { await fsp.rm(part, { force: true }).catch(() => {}); throw e; } }
                done.push({ rel: it.rel, existed });
            }
        } catch (e) { err = e; }
        finally { for (const z of zips.values()) await z.close(); }
        if (done.length) {
            const hist = this.db.getSetting('addons_history', []);
            hist.unshift({ id, kind, name: String(name || '').slice(0, 120) || 'Без названия', ts: Date.now(), files: done });
            for (const old of hist.splice(40)) fs.rmSync(path.join(this.dataDir, 'addons-backup', old.id), { recursive: true, force: true });
            this.db.setSetting('addons_history', hist);
        }
        fs.rmSync(this.stageDir(batch), { recursive: true, force: true });
        if (err) throw new HttpErr(500, 'Установка прервана: ' + (err.message || err) + (done.length ? ' (уже записано файлов: ' + done.length + ', их можно откатить)' : ''));
        return { ok: true, id, count: done.length, replaced: done.filter(d => d.existed).length };
    }
    async rollback(id) {
        if (this.serverBusy()) throw new HttpErr(409, 'Остановите сервер перед откатом.');
        const hist = this.db.getSetting('addons_history', []), h = hist.find(x => x.id === id);
        if (!h) throw new HttpErr(404, 'Запись не найдена.');
        const base = this.kindRoot(h.kind), bdir = path.join(this.dataDir, 'addons-backup', h.id);
        let n = 0;
        for (const f of h.files) {
            const parts = safeParts(f.rel); if (!parts) continue;
            const dst = path.join(base, ...parts);
            if (!dst.startsWith(base + path.sep)) continue;
            if (f.existed) { const b = path.join(bdir, ...parts); if (fs.existsSync(b)) { await fsp.copyFile(b, dst); n++; } }
            else { await fsp.rm(dst, { force: true }); n++; let d = path.dirname(dst); while (d !== base && d.startsWith(base)) { try { fs.rmdirSync(d); } catch (e) { break; } d = path.dirname(d); } }
        }
        fs.rmSync(bdir, { recursive: true, force: true });
        this.db.setSetting('addons_history', hist.filter(x => x.id !== id));
        return { ok: true, count: n };
    }
    async dirSize(d, depth) {
        let t = 0;
        try { for (const e of await fsp.readdir(d, { withFileTypes: true })) { const f = path.join(d, e.name); if (e.isDirectory()) { if (depth < 6) t += await this.dirSize(f, depth + 1); } else { try { t += (await fsp.stat(f)).size; } catch (x) { /* пропал */ } } } } catch (e) { /* нет доступа */ }
        return t;
    }
    async listMods() {
        const root = this.updater.paths().installDir, out = { ok: true, dir: root ? path.join(root, 'HarmonyMods') : '', exists: false, installed: !!root && fs.existsSync(root), items: [] };
        if (!out.dir || !fs.existsSync(out.dir)) return out;
        out.exists = true;
        for (const e of await fsp.readdir(out.dir, { withFileTypes: true })) {
            try {
                const f = path.join(out.dir, e.name), st = await fsp.stat(f), dir = e.isDirectory();
                out.items.push({ name: e.name, dir, enabled: !/\.off$/i.test(e.name), size: dir ? await this.dirSize(f, 0) : st.size, mtime: st.mtimeMs });
            } catch (x) { /* пропал */ }
        }
        out.items.sort((a, b) => (b.dir - a.dir) || a.name.toLowerCase().localeCompare(b.name.toLowerCase()));
        return out;
    }
    history(kind) { return this.db.getSetting('addons_history', []).filter(h => h.kind === kind).map(h => ({ id: h.id, name: h.name, ts: h.ts, count: h.files.length, replaced: h.files.filter(f => f.existed).length })); }

    // ---------- встроенная библиотека (папка Addons рядом с панелью) ----------
    libPath(group, kind) {
        if (!['Mandatory', 'Recommended'].includes(group) || !['Plugins', 'Mods', 'Patches'].includes(kind)) throw new HttpErr(400, 'Неизвестный раздел библиотеки.');
        return path.join(this.root, 'Addons', group, kind);
    }
    libFiles(group, kind) { try { return fs.readdirSync(this.libPath(group, kind)).filter(n => !/^(README\.txt|info\.json)$/i.test(n) && (kind !== 'Plugins' || /\.cs$/i.test(n))); } catch (e) { return []; } }
    libInfo(group, kind, warn) {
        const f = path.join(this.libPath(group, kind), 'info.json');
        if (!fs.existsSync(f)) return {};
        try { return JSON.parse(fs.readFileSync(f, 'utf8').replace(/^\uFEFF/, '')) || {}; }
        catch (e) { if (warn) warn.push(group + '/' + kind + '/info.json: ' + e.message); return {}; }
    }
    libList(kind) {
        const K = { plugins: 'Plugins', mods: 'Mods', patches: 'Patches' }[kind];
        if (!K) throw new HttpErr(400, 'Неизвестный раздел.');
        const d = this.dir(), inst = d.root ? (K === 'Plugins' ? d.dir : path.join(d.root, 'HarmonyMods')) : '';
        const out = {}, warnings = [];
        for (const group of ['Mandatory', 'Recommended']) {
            const info = this.libInfo(group, K, warnings), items = [];
            for (const name of this.libFiles(group, K)) {
                const full = path.join(this.libPath(group, K), name);
                let isDir = false, size = 0; try { const st = fs.statSync(full); isDir = st.isDirectory(); size = st.size; } catch (e) { continue; }
                const it = { name, dir: isDir, size };
                if (K === 'Plugins') { Object.assign(it, meta(fs.readFileSync(full, 'utf8'), name)); } else Object.assign(it, { title: name.replace(/\.[^.]+$/, ''), version: '', author: '', description: '' }, info[name] || {});
                if (K === 'Plugins' && inst) {
                    const cur = path.join(inst, name);
                    if (fs.existsSync(cur)) { it.installed = true; const v = meta(fs.readFileSync(cur, 'utf8'), name).version; it.installedVersion = v; it.outdated = !!(it.version && v && this.cmpVer(v, it.version) < 0); }
                } else if (K === 'Mods' && inst) it.installed = fs.existsSync(path.join(inst, name));
                items.push(it);
            }
            out[group.toLowerCase()] = items;
        }
        return Object.assign({ ok: true, serverReady: !!d.root, warnings }, out);
    }
    cmpVer(a, b) { const x = String(a).split('.').map(n => parseInt(n, 10) || 0), y = String(b).split('.').map(n => parseInt(n, 10) || 0); for (let i = 0; i < Math.max(x.length, y.length); i++) { const d = (x[i] || 0) - (y[i] || 0); if (d) return d < 0 ? -1 : 1; } return 0; }
    async libInstallPlugin(entry, overwrite) {
        const name = Addons.checkName(entry), src = path.join(this.libPath('Recommended', 'Plugins'), name);
        if (!fs.existsSync(src)) throw new HttpErr(404, 'Такого плагина нет в библиотеке.');
        await this.save(this.ensureDir(), name, fs.readFileSync(src), overwrite === true);
        return { ok: true, name };
    }
    // Кладёт запись библиотеки в промежуточную папку — дальше установка идёт тем же путём, что и «с компьютера» (предпросмотр, резерв, откат)
    async libStage(kind, entry, batch) {
        this.kindRoot(kind);
        const K = kind === 'mods' ? 'Mods' : 'Patches', name = String(entry || '');
        if (!name || /[\\/]/.test(name) || name === '..') throw new HttpErr(400, 'Неверное имя.');
        const src = path.join(this.libPath('Recommended', K), name);
        if (!fs.existsSync(src)) throw new HttpErr(404, 'Такой записи нет в библиотеке.');
        const sd = this.stageDir(batch);
        fs.rmSync(sd, { recursive: true, force: true });
        const isDir = fs.statSync(src).isDirectory();
        // мод — файл или папка целиком; патч-папка: её содержимое повторяет структуру сервера, поэтому имя самой папки не нужно
        const dst = (K === 'Patches' && isDir) ? sd : path.join(sd, name);
        fs.mkdirSync(path.dirname(dst), { recursive: true });
        fs.cpSync(src, dst, { recursive: true });
        return { ok: true };
    }

    async handle(req, res) {
        const json = (c, o) => { res.writeHead(c, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' }); res.end(JSON.stringify(o)); };
        try {
            const u = new URL(req.url, 'http://localhost'), op = u.pathname.slice('/api/addons/'.length);
            if (req.method === 'GET') {
                if (op === 'plugins') return json(200, await this.list());
                if (op === 'mods') return json(200, await this.listMods());
                if (op === 'library') return json(200, this.libList(u.searchParams.get('kind')));
                if (op === 'history') return json(200, { ok: true, items: this.history(u.searchParams.get('kind') === 'mods' ? 'mods' : 'patches'), busy: !!this.serverBusy() });
                throw new HttpErr(404, 'Неизвестная операция.');
            }
            if (req.method !== 'POST') throw new HttpErr(405, 'Метод не поддерживается.');
            if (req.headers['x-panel'] !== '1') throw new HttpErr(403, 'Forbidden');
            if (op === 'stage') {           // тело запроса — сам файл; путь внутри установки передаётся в rel
                this.kindRoot(u.searchParams.get('kind'));
                await this.stagePut(u.searchParams.get('batch'), u.searchParams.get('rel'), req);
                return json(200, { ok: true });
            }
            if (op === 'upload') {          // тело запроса — сам файл
                const name = Addons.checkName(u.searchParams.get('name')), dir = this.ensureDir();
                const ch = []; let n = 0;
                await new Promise((resolve, reject) => {
                    req.on('data', c => { n += c.length; if (n > MAX_PLUGIN) { reject(new HttpErr(413, 'Файл больше 2 МБ — это не плагин.')); req.destroy(); } else ch.push(c); });
                    req.on('end', resolve); req.on('error', reject);
                });
                await this.save(dir, name, Buffer.concat(ch), u.searchParams.get('overwrite') === '1');
                return json(200, { ok: true, name });
            }
            const body = await new Promise((resolve, reject) => {
                let n = 0; const ch = [];
                req.on('data', c => { n += c.length; if (n > 64 * 1024) { reject(new HttpErr(413, 'Слишком большой запрос.')); req.destroy(); } else ch.push(c); });
                req.on('end', () => { try { resolve(JSON.parse(Buffer.concat(ch).toString('utf8') || '{}')); } catch (e) { reject(new HttpErr(400, 'Некорректный запрос.')); } });
                req.on('error', reject);
            });
            if (op === 'plan') {
                const p = await this.plan(body.kind, body.batch, body.strip ? 1 : 0);
                const rows = p.items.slice(0, 300).map(i => ({ rel: i.rel, size: i.size, exists: i.exists, blocked: i.blocked }));
                return json(200, { ok: true, total: p.items.length, replace: p.items.filter(i => i.exists).length, blocked: p.items.filter(i => i.blocked).length, size: p.items.reduce((a, i) => a + i.size, 0), items: rows, base: p.base });
            }
            if (op === 'libplugin') return json(200, await this.libInstallPlugin(body.entry, body.overwrite === true));
            if (op === 'libstage') return json(200, await this.libStage(body.kind, body.entry, body.batch));
            if (op === 'apply') return json(200, await this.apply(body.kind, body.batch, body.strip ? 1 : 0, body.name));
            if (op === 'cancel') { fs.rmSync(this.stageDir(body.batch), { recursive: true, force: true }); return json(200, { ok: true }); }
            if (op === 'rollback') return json(200, await this.rollback(String(body.id || '')));
            if (op === 'modtoggle' || op === 'modremove') {
                const root = this.kindRoot('mods'), name = String(body.name || '');
                if (!name || /[\/]/.test(name) || name === '.' || name === '..') throw new HttpErr(400, 'Неверное имя.');
                if (this.serverBusy()) throw new HttpErr(409, 'Остановите сервер: файлы запущенного сервера изменить нельзя.');
                const f = path.join(root, name);
                if (!fs.existsSync(f)) throw new HttpErr(404, 'Файл не найден.');
                if (op === 'modremove') { await fsp.rm(f, { recursive: true, force: true }); return json(200, { ok: true }); }
                if (fs.statSync(f).isDirectory()) throw new HttpErr(400, 'Папки выключать нельзя — только удалять.');
                const to = /\.off$/i.test(name) ? f.slice(0, -4) : f + '.off';
                if (fs.existsSync(to)) throw new HttpErr(409, 'Файл с таким именем уже есть.');
                await fsp.rename(f, to); return json(200, { ok: true });
            }
            if (op === 'url') {
                let url; try { url = new URL(String(body.url || '').trim()); } catch (e) { throw new HttpErr(400, 'Некорректная ссылка.'); }
                if (url.protocol !== 'https:') throw new HttpErr(400, 'Нужна ссылка https://…');
                const name = Addons.checkName(decodeURIComponent(path.basename(url.pathname)));
                const dir = this.ensureDir();
                let r;
                try { r = await fetch(url, { signal: AbortSignal.timeout(15000), redirect: 'follow', headers: { 'User-Agent': 'RustWebPanel' } }); } catch (e) { throw new HttpErr(502, 'Не удалось скачать: ' + (e.cause && e.cause.code || e.message)); }
                if (!r.ok) throw new HttpErr(502, 'Сайт ответил ошибкой ' + r.status + '.');
                const buf = Buffer.from(await r.arrayBuffer());
                if (buf.length > MAX_PLUGIN) throw new HttpErr(413, 'Файл больше 2 МБ — это не плагин.');
                await this.save(dir, name, buf, body.overwrite === true);
                return json(200, { ok: true, name });
            }
            const file = Addons.checkName(String(body.file || '').replace(/\.off$/i, '')), dir = this.ensureDir();
            const on = path.join(dir, file), off = on + '.off';
            if (op === 'toggle') {
                if (fs.existsSync(on)) await fsp.rename(on, off);
                else if (fs.existsSync(off)) await fsp.rename(off, on);
                else throw new HttpErr(404, 'Файл плагина не найден.');
                return json(200, { ok: true, enabled: fs.existsSync(on) });
            }
            if (op === 'remove') {
                if (!fs.existsSync(on) && !fs.existsSync(off)) throw new HttpErr(404, 'Файл плагина не найден.');
                await fsp.rm(on, { force: true }); await fsp.rm(off, { force: true });
                return json(200, { ok: true });
            }
            throw new HttpErr(404, 'Неизвестная операция.');
        } catch (e) {
            if (res.headersSent) { res.destroy(); return; }
            const err = e instanceof HttpErr ? e : new HttpErr(500, 'Ошибка: ' + (e && e.message));
            json(err.code, { ok: false, error: err.message });
        }
    }
}

module.exports = { Addons };
