'use strict';
// Бэкапы: папка сервера целиком -> один .zip (ZIP64, без ограничения 4 ГБ). Восстановление — полная или частичная замена файлов.
// Хранилище — просто папка с файлами backup-<id>.zip: вся информация о бэкапе лежит в комментарии архива,
// поэтому список можно пересобрать из папки в любой момент, а архивы можно копировать и переносить как обычные файлы.
// Одновременно выполняется одна операция (создание / восстановление / удаление).
const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const crypto = require('crypto');
const { writeZip, ZipReader, readComment, safeParts } = require('./zip');
const U = require('./util');
const { tr, setLang } = require('./i18n');

const isWin = process.platform === 'win32';
const PREFIX = 'backup-';
const STAGE = '.panel-restore-';
const DEFAULTS = { dir: 'backups', keepLast: 5, keepDaily: null, keepWeekly: null, keepMonthly: null, exclude: '', exact: false };
const SRC = ['manual', 'schedule', 'pre', 'update'];

class HttpErr extends Error { constructor(code, msg) { super(msg); this.code = code; } }

const same = (a, b) => isWin ? String(a).toLowerCase() === String(b).toLowerCase() : a === b;
const norm = (p) => path.resolve(p);
function inside(child, parent) {
    const c = norm(child), p = norm(parent);
    const rel = path.relative(isWin ? p.toLowerCase() : p, isWin ? c.toLowerCase() : c);
    return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}
const wait = (ms) => new Promise(r => setTimeout(r, ms));
const stamp = (d) => { const p = (n) => String(n).padStart(2, '0'); return d.getFullYear() + p(d.getMonth() + 1) + p(d.getDate()) + '-' + p(d.getHours()) + p(d.getMinutes()) + p(d.getSeconds()); };

function fsMsg(e) {
    switch (e && e.code) {
        case 'ENOSPC': return tr('backups_server.enospc');
        case 'EACCES': case 'EPERM': return tr('backups_server.eacces', { path: e.path || '' });
        case 'EBUSY': return tr('backups_server.ebusy', { path: e.path || '' });
        case 'ENOENT': return tr('backups_server.enoent', { path: e.path || '' });
    }
    return e && e.message ? e.message : String(e);
}

// маски исключений: «oxide/logs», «*.log», «oxide/data/*.db»
function compileExclude(text) {
    const rules = String(text || '').split('\n').map(s => s.trim().replace(/\\/g, '/').replace(/^\/+|\/+$/g, '')).filter(Boolean).map(p => {
        const wild = /[*?]/.test(p), slash = p.includes('/');
        const re = wild ? new RegExp('^' + p.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '[^/]*').replace(/\?/g, '[^/]') + '$', isWin ? 'i' : '') : null;
        return { p: isWin ? p.toLowerCase() : p, wild, slash, re };
    });
    return (rel) => {
        const r = isWin ? rel.toLowerCase() : rel;
        const base = r.slice(r.lastIndexOf('/') + 1);
        for (const x of rules) {
            if (x.wild) { if (x.re.test(x.slash ? r : base) || (x.slash && x.re.test(r))) return true; }
            else if (r === x.p || r.startsWith(x.p + '/') || (!x.slash && base === x.p)) return true;
        }
        return false;
    };
}

// область бэкапа: список путей внутри папки сервера; '/' = файлы прямо в корне папки сервера
function cleanInclude(list) {
    if (!Array.isArray(list)) return null;
    const out = [];
    for (const x of list.slice(0, 200)) {
        let t = String(x || '').trim().replace(/\\/g, '/');
        if (t === '/') { out.push('/'); continue; }
        const parts = safeParts(t);
        if (!parts || !parts.length) continue;
        const r = parts.join('/');
        if (!out.includes(r)) out.push(r);
    }
    return out.length ? out : null;
}
const incMatch = (rel, inc) => inc.some(i => i === '/' ? !rel.includes('/') : (rel === i || rel.startsWith(i + '/')));
// для обхода: папку нужно открыть, если она внутри области или является предком одного из путей области
const incWalk = (rel, inc) => incMatch(rel, inc) || inc.some(i => i !== '/' && i.startsWith(rel + '/'));

class BackupManager {
    // opts: { db (PanelDb: настройки и журнал), root (папка панели), cfg, proc, rcon }
    constructor(opts) {
        this.db = opts.db; this.root = opts.root; this.cfg = opts.cfg; this.proc = opts.proc; this.rcon = opts.rcon;
        this.settings = Object.assign({}, DEFAULTS);
        this.jobs = [];
        this.cur = null;               // выполняющаяся операция
        this.cache = new Map();        // имя файла -> { mtime, size, meta }
        this._load();
    }

