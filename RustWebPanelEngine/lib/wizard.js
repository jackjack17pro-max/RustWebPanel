'use strict';
// Мастер первоначальной настройки (public/WebMaster.html). Живёт внутри панели: отдельной передачи данных не нужно.
// Что делает: определяет первый запуск, даёт обзор папок и проверку пути, читает параметры из Start.bat,
// собирает строку запуска, записывает настройки панели и запускает установку сервера через Updater (SteamCMD [+ Oxide]).
// Первый запуск = в базе нет отметки «мастер пройден». Если панель обновили поверх рабочей (папка сервера уже задана), отметка ставится сама.
const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const { parse, tokenize, maskArgs } = require('./startbat');
const { tr, setLang } = require('./i18n');

const isWin = process.platform === 'win32';
const EXE = isWin ? 'RustDedicated.exe' : 'RustDedicated';
const NEED_FREE = 12 * 1073741824;     // место под установку: столько же требует Updater

class HttpErr extends Error { constructor(code, msg) { super(msg); this.code = code; } }

const KEY_RE = /^[A-Za-z0-9_.-]{1,80}$/;
const FLAG_RE = /^-{1,2}[A-Za-z0-9_.-]{1,80}$/;

// Кавычки нужны, если в значении пробел, кавычка или оно пустое
const quote = (v) => { v = String(v); return v === '' || /[\s"]/.test(v) ? '"' + v.replace(/"/g, '') + '"' : v; };

// Аргументы -> { params:[{key,value}], flags:[{name,value}] }. «+ключ значение» и «-флаг [значение]»
function splitArgs(args) {
    const params = [], flags = [];
    for (let i = 0; i < args.length; i++) {
        const a = String(args[i]);
        if (a.startsWith('+')) {
            const key = a.slice(1);
            const nx = args[i + 1];
            const isVal = nx !== undefined && !String(nx).startsWith('+') && !/^-[A-Za-z]/.test(String(nx));
            params.push({ key, value: isVal ? String(nx) : '' });
            if (isVal) i++;
        } else if (a.startsWith('-')) {
            const nx = args[i + 1];
            const isVal = nx !== undefined && !String(nx).startsWith('+') && !String(nx).startsWith('-');
            flags.push({ name: a, value: isVal ? String(nx) : '' });
            if (isVal) i++;
        }
    }
    return { params, flags };
}

// Строка запуска из частей. Фиксированные флаги -batchmode и -nographics есть всегда; +rcon.web 1 панель добавляет сама (без него RCON панели не работает).
function buildLine(exe, flags, params) {
    const fl = [], seen = new Set();
    for (const f of [{ name: '-batchmode', value: '' }, { name: '-nographics', value: '' }].concat(flags || [])) {
        const k = f.name.toLowerCase();
        if (seen.has(k)) continue;
        seen.add(k); fl.push(f);
    }
    const ps = (params || []).filter(p => p.key.toLowerCase() !== 'rcon.web');
    ps.push({ key: 'rcon.web', value: '1' });
    // Каждый параметр на своей строке, строки склеены символом ^ (как в Start.bat): так список удобно читать и править в Настройках
    const lines = [quote(exe)];
    for (const f of fl) lines.push(f.name + (f.value !== '' ? ' ' + quote(f.value) : ''));
    for (const p of ps) lines.push('+' + p.key + ' ' + quote(p.value));
    return lines.join(' ^\n');
}

function cleanParams(list) {
    if (!Array.isArray(list)) throw new HttpErr(400, tr('wizard_server.badParamList'));
    const out = [], seen = new Set();
    for (const p of list.slice(0, 300)) {
        const key = String(p && p.key || '').trim().replace(/^\+/, '');
        if (!key) continue;
        if (!KEY_RE.test(key)) throw new HttpErr(400, tr('wizard_server.badParamName', { key }));
        const value = String(p.value === undefined || p.value === null ? '' : p.value);
        if (value.length > 500 || /[\r\n]/.test(value)) throw new HttpErr(400, tr('wizard_server.badParamValue', { key }));
        if (seen.has(key.toLowerCase())) throw new HttpErr(400, tr('wizard_server.dupParam', { key }));
        seen.add(key.toLowerCase());
        out.push({ key, value });
    }
    return out;
}
function cleanFlags(list) {
    if (!Array.isArray(list)) return [];
    const out = [];
    for (const f of list.slice(0, 50)) {
        const name = String(f && f.name || '').trim();
        if (!name) continue;
        if (!FLAG_RE.test(name)) throw new HttpErr(400, tr('wizard_server.badFlag', { name }));
        const value = String(f.value || '');
        if (value.length > 500 || /[\r\n]/.test(value)) throw new HttpErr(400, tr('wizard_server.badFlagValue', { name }));
        out.push({ name, value });
    }
    return out;
}

const nearestExisting = (p) => { let d = p; while (d && !fs.existsSync(d)) { const up = path.dirname(d); if (up === d) return null; d = up; } return d; };
async function freeSpace(p) {
    const d = nearestExisting(p);
    if (!d) return null;
    try { const s = await fsp.statfs(d); return Number(s.bavail) * Number(s.bsize); } catch (e) { return null; }
}
const isRoot = (p) => path.parse(p).root === p;

const hasCarbon = (dir) => { try { return fs.readdirSync(path.join(dir, 'carbon', 'managed')).some(f => /^Carbon.*\.dll$/i.test(f)) || (fs.existsSync(path.join(dir, 'carbon')) && fs.existsSync(path.join(dir, 'winhttp.dll'))); } catch (e) { return false; } };

class Wizard {
    // deps: { db, cfg, updater, proc, root, actions: { setLaunch(m), setPanel(m), setAutoStart(m), setSyncPlugins(m), sysAutostart(on) } }
    constructor(deps) {
        Object.assign(this, deps);
        // панель обновили поверх рабочей установки: мастер не нужен
        if (!this.db.getSetting('wizard', null) && this.cfg.data.server.dir) this.db.setSetting('wizard', { done: true, auto: true, at: Date.now() });
    }
    isDone() { const w = this.db.getSetting('wizard', null); return !!(w && w.done); }

    // по умолчанию — короткий путь на системном диске без пробелов и не латинских символов (папка рядом с панелью часто лежит на рабочем столе)
    defaultDir() { return isWin ? path.join((process.env.SystemDrive || 'C:') + '\\', 'RustServer') : path.join(path.dirname(this.root), 'RustServer'); }

    state() {
        const w = this.db.getSetting('wizard', null) || {};
        const p = this.updater.paths();
        const job = this.updater.job;
        return {
            ok: true, done: this.isDone(), platform: isWin ? 'win' : 'linux', exe: EXE, sep: path.sep,
            defaultDir: this.defaultDir(),
            configured: !!this.cfg.data.server.dir, wizard: { mode: w.mode || null, dir: w.dir || null, oxide: !!w.oxide, framework: w.framework || (w.oxide ? 'oxide' : 'vanilla') },
            installed: !!(p.rustExe && fs.existsSync(p.rustExe)),
            job: job ? { id: job.id, st: job.st, what: job.what } : null,
            serverRunning: this.proc.state !== 'stopped'
        };
    }

    // ---- обзор папок (свой «диалог выбора папки»: браузер не может открыть системный) ----
    async browse(p) {
        p = String(p || '').trim();
        if (!p) {
            const places = [];
            if (isWin) { for (let c = 67; c <= 90; c++) { const d = String.fromCharCode(c) + ':\\'; if (fs.existsSync(d)) places.push({ name: d, path: d }); } }
            else places.push({ name: '/', path: '/' });
            const home = require('os').homedir();
            if (home && fs.existsSync(home)) places.unshift({ name: tr('wizard_server.placeHome'), path: home });
            // рабочий стол: у пользователей с OneDrive он лежит внутри OneDrive и может называться «Рабочий стол»
            const od = process.env.OneDrive || process.env.OneDriveConsumer || '';
            const desk = [od && path.join(od, 'Desktop'), od && path.join(od, 'Рабочий стол'), path.join(home, 'Desktop'), path.join(home, 'Рабочий стол')].filter(Boolean).find(d => { try { return fs.statSync(d).isDirectory(); } catch (e) { return false; } });
            if (desk) places.unshift({ name: tr('wizard_server.placeDesktop'), path: desk });
            const par = path.dirname(this.root);
            places.unshift({ name: tr('wizard_server.placeBeside'), path: par });
            return { path: '', parent: null, dirs: places, places: true };
        }
        const abs = path.resolve(p);
        let ents;
        try { ents = await fsp.readdir(abs, { withFileTypes: true }); }
        catch (e) { throw new HttpErr(400, e.code === 'ENOENT' ? tr('wizard_server.dirNotFound', { path: abs }) : e.code === 'EACCES' || e.code === 'EPERM' ? tr('wizard_server.noAccess', { path: abs }) : tr('wizard_server.cannotOpen', { err: e.message || e.code })); }
        const dirs = ents.filter(e => e.isDirectory() && !e.name.startsWith('$') && e.name !== 'System Volume Information')
            .map(e => ({ name: e.name, path: path.join(abs, e.name) })).sort((a, b) => a.name.localeCompare(b.name, 'ru')).slice(0, 1000);
        const parent = isRoot(abs) ? '' : path.dirname(abs);
        return { path: abs, parent, dirs, hasRust: ents.some(e => e.isFile() && e.name.toLowerCase() === EXE.toLowerCase()) };
    }

    // ---- проверка выбранной папки ----
    async check(mode, p) {
        p = String(p || '').trim();
        if (!p) throw new HttpErr(400, tr('wizard_server.needFolder'));
        if (!path.isAbsolute(p)) throw new HttpErr(400, tr('wizard_server.needAbsolute', { example: isWin ? 'D:\\RustServer' : '/srv/rust' }));
        const abs = path.resolve(p);
        const out = { ok: true, path: abs, warnings: [], exists: fs.existsSync(abs) };
        if (mode === 'existing') {
            if (!out.exists || !fs.statSync(abs).isDirectory()) throw new HttpErr(400, tr('wizard_server.dirNotFound', { path: abs }));
            const found = this._findExe(abs);
            if (!found) throw new HttpErr(400, tr('wizard_server.noExe', { exe: EXE }));
            out.exe = found.rel; out.installDir = found.dir;
            // выбрана сама папка с RustDedicated (например D:\rust_server\rustds), а файл запуска лежит на уровень выше: рабочей папкой сервера
            // делаем родительскую (там Start.bat, backups и т.п.), а путь к exe считаем от неё
            if (found.dir === abs && path.dirname(abs) !== abs && !this._scanBats(abs).length) {
                const up = path.dirname(abs);
                const upBats = this._scanBats(up);
                if (upBats.length) {
                    out.path = up; out.exe = path.basename(abs) + path.sep + EXE; out.bats = upBats;
                    out.note = tr('wizard_server.noteBatAbove', { up, path: abs });
                    out.oxide = fs.existsSync(path.join(abs, 'RustDedicated_Data', 'Managed', 'Oxide.Core.dll')); out.carbon = hasCarbon(abs);
                    return out;
                }
            }
            out.oxide = fs.existsSync(path.join(found.dir, 'RustDedicated_Data', 'Managed', 'Oxide.Core.dll')); out.carbon = hasCarbon(found.dir);
            out.bats = this._scanBats(abs);
            return out;
        }
        if (isRoot(abs)) throw new HttpErr(400, tr('wizard_server.noRoot', { example: path.join(abs, 'RustServer') }));
        if (out.exists) {
            const st = fs.statSync(abs);
            if (!st.isDirectory()) throw new HttpErr(400, tr('wizard_server.isFile', { path: abs }));
            const names = fs.readdirSync(abs);
            out.empty = names.length === 0;
            if (names.some(n => n.toLowerCase() === EXE.toLowerCase()) || fs.existsSync(path.join(abs, 'rustds', EXE))) out.hasServer = true;
            else if (!out.empty) out.warnings.push(tr('wizard_server.warnNotEmpty', { n: names.length }));
        } else out.empty = true;
        const anc = nearestExisting(abs);
        if (!anc) throw new HttpErr(400, tr('wizard_server.pathUnavailable', { path: abs }));
        try { fs.accessSync(anc, fs.constants.W_OK); } catch (e) { throw new HttpErr(400, tr('wizard_server.noWrite', { path: anc })); }
        // SteamCMD не умеет работать с такими путями (установка заканчивается ошибкой), поэтому это ошибка, а не предупреждение
        if (/[^\x00-\x7F]/.test(abs)) throw new HttpErr(400, tr('wizard_server.nonLatin', { path: abs }));
        if (/\s/.test(abs)) throw new HttpErr(400, tr('wizard_server.spaces', { path: abs }));
        out.free = await freeSpace(abs);
        out.need = NEED_FREE;
        if (out.free !== null && out.free < NEED_FREE) throw new HttpErr(400, tr('wizard_server.lowSpace', { free: Math.round(out.free / 1073741824 * 10) / 10, need: NEED_FREE / 1073741824 }));
        return out;
    }
    _findExe(dir) {
        const direct = path.join(dir, EXE);
        if (fs.existsSync(direct)) return { rel: EXE, dir };
        let ents = []; try { ents = fs.readdirSync(dir, { withFileTypes: true }); } catch (e) { /* нет доступа */ }
        for (const e of ents) {
            if (!e.isDirectory()) continue;
            if (fs.existsSync(path.join(dir, e.name, EXE))) return { rel: e.name + path.sep + EXE, dir: path.join(dir, e.name) };
        }
        return null;
    }
    // Файлы запуска в папке сервера: те, где есть строка RustDedicated
    _scanBats(dir) {
        const out = [];
        let names = []; try { names = fs.readdirSync(dir); } catch (e) { return out; }
        for (const n of names) {
            if (!/\.(bat|cmd|sh)$/i.test(n)) continue;
            let text; try { const f = path.join(dir, n); if (fs.statSync(f).size > 200000) continue; text = fs.readFileSync(f, 'utf8'); } catch (e) { continue; }
            if (!/rustdedicated/i.test(text)) continue;
            const r = this.parseText(text);
            if (r.ok) out.push({ name: n, exe: r.exe, params: r.params, flags: r.flags, warnings: r.warnings });
        }
        return out;
    }

    // ---- разбор текста Start.bat ----
    parseText(text) {
        const r = parse(String(text || '').slice(0, 300000));
        if (!r.exe) return { ok: false, error: tr('wizard_server.batNoRust') };
        const { params, flags } = splitArgs(r.args);
        if (!params.length) return { ok: false, error: tr('wizard_server.batNoParams') };
        return { ok: true, exe: r.exe, params, flags, warnings: r.warnings };
    }

    build(body) {
        const params = cleanParams(body.params), flags = cleanFlags(body.flags);
        const exe = String(body.exe || EXE).trim() || EXE;
        const line = buildLine(exe, flags, params);
        const p = parse(line);
        return { ok: true, line, masked: [p.exe].concat(maskArgs(p.args)).map(quote).join(' ') };
    }


    // ---- создание папки из окна выбора ----
    async mkdir(parent, name) {
        parent = String(parent || '').trim(); name = String(name || '').trim();
        if (!parent || !path.isAbsolute(parent)) throw new HttpErr(400, tr('wizard_server.mkdirFirst'));
        if (!name) throw new HttpErr(400, tr('wizard_server.mkdirName'));
        if (name.length > 100 || /[<>:"/\\|?*\x00-\x1f]/.test(name) || name === '.' || name === '..' || /[. ]$/.test(name)) throw new HttpErr(400, tr('wizard_server.mkdirBad'));
        const abs = path.join(path.resolve(parent), name);
        try { await fsp.mkdir(abs); }
        catch (e) { throw new HttpErr(400, e.code === 'EEXIST' ? tr('wizard_server.mkdirExists', { name }) : e.code === 'EACCES' || e.code === 'EPERM' ? tr('wizard_server.mkdirNoRights') : tr('wizard_server.mkdirFail', { err: e.message || e.code })); }
        return { ok: true, path: abs };
    }

    // Полная очистка папки со старым сервером перед чистой установкой. Защита: не корень диска, не папка внутри которой (или в которой) лежит сама панель, не домашняя папка
    async wipe(dir) {
        const abs = path.resolve(dir), panel = path.resolve(this.root);
        const inside = (a, b) => { const r = path.relative(a, b); return r === '' || (!!r && !r.startsWith('..') && !path.isAbsolute(r)); };
        if (isRoot(abs)) throw new HttpErr(400, tr('wizard_server.wipeRoot'));
        if (inside(abs, panel)) throw new HttpErr(400, tr('wizard_server.wipePanel'));
        if (inside(abs, require('os').homedir())) throw new HttpErr(400, tr('wizard_server.wipeHome'));
        if (!fs.existsSync(path.join(abs, EXE)) && !fs.existsSync(path.join(abs, 'rustds', EXE))) throw new HttpErr(400, tr('wizard_server.wipeNoServer'));
        let ents; try { ents = await fsp.readdir(abs); } catch (e) { throw new HttpErr(400, tr('wizard_server.wipeReadFail', { err: e.message })); }
        for (const n of ents) {
            try { await fsp.rm(path.join(abs, n), { recursive: true, force: true, maxRetries: 3, retryDelay: 300 }); }
            catch (e) { throw new HttpErr(400, tr('wizard_server.wipeDelFail', { name: n, reason: e.code === 'EBUSY' || e.code === 'EPERM' ? tr('wizard_server.wipeBusy') : e.message })); }
        }
    }

    // ---- применение настроек ----
    async apply(body) {
        const mode = body.mode === 'existing' ? 'existing' : body.mode === 'install' ? 'install' : null;
        if (!mode) throw new HttpErr(400, tr('wizard_server.noMode'));
        if (this.proc.state !== 'stopped') throw new HttpErr(409, tr('wizard_server.stopServer'));
        if (this.updater.job && this.updater.job.st === 'run') throw new HttpErr(409, tr('wizard_server.jobRunning'));
        const chk = await this.check(mode, body.dir);
        const params = cleanParams(body.params), flags = cleanFlags(body.flags);
        const find = (k) => params.find(p => p.key.toLowerCase() === k);
        const pw = find('rcon.password'), port = find('rcon.port');
        if (!pw || !pw.value) throw new HttpErr(400, tr('wizard_server.noRconPw'));
        if (!port || !/^\d{1,5}$/.test(port.value) || +port.value < 1 || +port.value > 65535) throw new HttpErr(400, tr('wizard_server.badRconPort'));
        let exe;
        if (mode === 'install') {
            if (body.wipe && chk.hasServer) await this.wipe(chk.path);
            exe = 'rustds' + path.sep + EXE;
            await fsp.mkdir(path.join(chk.path, 'rustds'), { recursive: true });
        } else exe = chk.exe;
        const line = buildLine(exe, flags, params);
        const framework = mode === 'install' ? (body.mod === 'oxide' || body.mod === 'carbon' ? body.mod : 'vanilla') : (chk.carbon ? 'carbon' : chk.oxide ? 'oxide' : null);
        const oxide = framework === 'oxide';
        const r = this.actions.setLaunch({ serverDir: chk.path, startBat: line, logMode: 'auto' });
        if (!r.ok) throw new HttpErr(400, r.error);
        // RCON берётся из строки запуска
        this.cfg.update((d) => { d.rcon.port = null; d.rcon.password = null; d.rcon.login = d.rcon.login || ''; });
        if (mode === 'install') this.updater.setSettings({ framework, steamDir: '', installDir: '' });
        else if (framework) this.updater.setSettings({ framework });      // уже стоящий Oxide/Carbon: чтобы обновление не «переключило» его на другой
        const pf = body.prefs || {};
        if (pf.exitWhenClosed !== undefined) this.actions.setPanel({ exitWhenClosed: !!pf.exitWhenClosed });
        if (pf.serverAutostart !== undefined) this.actions.setAutoStart({ value: !!pf.serverAutostart });
        if (pf.syncPlugins !== undefined) this.actions.setSyncPlugins({ value: !!pf.syncPlugins });
        let sysErr = null;
        if (pf.sysAutostart !== undefined) { try { await this.actions.sysAutostart(!!pf.sysAutostart); } catch (e) { sysErr = e.message; } }
        this.db.setSetting('wizard', { done: false, mode, dir: chk.path, oxide, framework: framework || 'vanilla', at: Date.now() });
        return { ok: true, sysAutostartError: sysErr, installDir: path.join(chk.path, 'rustds') };
    }

    // Запуск установки Rust (+ Oxide): тот же Updater, что во вкладке «Обновление»; ход виден в /api/update/state
    async install() {
        const w = this.db.getSetting('wizard', null) || {};
        if (w.mode !== 'install') throw new HttpErr(400, tr('wizard_server.notPrepared'));
        if (this.updater.job && this.updater.job.st === 'run') throw new HttpErr(409, tr('wizard_server.installRunning'));
        if (this.proc.state !== 'stopped') throw new HttpErr(409, tr('wizard_server.stopServer'));
        const p = this.updater.paths();
        if (!p.serverDir || !fs.existsSync(p.serverDir)) throw new HttpErr(400, tr('wizard_server.serverDirMissing', { path: p.serverDir }));
        const run = this.updater.run({ what: 'all', backup: 'none', src: 'manual', framework: ['vanilla', 'oxide', 'carbon'].includes(w.framework) ? w.framework : (w.oxide ? 'oxide' : 'vanilla'), save: false });
        let early = null;
        run.catch((e) => { early = e; });             // ошибки самой установки видны в журнале; здесь ловим только отказ на старте
        await new Promise(r => setTimeout(r, 300));
        if (early) throw early;
        return { ok: true };
    }

    finish() {
        const w = this.db.getSetting('wizard', null) || {};
        this.db.setSetting('wizard', Object.assign({}, w, { done: true, finished: Date.now() }));
        return { ok: true };
    }
    // «Запустить мастер заново» из Настроек: страница мастера доступна всегда, флаг не меняется (отметка снимется только при применении настроек)
    reopen() { return { ok: true }; }

    // ---- HTTP ----
    async handle(req, res) {
        const json = (c, o) => { res.writeHead(c, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' }); res.end(JSON.stringify(o)); };
        try {
            setLang(req.headers['x-lang']);
            const u = new URL(req.url, 'http://localhost');
            const op = u.pathname.slice('/api/wizard/'.length);
            if (req.method === 'GET') {
                if (op === 'state') return json(200, this.state());
                if (op === 'browse') return json(200, Object.assign({ ok: true }, await this.browse(u.searchParams.get('path'))));
                throw new HttpErr(404, tr('wizard_server.unknownOp'));
            }
            if (req.method !== 'POST') throw new HttpErr(405, tr('wizard_server.badMethod'));
            if (req.headers['x-panel'] !== '1') throw new HttpErr(403, 'Forbidden');
            const body = await new Promise((resolve, reject) => {
                let n = 0; const ch = [];
                req.on('data', c => { n += c.length; if (n > 512 * 1024) { reject(new HttpErr(413, tr('wizard_server.tooBig'))); req.destroy(); } else ch.push(c); });
                req.on('end', () => { try { resolve(JSON.parse(Buffer.concat(ch).toString('utf8') || '{}')); } catch (e) { reject(new HttpErr(400, tr('wizard_server.badRequest'))); } });
                req.on('error', reject);
            });
            if (op === 'mkdir') return json(200, await this.mkdir(body.parent, body.name));
            if (op === 'check') return json(200, await this.check(body.mode === 'existing' ? 'existing' : 'install', body.dir));
            if (op === 'parse') return json(200, this.parseText(body.text));
            if (op === 'build') return json(200, this.build(body));
            if (op === 'apply') return json(200, await this.apply(body));
            if (op === 'install') return json(200, await this.install());
            if (op === 'finish') return json(200, this.finish());
            if (op === 'reopen') return json(200, this.reopen());
            throw new HttpErr(404, tr('wizard_server.unknownOp'));
        } catch (e) {
            const err = e instanceof HttpErr ? e : new HttpErr(500, tr('wizard_server.errorPrefix', { msg: e && e.message }));
            if (res.headersSent) { res.destroy(); return; }
            json(err.code, { ok: false, error: err.message });
        }
    }
}

module.exports = { Wizard, splitArgs, buildLine, quote };