    // ---- настройки и история ----
    _load() {
        try {
            const st = this.db.getSetting('backups', null);
            if (st) this.settings = this._cleanSettings(Object.assign({}, DEFAULTS, st));
            this.jobs = this.db.loadBackupJobs().slice(-50);
        } catch (e) { U.log(tr('backups_server.logRead', { msg: e.message })); }
        for (const j of this.jobs) if (j.st === 'run') { j.st = 'err'; j.result = tr('backups_server.interrupted'); }
    }
    _flush() {
        try {
            this.db.tx(() => { this.db.setSetting('backups', this.settings); this.db.saveBackupJobs(this.jobs.slice(-50)); });
        } catch (e) { U.log(tr('backups_server.logSave', { msg: e.message })); }
    }
    _cleanSettings(s) {
        const n = (v) => { v = parseInt(v, 10); return v >= 1 && v <= 9999 ? v : null; };
        const dir = String(s.dir || '').trim();
        return {
            dir: dir || DEFAULTS.dir, keepLast: n(s.keepLast), keepDaily: n(s.keepDaily), keepWeekly: n(s.keepWeekly), keepMonthly: n(s.keepMonthly),
            exclude: String(s.exclude || '').split('\n').map(x => x.trim()).filter(Boolean).slice(0, 200).join('\n').slice(0, 8000), exact: !!s.exact
        };
    }
    setSettings(body) {
        if (this.cur) throw new HttpErr(409, tr('backups_server.m01'));
        const s = this._cleanSettings(Object.assign({}, this.settings, body || {}));
        const sd = this.serverDir(true);
        const st = this.storeDir(s);
        if (sd && inside(st, sd)) throw new HttpErr(400, tr('backups_server.m02'));
        if (sd && inside(sd, st)) throw new HttpErr(400, tr('backups_server.m03'));
        this.settings = s;
        this._flush();
        return s;
    }
    serverDir(soft) {
        const d = this.cfg.data.server.dir;
        if (!d || !String(d).trim()) { if (soft) return null; throw new HttpErr(400, tr('backups_server.m04')); }
        return norm(d);
    }
    storeDir(s) { return path.resolve(this.root, (s || this.settings).dir); }
    _addJob(type, src, st, result, who) {
        const j = { id: crypto.randomBytes(4).toString('hex'), when: Date.now(), type, src, st, result: result || '', who: who || (src === 'schedule' ? 'schedule' : 'you') };
        this.jobs.push(j); if (this.jobs.length > 50) this.jobs.shift();
        this._flush();
        return j;
    }
    _finish(j, st, result) { j.st = st; j.result = result; j.end = Date.now(); this._flush(); }

    // ---- список ----
    async list() {
        const dir = this.storeDir();
        let names = [];
        try { names = (await fsp.readdir(dir)).filter(n => n.startsWith(PREFIX) && n.endsWith('.zip')); } catch (e) { if (e.code !== 'ENOENT') throw e; }
        const out = [], seen = new Set();
        for (const n of names) {
            let st;
            try { st = await fsp.stat(path.join(dir, n)); } catch (e) { continue; }
            if (!st.isFile()) continue;
            seen.add(n);
            let c = this.cache.get(n);
            if (!c || c.mtime !== st.mtimeMs || c.size !== st.size) {
                let meta = null;
                try { meta = JSON.parse(await readComment(path.join(dir, n))); } catch (e) { /* чужой или повреждённый файл */ }
                if (!meta || meta.app !== 'rust-webpanel' || !meta.id) { this.cache.set(n, { mtime: st.mtimeMs, size: st.size, meta: null }); continue; }
                c = { mtime: st.mtimeMs, size: st.size, meta };
                this.cache.set(n, c);
            }
            if (!c.meta) continue;
            const m = c.meta;
            out.push({ id: m.id, created: m.created, size: st.size, source: SRC.includes(m.source) ? m.source : 'manual', note: m.note || '', files: m.files || 0, bytes: m.bytes || 0, file: n, partial: !!m.skipped, scope: Array.isArray(m.scope) ? m.scope : null });
        }
        for (const k of this.cache.keys()) if (!seen.has(k)) this.cache.delete(k);
        out.sort((a, b) => b.created - a.created);
        return out;
    }
    async _find(id) {
        if (!/^[0-9a-f]{8}$/.test(String(id))) throw new HttpErr(400, tr('backups_server.m05'));
        const b = (await this.list()).find(x => x.id === id);
        if (!b) throw new HttpErr(404, tr('backups_server.m06'));
        b.path = path.join(this.storeDir(), b.file);
        return b;
    }

    // какие бэкапы лишние по сроку хранения
    prune(list) {
        const s = this.settings;
        if (!s.keepLast && !s.keepDaily && !s.keepWeekly && !s.keepMonthly) return [];
        const keep = new Set();
        const sorted = list.slice().sort((a, b) => b.created - a.created);
        if (s.keepLast) sorted.slice(0, s.keepLast).forEach(b => keep.add(b.id));
        const bucket = (n, key) => {
            if (!n) return;
            const seen = new Set();
            for (const b of sorted) { const k = key(new Date(b.created)); if (seen.has(k)) continue; if (seen.size >= n) break; seen.add(k); keep.add(b.id); }
        };
        const p = (n) => String(n).padStart(2, '0');
        bucket(s.keepDaily, d => d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate()));
        bucket(s.keepWeekly, d => { const t = new Date(d.getFullYear(), d.getMonth(), d.getDate()); t.setDate(t.getDate() - ((t.getDay() + 6) % 7)); return t.getFullYear() + '-' + p(t.getMonth() + 1) + '-' + p(t.getDate()); });
        bucket(s.keepMonthly, d => d.getFullYear() + '-' + p(d.getMonth() + 1));
        return sorted.filter(b => !keep.has(b.id));
    }

    async state() {
        const backups = await this.list();
        return {
            ok: true, now: Date.now(), settings: this.settings, backups, prune: this.prune(backups).map(b => b.id), jobs: this.jobs.slice(-50),
            serverRunning: this.proc.state !== 'stopped', busy: this.cur ? { type: this.cur.type, started: this.cur.started, text: this.cur.text } : null,
            storeDir: this.storeDir(), perms: !isWin
        };
    }

    // ---- обход папки сервера ----
    async _walk(sd, onFile, skipFn) {
        const store = this.storeDir();
        const panel = this.root;
        const skipped = [];
        const rec = async (abs, rel) => {
            let ents;
            try { ents = await fsp.readdir(abs, { withFileTypes: true }); } catch (e) { skipped.push(rel || '.'); return; }
            for (const e of ents) {
                const r = rel ? rel + '/' + e.name : e.name, a = path.join(abs, e.name);
                if (e.name.startsWith(STAGE)) continue;
                if (e.isSymbolicLink()) continue;                                  // ссылки не копируем и не разворачиваем
                if (inside(a, store) || inside(a, panel)) continue;                // хранилище и сама панель — не часть сервера
                if (skipFn && skipFn(r, e.isDirectory())) continue;
                if (e.isDirectory()) { await onFile({ rel: r, abs: a, dir: true }); await rec(a, r); }
                else if (e.isFile()) await onFile({ rel: r, abs: a, dir: false });
            }
        };
        await rec(sd, '');
        return skipped;
    }

    // ---- создание ----
    // o: { src: 'manual'|'schedule'|'pre', note, force, save (по умолчанию true), wait (ждать освобождения), log(text) }
    async create(o) {
        o = o || {};
        const src = SRC.includes(o.src) ? o.src : 'manual';
        const sd = this.serverDir();
        if (!fs.existsSync(sd) || !fs.statSync(sd).isDirectory()) throw new HttpErr(400, tr('backups_server.noServerDir', { dir: sd }));
        const store = this.storeDir();
        if (inside(store, sd)) throw new HttpErr(400, tr('backups_server.m07'));
        const running = this.proc.state !== 'stopped';
        if (running && !o.force && src === 'manual') throw new HttpErr(409, tr('backups_server.m08'));
        // обновление сервера держит замок само и делает бэкап «изнутри» — тогда второй замок не берём
        const held = !!(o.internal && this.cur && this.cur.type === 'update');
        if (!held) await this._lock('create', o.wait);
        const j = this._addJob('create', src, 'run', tr('backups_server.m28'));
        const say = (t) => { this.cur.text = t; j.result = t; if (o.log) o.log(t); };
        try {
            const r = await this._create(sd, store, src, String(o.note || '').slice(0, 64), o.save !== false, say, o.extraExclude, cleanInclude(o.include));
            this._finish(j, 'ok', tr('backups_server.created', { id: r.id, size: fmtSize(r.size), skipped: r.skipped.length ? tr('backups_server.createdSkipped', { n: r.skipped.length }) : '' }));
            if (o.log) o.log(j.result);
            await this._autoPrune(src === 'pre' || src === 'update' ? r.id : null);
            return r;
        } catch (e) {
            const m = e instanceof HttpErr ? e.message : fsMsg(e);
            this._finish(j, 'err', m);
            throw e instanceof HttpErr ? e : new HttpErr(500, m);
        } finally { if (!held) this.cur = null; }
    }
    async _create(sd, store, src, note, save, say, extraExclude, include) {
        if (save && this.proc.state === 'running' && this.rcon && this.rcon.isOpen) {
            say(tr('backups_server.m15'));
            try { await this.rcon.command('server.save', 30000); await wait(1500); } catch (e) { /* бэкап всё равно делаем */ }
        }
        await fsp.mkdir(store, { recursive: true });
        // место: нужно примерно столько же, сколько занимает папка сервера (сжатие обычно даёт запас)
        say(tr('backups_server.m16'));
        const exclude0 = compileExclude(this.settings.exclude + (extraExclude && extraExclude.length ? '\n' + extraExclude.join('\n') : ''));
        const exclude = include ? (rel, isDir) => exclude0(rel) || (isDir ? !incWalk(rel, include) : !incMatch(rel, include)) : exclude0;
        const list = [];
        const unreadable = await this._walk(sd, async (f) => {
            let st;
            try { st = await fsp.stat(f.abs); } catch (e) { return; }
            list.push({ rel: f.rel, abs: f.abs, dir: f.dir, size: st.size, mtime: st.mtimeMs, mode: isWin ? null : st.mode & 0o777 });
        }, exclude);
        const total = list.reduce((s, x) => s + (x.dir ? 0 : x.size), 0);
        const id = crypto.randomBytes(4).toString('hex');
        const created = Date.now();
        const name = PREFIX + stamp(new Date(created)) + '-' + id + '.zip';
        const tmp = path.join(store, name + '.part');
        say(tr('backups_server.copy0', { total: fmtSize(total) }));
        let r;
        try {
            r = await writeZip(tmp, list, {
                level: 5, onProgress: (p) => say(tr('backups_server.copyProg', { done: fmtSize(p.bytes), total: fmtSize(total), files: p.files })),
                comment: (info) => JSON.stringify({ app: 'rust-webpanel', v: 1, id, created, source: src, note, scope: include || undefined, files: info.files, bytes: info.bytes, skipped: info.skipped.length + unreadable.length || undefined })
            });
            await fsp.rename(tmp, path.join(store, name));
        } catch (e) { await fsp.rm(tmp, { force: true }).catch(() => {}); throw e; }
        this.cache.clear();
        return { id, size: r.size, files: r.files, skipped: r.skipped.concat(unreadable) };
    }
    async _autoPrune(protectId) {
        try {
            const list = await this.list();
            for (const b of this.prune(list)) { if (b.id === protectId) continue; await fsp.rm(path.join(this.storeDir(), b.file), { force: true }); }
            this.cache.clear();
        } catch (e) { U.log(tr('backups_server.logPrune', { msg: e.message })); }
    }

    // ---- удаление и очистка ----
    async remove(id) {
        const b = await this._find(id);
        await this._lock('delete');
        const j = this._addJob('delete', 'manual', 'run', tr('backups_server.deleting', { id }));
        try { await fsp.rm(b.path, { force: true }); this.cache.clear(); this._finish(j, 'ok', tr('backups_server.deleted', { id })); }
        catch (e) { this._finish(j, 'err', fsMsg(e)); throw new HttpErr(500, fsMsg(e)); }
        finally { this.cur = null; }
    }
    async clean() {
        await this._lock('clean');
        const j = this._addJob('clean', 'manual', 'run', tr('backups_server.m29'));
        try {
            const old = this.prune(await this.list());
            for (const b of old) await fsp.rm(path.join(this.storeDir(), b.file), { force: true });
            this.cache.clear();
            this._finish(j, 'ok', old.length ? tr('backups_server.cleaned', { n: old.length }) : tr('backups_server.nothingClean'));
            return old.length;
        } catch (e) { this._finish(j, 'err', fsMsg(e)); throw new HttpErr(500, fsMsg(e)); }
        finally { this.cur = null; }
    }

    // замок для других модулей (обновление сервера): пока он взят, бэкапы и восстановление не стартуют
    async lock(type, waitMs) { await this._lock(type, waitMs); }
    unlock() { this.cur = null; }
    async _lock(type, waitMs) {
        const until = Date.now() + (waitMs ? 6 * 3600e3 : 0);
        while (this.cur) {
            if (Date.now() >= until) throw new HttpErr(409, tr('backups_server.busyOp', { op: this.cur.type in { create: 1, restore: 1, delete: 1, clean: 1, update: 1 } ? tr('backups_server.op.' + this.cur.type) : this.cur.type }));
            await wait(1000);
        }
        this.cur = { type, started: Date.now(), text: '' };
    }

    // ---- просмотр содержимого ----
    async _open(b) {
        const z = await ZipReader.open(b.path);
        return z;
    }
    async ls(id, sub) {
        const b = await this._find(id);
        const parts = sub ? safeParts(sub) : [];
        if (!parts) throw new HttpErr(400, tr('backups_server.m09'));
        const pre = parts.length ? parts.join('/') + '/' : '';
        const z = await this._open(b);
        try {
            const items = new Map();
            for (const e of z.entries) {
                const name = e.name.replace(/\\/g, '/');
                if (!name.startsWith(pre) || name === pre) continue;
                const rest = name.slice(pre.length).replace(/\/$/, '');
                const i = rest.indexOf('/');
                const n = i < 0 ? rest : rest.slice(0, i);
                if (!n) continue;
                let it = items.get(n);
                if (!it) { it = { n, d: i >= 0 || e.isDir, s: 0, m: e.mtime, p: e.mode === null ? '' : modeStr(e.mode, i >= 0 || e.isDir) }; items.set(n, it); }
                if (i < 0 && !e.isDir) { it.s = e.usize; it.m = e.mtime; if (e.mode !== null) it.p = modeStr(e.mode, false); }
                else { it.d = true; it.s += e.usize; if (i >= 0 && e.mtime > it.m) it.m = e.mtime; }
            }
            return [...items.values()];
        } finally { await z.close(); }
    }

    // папки сервера для выбора области бэкапа (два уровня)
    async tree() {
        const sd = this.serverDir(), store = this.storeDir();
        const lsDirs = async (abs, rel) => {
            let ents; try { ents = await fsp.readdir(abs, { withFileTypes: true }); } catch (e) { return []; }
            const out = [];
            for (const e of ents) {
                const a = path.join(abs, e.name);
                if (!e.isDirectory() || e.isSymbolicLink() || e.name.startsWith(STAGE) || inside(a, store) || inside(a, this.root)) continue;
                out.push({ path: rel ? rel + '/' + e.name : e.name, name: e.name });
            }
            return out.sort((x, y) => x.name.localeCompare(y.name));
        };
        const top = await lsDirs(sd, '');
        for (const t of top) t.children = await lsDirs(path.join(sd, t.name), t.path);
        let rootFiles = 0;
        try { rootFiles = (await fsp.readdir(sd, { withFileTypes: true })).filter(e => e.isFile()).length; } catch (e) { /* */ }
        return { dirs: top, rootFiles };
    }

    // сравнение содержимого бэкапа с текущей папкой сервера
    async compare(id) {
        const b = await this._find(id);
        const sd = this.serverDir();
        const exclude0 = compileExclude(this.settings.exclude);
        const inc = b.scope;
        const exclude = inc ? (rel, isDir) => exclude0(rel) || (isDir ? !incWalk(rel, inc) : !incMatch(rel, inc)) : exclude0;
        const z = await this._open(b);
        try {
            const inZip = new Map();
            for (const e of z.entries) if (!e.isDir) { const p = safeParts(e.name); if (p) inZip.set(p.join('/'), e); }
            const rows = [];
            const cur = new Set();
            await this._walk(sd, async (f) => {
                if (f.dir) return;
                cur.add(f.rel);
                const e = inZip.get(f.rel);
                let st; try { st = await fsp.stat(f.abs); } catch (err) { return; }
                if (!e) rows.push(['ad', f.rel, null, st.size]);
                else if (e.usize !== st.size || Math.abs(e.mtime - st.mtimeMs) > 2500) rows.push(['ch', f.rel, e.usize, st.size]);
            }, exclude);
            for (const [rel, e] of inZip) if (!cur.has(rel) && !this._skipPath(rel, sd)) rows.push(['rm', rel, e.usize, null]);
            const total = rows.length;
            rows.sort((a, c) => a[1].localeCompare(c[1]));
            return { rows: rows.slice(0, 2000), total };
        } finally { await z.close(); }
    }
    _skipPath(rel, sd) {
        const abs = path.join(sd, ...rel.split('/'));
        return inside(abs, this.storeDir()) || inside(abs, this.root);
    }

    // ---- восстановление ----
    // o: { id, sub, mode: 'merge'|'exact', safe, dry, src, log }
    _scope(sub) {
        const parts = sub ? safeParts(sub) : [];
        if (!parts) throw new HttpErr(400, tr('backups_server.m09'));
        return parts.join('/');
    }
    async _plan(b, sd, scope, mode) {
        const z = await this._open(b);
        const files = [], dirs = [], names = new Set();
        let skippedLinks = 0, bad = 0;
        const inScope = (rel) => !scope || rel === scope || rel.startsWith(scope + '/');
        for (const e of z.entries) {
            const p = safeParts(e.name);
            if (!p || !p.length) { if (!p) bad++; continue; }
            const rel = p.join('/');
            if (!inScope(rel) || rel.split('/').some(x => x.startsWith(STAGE))) continue;
            if (e.isLink) { skippedLinks++; continue; }
            const abs = path.join(sd, ...p);
            if (inside(abs, this.storeDir()) || inside(abs, this.root)) continue;      // панель и хранилище не трогаем
            if (e.isDir) { dirs.push({ rel, abs, e }); continue; }
            files.push({ rel, abs, e });
            names.add(rel);
        }
        if (!files.length && !dirs.length) { await z.close(); throw new HttpErr(404, scope ? tr('backups_server.noScope', { scope }) : tr('backups_server.empty')); }
        return { z, files, dirs, names, skippedLinks, bad };
    }
    async _extras(sd, scope, names, dirNames, inc) {
        // файлы в области восстановления, которых нет в бэкапе (будут удалены в режиме «точная копия»)
        const exclude = compileExclude(this.settings.exclude);
        const extra = [];
        const root = scope ? path.join(sd, ...scope.split('/')) : sd;
        const st = await fsp.lstat(root).catch(() => null);
        if (!st) return extra;
        if (st.isFile()) { if (!names.has(scope)) extra.push({ rel: scope, abs: root, dir: false }); return extra; }
        const pre = scope ? scope + '/' : '';
        const sub = scope ? scope : '';
        const walkRoot = async () => {
            const store = this.storeDir();
            const rec = async (abs, rel) => {
                let ents; try { ents = await fsp.readdir(abs, { withFileTypes: true }); } catch (e) { return; }
                for (const e of ents) {
                    const r = rel ? rel + '/' + e.name : e.name, a = path.join(abs, e.name);
                    if (e.name.startsWith(STAGE) || inside(a, store) || inside(a, this.root) || exclude(r)) continue;
                    if (e.isSymbolicLink()) continue;
                    if (e.isDirectory()) { await rec(a, r); if (!dirNames.has(r)) extra.push({ rel: r, abs: a, dir: true }); }
                    else if (e.isFile() && !names.has(r)) extra.push({ rel: r, abs: a, dir: false });
                }
            };
            await rec(root, sub);
        };
        await walkRoot();
        if (inc) return extra.filter(x => incMatch(x.rel, inc));   // частичный бэкап: за пределами его области ничего не удаляем
        return extra;
    }
    async restorePreview(o) {
        const b = await this._find(o.id);
        const sd = this.serverDir();
        const scope = this._scope(o.sub);
        const mode = o.mode === 'exact' ? 'exact' : 'merge';
        const plan = await this._plan(b, sd, scope, mode);
        try {
            let write = 0, bytes = 0, same_ = 0;
            for (const f of plan.files) {
                const st = await fsp.stat(f.abs).catch(() => null);
                if (st && st.isFile() && st.size === f.e.usize && Math.abs(st.mtimeMs - f.e.mtime) <= 2500) { same_++; continue; }
                write++; bytes += f.e.usize;
            }
            let del = 0;
            if (mode === 'exact') {
                const extra = await this._extras(sd, scope, plan.names, new Set(plan.dirs.map(d => d.rel)), b.scope);
                del = extra.filter(x => !x.dir).length;
            }
            return { ok: true, write, bytes, del, same: same_, links: plan.skippedLinks };
        } finally { await plan.z.close(); }
    }

    async restore(o) {
        o = o || {};
        const b = await this._find(o.id);
        const sd = this.serverDir();
        const scope = this._scope(o.sub);
        const mode = o.mode === 'exact' ? 'exact' : 'merge';
        if (!fs.existsSync(sd)) { await fsp.mkdir(sd, { recursive: true }); }
        await this._lock('restore');
        const label = tr('backups_server.restoreLabel', { id: b.id, scope: scope ? ' (' + scope + ')' : '', mode: tr(mode === 'exact' ? 'backups_server.modeExact' : 'backups_server.modeMerge') });
        const j = this._addJob('restore', o.src || 'manual', 'run', label + '…');
        const say = (t) => { this.cur.text = t; j.result = t; if (o.log) o.log(t); };
        const wasRunning = this.proc.state !== 'stopped';
        let stage = null, phase = tr('backups_server.phase.prep'), moved = 0;
        // от текущего состояния «pre»-бэкап создаёт отдельная операция: освобождаем замок на время
        try {
            if (o.safe) {
                this.cur = null;
                try { phase = tr('backups_server.m22'); await this.create({ src: 'pre', note: tr('backups_server.noteBefore', { id: b.id }), force: true, save: true, wait: true }); }
                finally { await this._lock('restore', true); }
                this.cur.text = '';
            }
            phase = tr('backups_server.m23');
            say(tr('backups_server.m17'));
            const plan = await this._plan(b, sd, scope, mode);
            try {
                // 1) распаковка во временную папку внутри папки сервера (тот же диск): испорченный архив сервер не затронет
                phase = tr('backups_server.m24');
                stage = path.join(sd, STAGE + b.id);
                await fsp.rm(stage, { recursive: true, force: true });
                await fsp.mkdir(stage, { recursive: true });
                const total = plan.files.reduce((s, f) => s + f.e.usize, 0);
                let done = 0;
                for (const f of plan.files) {
                    const dst = path.join(stage, ...f.rel.split('/'));
                    await fsp.mkdir(path.dirname(dst), { recursive: true });
                    await plan.z.extract(f.e, dst);
                    if (f.e.mtime) { const t = new Date(f.e.mtime); await fsp.utimes(dst, t, t).catch(() => {}); }
                    if (!isWin && f.e.mode !== null) await fsp.chmod(dst, f.e.mode || 0o644).catch(() => {});
                    done += f.e.usize;
                    if (this.cur) say(tr('backups_server.unpacking', { done: fmtSize(done), total: fmtSize(total) }));
                }
                // 2) остановка сервера
                if (wasRunning) {
                    phase = tr('backups_server.m25');
                    say(tr('backups_server.m18'));
                    await this.proc.stop({ save: false });
                    if (this.proc.state !== 'stopped') throw new Error(tr('backups_server.m21'));
                }
                // 3) замена файлов
                phase = tr('backups_server.m26');
                say(tr('backups_server.m19'));
                for (const d of plan.dirs) await fsp.mkdir(d.abs, { recursive: true });
                for (const f of plan.files) {
                    await fsp.mkdir(path.dirname(f.abs), { recursive: true });
                    const src = path.join(stage, ...f.rel.split('/'));
                    const cur = await fsp.lstat(f.abs).catch(() => null);
                    if (cur && cur.isDirectory()) await fsp.rm(f.abs, { recursive: true, force: true });
                    await this._replace(src, f.abs);
                    moved++;
                }
                let deleted = 0;
                if (mode === 'exact') {
                    phase = tr('backups_server.m27');
                    say(tr('backups_server.m20'));
                    const extra = await this._extras(sd, scope, plan.names, new Set(plan.dirs.map(d => d.rel)), b.scope);
                    for (const x of extra.filter(x => !x.dir)) { await fsp.rm(x.abs, { force: true }); deleted++; }
                    for (const x of extra.filter(x => x.dir)) await fsp.rmdir(x.abs).catch(() => {});
                }
                try { if (this.onRestored && this.onRestored({ files: plan.files.map(f => f.rel) })) say(tr('backups_server.launchImported')); } catch (e) { /* не критично */ }
                this._finish(j, 'ok', tr('backups_server.restored', { label, moved, deleted: mode === 'exact' ? tr('backups_server.restoredDel', { n: deleted }) : '' }));
            } finally { await plan.z.close(); }
        } catch (e) {
            const m = (e instanceof HttpErr ? e.message : fsMsg(e));
            this._finish(j, 'err', tr('backups_server.phaseErr', { phase, msg: m, moved: moved ? tr('backups_server.phaseErrMoved', { n: moved }) : '' }));
            if (o.log) o.log(j.result);
            await this._cleanup(stage);
            await this._restartIf(wasRunning, j);
            throw new HttpErr(500, j.result);
        }
        await this._cleanup(stage);
        const err = await this._restartIf(wasRunning, j);
        this.cur = null;
        if (err) throw new HttpErr(500, j.result);
        return { ok: true, result: j.result };
    }
    async _replace(src, dst) {
        try { await fsp.rename(src, dst); }
        catch (e) {
            if (e.code === 'EXDEV') { await fsp.copyFile(src, dst); await fsp.rm(src, { force: true }); return; }
            if (isWin && (e.code === 'EPERM' || e.code === 'EEXIST')) { await fsp.rm(dst, { force: true }); await fsp.rename(src, dst); return; }
            throw e;
        }
    }
    async _cleanup(stage) { if (stage) await fsp.rm(stage, { recursive: true, force: true }).catch(() => {}); }
    async _restartIf(was, j) {
        if (!was || this.proc.state !== 'stopped') { this.cur = null; return null; }
        const r = this.proc.start(true);
        this.cur = null;
        if (!r.ok) { j.result += ' ' + tr('backups_server.startFail', { msg: r.error || '?' }); j.st = 'err'; this._flush(); return r.error || tr('backups_server.errWord'); }
        return null;
    }

    // ---- скачивание ----
    async download(req, res, id) {
        const b = await this._find(id);
        const st = await fsp.stat(b.path);
        res.writeHead(200, {
            'Content-Type': 'application/zip', 'Content-Length': st.size, 'Cache-Control': 'no-store',
            'Content-Disposition': 'attachment; filename="' + b.file + '"'
        });
        const rs = fs.createReadStream(b.path);
        rs.on('error', () => res.destroy());
        res.on('close', () => rs.destroy());
        rs.pipe(res);
    }

    // ---- HTTP ----
    async handle(req, res) {
        setLang(req.headers['x-lang']);
        const json = (c, o) => { res.writeHead(c, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' }); res.end(JSON.stringify(o)); };
        try {
            const u = new URL(req.url, 'http://localhost');
            const op = u.pathname.slice('/api/backups/'.length);
            if (req.method === 'GET') {
                if (op === 'state') return json(200, await this.state());
                if (op === 'tree') return json(200, Object.assign({ ok: true }, await this.tree()));
                if (op === 'ls') return json(200, { ok: true, items: await this.ls(u.searchParams.get('id'), u.searchParams.get('path') || '') });
                if (op === 'compare') return json(200, Object.assign({ ok: true }, await this.compare(u.searchParams.get('id'))));
                if (op === 'download') return await this.download(req, res, u.searchParams.get('id'));
                throw new HttpErr(404, tr('backups_server.m10'));
            }
            if (req.method !== 'POST') throw new HttpErr(405, tr('backups_server.m11'));
            if (req.headers['x-panel'] !== '1') throw new HttpErr(403, 'Forbidden');
            const body = await new Promise((resolve, reject) => {
                let n = 0; const ch = [];
                req.on('data', c => { n += c.length; if (n > 256 * 1024) { reject(new HttpErr(413, tr('backups_server.m12'))); req.destroy(); } else ch.push(c); });
                req.on('end', () => { try { resolve(JSON.parse(Buffer.concat(ch).toString('utf8') || '{}')); } catch (e) { reject(new HttpErr(400, tr('backups_server.m13'))); } });
                req.on('error', reject);
            });
            // долгие операции запускаются в фоне; клиент следит за ходом через /state
            const bg = (p) => { p.catch(e => U.log(tr('backups_server.logGeneric', { msg: String(e && e.message) }))); };
            if (op === 'settings') return json(200, { ok: true, settings: this.setSettings(body.settings) });
            if (op === 'create') {
                if (this.cur) throw new HttpErr(409, tr('backups_server.m01'));
                this.serverDir();
                bg(this.create({ src: 'manual', note: body.note, force: !!body.force, include: body.include }));
                await wait(50);
                return json(200, { ok: true });
            }
            if (op === 'delete') { await this.remove(body.id); return json(200, { ok: true }); }
            if (op === 'clean') return json(200, { ok: true, removed: await this.clean() });
            if (op === 'restore-preview') return json(200, await this.restorePreview(body));
            if (op === 'restore') {
                if (this.cur) throw new HttpErr(409, tr('backups_server.m01'));
                if (body.confirm !== 'RESTORE' && body.confirm !== 'ВОССТАНОВИТЬ') throw new HttpErr(400, tr('backups_server.m14'));
                await this._find(body.id); this._scope(body.sub);
                bg(this.restore({ id: body.id, sub: body.sub, mode: body.mode, safe: !!body.safe }));
                await wait(50);
                return json(200, { ok: true });
            }
            throw new HttpErr(404, tr('backups_server.m10'));
        } catch (e) {
            const err = e instanceof HttpErr ? e : new HttpErr(500, tr('backups_server.error', { msg: String(e && e.message) }));
            if (res.headersSent) { res.destroy(); return; }
            json(err.code, { ok: false, error: err.message });
        }
    }
}

function fmtSize(b) {
    if (b < 1024) return b + ' ' + tr('backups_server.unit.b');
    const u = [tr('backups_server.unit.kb'), tr('backups_server.unit.mb'), tr('backups_server.unit.gb'), tr('backups_server.unit.tb')]; let v = b / 1024, i = 0;
    while (v >= 1024 && i < u.length - 1) { v /= 1024; i++; }
    return new Intl.NumberFormat(tr('backups_server.locale'), { maximumFractionDigits: 1, useGrouping: false }).format(v) + ' ' + u[i];
}
function modeStr(m, dir) {
    let s = dir ? 'd' : '-';
    for (let i = 2; i >= 0; i--) { const b = (m >> (i * 3)) & 7; s += (b & 4 ? 'r' : '-') + (b & 2 ? 'w' : '-') + (b & 1 ? 'x' : '-'); }
    return s.slice(1);
}

module.exports = { BackupManager };
