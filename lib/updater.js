'use strict';
// Установка и обновление сервера Rust (через SteamCMD, приложение 258550) и Oxide (релизы GitHub OxideMod/Oxide.Rust).
// Заменяет ручную связку «update.bat + скачать архив Oxide + распаковать с заменой».
// Порядок обновления: [бэкап] -> остановка сервера -> SteamCMD -> Oxide -> запуск сервера (даже если что-то пошло не так).
// Одновременно выполняется одна операция; замок общий с бэкапами (обновление и бэкап не пересекаются).
const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const cp = require('child_process');
const crypto = require('crypto');
const { Readable } = require('stream');
const { pipeline } = require('stream/promises');
const { ZipReader, safeParts } = require('./zip');
const { parse } = require('./startbat');
const U = require('./util');

const isWin = process.platform === 'win32';
const APP_ID = '258550';
// основной адрес — тот же, что на сайте Valve; запасной — старый CDN
const STEAMCMD_URLS = isWin ? ['https://client-update.steamstatic.com/installer/steamcmd.zip', 'https://steamcdn-a.akamaihd.net/client/installer/steamcmd.zip']
    : ['https://client-update.steamstatic.com/installer/steamcmd_linux.tar.gz', 'https://steamcdn-a.akamaihd.net/client/installer/steamcmd_linux.tar.gz'];
const OXIDE_API = process.env.RUSTPANEL_OXIDE_API || 'https://api.github.com/repos/OxideMod/Oxide.Rust/releases';
const UA = 'rust-webpanel';
const DEFAULTS = {
    steamDir: '',              // пусто — авто: <папка сервера>/steam
    installDir: '',            // пусто — авто: папка RustDedicated из строки запуска, иначе <папка сервера>/rustds
    branch: 'public',          // ветка Steam: public или имя бета-ветки (например, staging)
    branchPassword: '',
    validate: true,            // app_update ... validate: проверять и докачивать повреждённые файлы
    oxide: true,               // ставить и обновлять Oxide вместе с сервером
    oxideChannel: 'release',   // release — последний релиз, prerelease — включая предварительные
    checkOnStart: true,        // проверять наличие новых версий при запуске панели
    checkOnStart: true,        // проверять наличие новых версий при запуске панели
    startAfter: true,          // запустить сервер после обновления, если он был запущен
    scheduleBackup: 'data',    // бэкап перед обновлением по расписанию: none | data | full
    scheduleOnlyNeeded: true   // обновление по расписанию ничего не делает (и не перезапускает сервер), если новых версий нет
};
const BACKUP_MODES = ['none', 'data', 'full'];

class HttpErr extends Error { constructor(code, msg) { super(msg); this.code = code; } }
const fmtSize = (b) => { if (b < 1024) return b + ' Б'; const u = ['КБ', 'МБ', 'ГБ', 'ТБ']; let v = b / 1024, i = 0; while (v >= 1024 && i < u.length - 1) { v /= 1024; i++; } return v.toFixed(1).replace('.', ',').replace(/,0$/, '') + ' ' + u[i]; };
const same = (a, b) => isWin ? String(a).toLowerCase() === String(b).toLowerCase() : a === b;
function inside(child, parent) {
    const rel = path.relative(isWin ? path.resolve(parent).toLowerCase() : path.resolve(parent), isWin ? path.resolve(child).toLowerCase() : path.resolve(child));
    return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

// «2.0.7839» / «2.0.7839.0» -> [2,0,7839]
const verParts = (v) => String(v || '').replace(/^v/i, '').split('.').slice(0, 3).map(x => parseInt(x, 10) || 0);
function cmpVer(a, b) { const x = verParts(a), y = verParts(b); for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return x[i] < y[i] ? -1 : 1; return 0; }

// FileVersion из ресурсов .dll/.exe (Windows-формат PE; строка в UTF-16). Нужна, чтобы узнать версию Oxide, поставленного вручную
function peFileVersion(file) {
    try {
        const st = fs.statSync(file);
        if (!st.isFile() || st.size > 32 * 1048576) return null;
        const b = fs.readFileSync(file);
        const key = Buffer.from('FileVersion\0', 'utf16le');
        let i = b.indexOf(key);
        while (i >= 0) {
            let p = i + key.length;
            for (let k = 0; k < 3 && p + 1 < b.length && b[p] === 0 && b[p + 1] === 0; k++) p += 2;
            let e = p;
            while (e + 1 < b.length && (b[e] || b[e + 1]) && e - p < 64) e += 2;
            const s = b.toString('utf16le', p, e);
            if (/^\d+(\.\d+){1,3}$/.test(s)) return s;
            i = b.indexOf(key, i + 1);
        }
    } catch (e) { /* нет файла или не PE */ }
    return null;
}

// buildid ветки из вывода «app_info_print» (формат VDF)
function parseBuildId(text, branch) {
    const bi = text.indexOf('"branches"');
    if (bi < 0) return null;
    const re = new RegExp('"' + String(branch).replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '"\\s*\\{([^}]*)\\}');
    const m = re.exec(text.slice(bi));
    if (!m) return null;
    const id = /"buildid"\s*"(\d+)"/.exec(m[1]);
    const tu = /"timeupdated"\s*"(\d+)"/.exec(m[1]);
    return id ? { buildid: id[1], updated: tu ? parseInt(tu[1], 10) * 1000 : null } : null;
}

class Updater {
    // opts: { db, cfg, proc, backups }
    constructor(opts) {
        this.db = opts.db; this.cfg = opts.cfg; this.proc = opts.proc; this.backups = opts.backups;
        this.settings = Object.assign({}, DEFAULTS, this.db.getSetting('updater', {}));
        this.settings = this._clean(this.settings);
        this.history = this.db.getSetting('update_jobs', []);
        if (!Array.isArray(this.history)) this.history = [];
        for (const j of this.history) if (j.st === 'run') { j.st = 'err'; j.result = 'Прервано: панель была закрыта во время операции.'; }
        this.checkInfo = this.db.getSetting('update_check', null);     // результат последней проверки версий
        this.job = null;                                                // текущая (или последняя) операция
        this.child = null;
        this.cancelled = false;
    }

    _clean(s) {
        const str = (v, n) => String(v || '').trim().slice(0, n);
        return {
            steamDir: str(s.steamDir, 500), installDir: str(s.installDir, 500),
            branch: /^[A-Za-z0-9_.-]{1,64}$/.test(str(s.branch, 64)) ? str(s.branch, 64) : 'public', branchPassword: str(s.branchPassword, 100),
            validate: s.validate !== false, oxide: s.oxide !== false, oxideChannel: s.oxideChannel === 'prerelease' ? 'prerelease' : 'release',
            checkOnStart: s.checkOnStart !== false, startAfter: s.startAfter !== false, scheduleBackup: BACKUP_MODES.includes(s.scheduleBackup) ? s.scheduleBackup : 'data', scheduleOnlyNeeded: s.scheduleOnlyNeeded !== false
        };
    }
    setSettings(body) {
        if (this.job && this.job.st === 'run') throw new HttpErr(409, 'Сейчас выполняется обновление — настройки можно менять после его завершения.');
        const s = this._clean(Object.assign({}, this.settings, body || {}));
        // пароль ветки: пустое значение «не менять», если не передано явно
        if (body && body.branchPassword === undefined) s.branchPassword = this.settings.branchPassword;
        this.settings = s;
        this.db.setSetting('updater', s);
        this.checkInfo = null; this.db.setSetting('update_check', null);
        return this.pubSettings();
    }
    pubSettings() { const s = Object.assign({}, this.settings); s.hasBranchPassword = !!s.branchPassword; delete s.branchPassword; return s; }

    // ---- пути ----
    paths() {
        const sd = this.cfg.data.server.dir ? path.resolve(this.cfg.data.server.dir) : '';
        const s = this.settings;
        let steamDir = s.steamDir ? path.resolve(sd || '.', s.steamDir) : '';
        let installDir = '';
        if (s.installDir) installDir = path.resolve(sd || '.', s.installDir);
        else if (sd) {
            const p = parse(this.cfg.data.server.startBat);
            if (p.exe) installDir = path.dirname(path.resolve(sd, p.exe));
            else installDir = path.join(sd, 'rustds');
        }
        // SteamCMD не должен лежать внутри папки, в которую ставится игра: иначе он отвечает «Please set the game install path to something
        // other than the Steam install folder», игнорирует force_install_dir и качает игру в свою папку. По умолчанию кладём его рядом: <папка сервера>/steam,
        // а если папка сервера и есть папка установки — на уровень выше (<родитель>/steam).
        if (!steamDir && sd) {
            steamDir = path.join(sd, 'steam');
            if (installDir && inside(steamDir, installDir)) steamDir = path.join(path.dirname(installDir), 'steam');
        }
        const steamExe = steamDir ? path.join(steamDir, isWin ? 'steamcmd.exe' : 'steamcmd.sh') : '';
        const rustExe = installDir ? path.join(installDir, isWin ? 'RustDedicated.exe' : 'RustDedicated') : '';
        return { serverDir: sd, steamDir, steamExe, installDir, rustExe };
    }
    available() { const p = this.paths(); return !!p.steamExe && fs.existsSync(p.steamExe); }

    // ---- состояние ----
    installedRust() {
        const p = this.paths();
        const out = { exists: !!p.rustExe && fs.existsSync(p.rustExe), buildid: null, branch: null, updated: null };
        try {
            const t = fs.readFileSync(path.join(p.installDir, 'steamapps', 'appmanifest_' + APP_ID + '.acf'), 'utf8');
            const b = /"buildid"\s+"(\d+)"/.exec(t); if (b) out.buildid = b[1];
            const k = /"BetaKey"\s+"([^"]*)"/.exec(t); out.branch = k && k[1] ? k[1] : 'public';
            const u = /"LastUpdated"\s+"(\d+)"/.exec(t); if (u) out.updated = parseInt(u[1], 10) * 1000;
        } catch (e) { /* манифеста нет */ }
        return out;
    }
    // Версия Oxide = тег релиза GitHub, который поставила панель. Версия внутри Oxide.Core.dll (например 2.0.4143.0) — это версия самой
    // библиотеки, она не совпадает с номером релиза (2.0.7839), поэтому с тегом её сравнивать нельзя. Она нужна только как «отпечаток»:
    // если файл изменили не через панель (ручная установка), отпечаток не совпадёт, и версия считается неизвестной.
    installedOxide() {
        const p = this.paths();
        const core = path.join(p.installDir, 'RustDedicated_Data', 'Managed', 'Oxide.Core.dll');
        const exists = !!p.installDir && fs.existsSync(core);
        if (!exists) return { exists: false, version: null, fileVersion: null, at: null };
        const fv = peFileVersion(core);
        const rec = this.db.getSetting('oxide_installed', null);
        if (rec && rec.tag) {
            if (rec.fileVer === undefined) { rec.fileVer = fv; try { this.db.setSetting('oxide_installed', rec); } catch (e) { /* не критично */ } }   // запись от старой версии панели
            if (rec.fileVer === fv) return { exists: true, version: rec.tag, fileVersion: fv, at: rec.at || null };
        }
        return { exists: true, version: null, fileVersion: fv, at: null };
    }
    status() {
        const p = this.paths();
        const rust = this.installedRust(), oxide = this.installedOxide(), c = this.checkInfo;
        const out = {
            paths: p, steamcmd: this.available(), rust, oxide, check: c,
            rustNew: !!(c && c.rust && rust.buildid && c.rust.buildid !== rust.buildid),
            oxideNew: !!(c && c.oxide && c.oxide.tag && (!oxide.exists || !oxide.version || cmpVer(oxide.version, c.oxide.tag) < 0)),
            serverRunning: this.proc.state !== 'stopped', platform: isWin ? 'win' : 'linux'
        };
        return out;
    }

    // ---- журнал текущей операции ----
    _job(what, src) {
        const j = { id: crypto.randomBytes(4).toString('hex'), what, src, started: Date.now(), end: null, st: 'run', step: '', percent: null, lines: [], result: '' };
        this.job = j; this.cancelled = false;
        return j;
    }
    _say(text, o) {
        const j = this.job; if (!j) return;
        const t = String(text).replace(/\s+$/, '');
        if (!t) return;
        if (this.logCb && !(o && o.progress)) { try { this.logCb(t); } catch (e) { /* журнал планировщика не должен ломать обновление */ } }
        if (o && o.progress && j.lines.length && j.progressIdx === j.lines.length - 1) j.lines[j.lines.length - 1] = t;
        else { j.lines.push(t); j.progressIdx = o && o.progress ? j.lines.length - 1 : -1; }
        if (j.lines.length > 3000) { j.lines.splice(0, 500); j.progressIdx = -1; j.cut = (j.cut || 0) + 500; }
    }
    _step(name, percent) { if (!this.job) return; this.job.step = name; this.job.percent = percent === undefined ? null : percent; this._say('— ' + name); }
    _finishJob(st, result) {
        const j = this.job; j.st = st; j.result = result; j.end = Date.now(); j.step = ''; j.percent = null;
        this.history.push({ id: j.id, what: j.what, src: j.src, started: j.started, end: j.end, st, result, lines: j.lines.slice(-400) });
        if (this.history.length > 20) this.history.shift();
        try { this.db.setSetting('update_jobs', this.history); } catch (e) { U.log('[обновление] не удалось сохранить журнал: ' + e.message); }
        U.log('[обновление] ' + (st === 'ok' ? 'готово: ' : 'ошибка: ') + result);
    }
    cancel() {
        if (!this.job || this.job.st !== 'run') throw new HttpErr(409, 'Сейчас нечего отменять.');
        this.cancelled = true;
        this._say('Отмена по запросу пользователя…');
        if (this.child && this.child.pid) U.killTree(this.child.pid);
        if (this.abort) this.abort.abort();
    }
    state(since) {
        const j = this.job;
        const from = Math.max(0, parseInt(since, 10) || 0);
        const cut = j ? (j.cut || 0) : 0;
        return {
            ok: true, now: Date.now(), settings: this.pubSettings(), status: this.status(),
            job: j ? { id: j.id, what: j.what, src: j.src, started: j.started, end: j.end, st: j.st, step: j.step, percent: j.percent, result: j.result, total: cut + j.lines.length, from: Math.max(from, cut), lines: j.lines.slice(Math.max(0, from - cut)) } : null,
            history: this.history.map(h => ({ id: h.id, what: h.what, src: h.src, started: h.started, end: h.end, st: h.st, result: h.result }))
        };
    }
    jobLog(id) {
        const h = this.history.find(x => x.id === id);
        if (!h) throw new HttpErr(404, 'Запись не найдена.');
        return { ok: true, lines: h.lines || [] };
    }

    // ---- SteamCMD ----
    async _exec(exe, args, cwd, onLine) {
        const out = [];
        const code = await new Promise((resolve) => {
            let child;
            try { child = cp.spawn(exe, args, { cwd, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] }); }
            catch (e) { onLine('Не удалось запустить: ' + e.message); resolve(-1); return; }
            this.child = child;
            let dec; try { dec = new TextDecoder('utf-8'); } catch (e) { dec = new TextDecoder('utf-8'); }
            let buf = '';
            const feed = (d) => {
                buf += dec.decode(d, { stream: true }).replace(/\x1b\[[0-9;?]*[A-Za-z]/g, '');
                let m;
                while ((m = /\r\n|\n|\r/.exec(buf))) {
                    const line = buf.slice(0, m.index); buf = buf.slice(m.index + m[0].length);
                    if (line.trim()) { out.push(line); onLine(line); }
                }
            };
            child.stdout.on('data', feed); child.stderr.on('data', feed);
            const to = setTimeout(() => { onLine('Время ожидания истекло (3 часа) — завершаю.'); U.killTree(child.pid); }, 3 * 3600e3);
            child.on('error', (e) => onLine('Ошибка процесса: ' + e.message));
            child.on('close', (c) => { clearTimeout(to); if (buf.trim()) { out.push(buf); onLine(buf); } this.child = null; resolve(typeof c === 'number' ? c : -1); });
        });
        return { code, text: out.join('\n') };
    }
    _steamLine(line) {
        const m = /Update state \(0x[0-9a-f]+\)\s*([^,]*),\s*progress:\s*([\d.]+)/i.exec(line);
        if (m) {
            const pct = Math.min(100, Math.round(parseFloat(m[2])));
            const code = /\((0x[0-9a-f]+)\)/i.exec(line)[1];
            if (this.job) {
                // новый этап SteamCMD (проверка файлов -> загрузка -> запись) начинается с нуля; внутри этапа процент только растёт
                if (code !== this._steamCode) { this._steamCode = code; this.job.percent = pct > 0 ? pct : (this.job.percent || null); }
                else if (pct > (this.job.percent || 0)) this.job.percent = pct;
                this._steamPctAt = Date.now();
            }
            this._say('SteamCMD: ' + m[1].trim() + ', ' + pct + '%', { progress: true });
        } else this._say(line);
    }
    // SteamCMD при выводе в канал отдаёт прогресс редкими порциями (минутами ничего, потом сразу +30%). Поэтому параллельно сами смотрим на диск:
    // размер папки установки и манифест steamapps/appmanifest_<id>.acf (там BytesToDownload / BytesDownloaded) — и обновляем процент и строку журнала раз в пару секунд.
    _watchDisk(dir, label) {
        let stopped = false, busy = false, prev = null;
        const t0 = Date.now();
        const sizeOf = async (d, depth) => {
            let n = 0, ents;
            try { ents = await fsp.readdir(d, { withFileTypes: true }); } catch (e) { return 0; }
            for (const e of ents) {
                const f = path.join(d, e.name);
                if (e.isDirectory()) { if (depth < 12) n += await sizeOf(f, depth + 1); }
                else if (e.isFile()) { try { n += (await fsp.stat(f)).size; } catch (err) { /* файл исчез */ } }
            }
            return n;
        };
        const tick = async () => {
            if (stopped || busy || !this.job) return;
            busy = true;
            try {
                const size = await sizeOf(dir, 0);
                if (stopped) return;
                let pct = null;
                try {
                    const t = await fsp.readFile(path.join(dir, 'steamapps', 'appmanifest_' + APP_ID + '.acf'), 'utf8');
                    const g = (k) => { const m = new RegExp('"' + k + '"\\s+"(\\d+)"', 'i').exec(t); return m ? Number(m[1]) : 0; };
                    const total = g('BytesToDownload') + g('BytesToStage'), done = g('BytesDownloaded') + g('BytesStaged');
                    if (total > 0) pct = Math.max(0, Math.min(100, Math.floor(done * 100 / total)));
                } catch (e) { /* манифеста ещё нет */ }
                const now = Date.now();
                let speed = '';
                if (prev && now > prev.t && size >= prev.size) { const v = (size - prev.size) * 1000 / (now - prev.t); if (v > 0) speed = ', ' + fmtSize(Math.round(v)) + '/с'; }
                prev = { t: now, size };
                // процент от самого SteamCMD (если он давно что-то присылал) не затираем меньшим значением
                // процент только растёт (иначе полоса прыгает туда-обратно между данными SteamCMD и манифеста); 0% не показываем — пока данных нет, полоса «бегает» без заполнения
                if (pct !== null && pct > 0 && pct > (this.job.percent || 0)) this.job.percent = pct;
                const sec = Math.round((now - t0) / 1000);
                this._say(label + ': на диске ' + fmtSize(size) + (this.job.percent != null ? ' (' + this.job.percent + '%)' : '') + speed + ', прошло ' + Math.floor(sec / 60) + ':' + String(sec % 60).padStart(2, '0'), { progress: true });
            } finally { busy = false; }
        };
        const iv = setInterval(() => { tick().catch(() => {}); }, 2500);
        return () => { stopped = true; clearInterval(iv); };
    }
    async _steamRun(args, onLine, retries) {
        const p = this.paths();
        let last, stateTries = 0;
        for (let attempt = 1; attempt <= (retries || 1); attempt++) {
            last = await this._exec(p.steamExe, args, p.steamDir, onLine);
            if (last.code === 0 || this.cancelled) break;
            // свежий SteamCMD сначала обновляет сам себя и может завершиться кодом 7 или перезапуститься — это не ошибка, повторяем
            const selfUpd = last.code === 7 || /Restarting steamcmd|Update complete, launching|Loading Steam API\.\.\.\s*$/m.test(last.text) && !/Success!|ERROR!/i.test(last.text);
            // нет ответа от серверов Steam (часто при самом первом запуске SteamCMD): повторяем с паузой
            const netErr = !selfUpd && /returned error Timeout|No Connection|Failed to connect|Connection (?:timed out|failure)|Timeout downloading/i.test(last.text);
            // «App state is 0x… after update job» (чаще всего 0x486) сразу после самообновления SteamCMD: первый app_update после него
            // падает, а повторный запуск проходит. Повторяем до двух раз.
            const stateErr = !selfUpd && !netErr && /state is 0x[0-9a-f]+ after update job/i.test(last.text) && stateTries < 2;
            if ((!selfUpd && !netErr && !stateErr) || attempt === retries) break;
            if (stateErr) {
                stateTries++;
                this._say('SteamCMD вернул ошибку состояния приложения (бывает сразу после обновления самого SteamCMD) — повторяю запуск (' + stateTries + ' из 2)…');
                for (let i = 0; i < 4 && !this.cancelled; i++) await new Promise(r => setTimeout(r, 1000));
                if (this.cancelled) break;
            } else if (netErr) {
                const wait = 5 * attempt;
                this._say('Нет ответа от Steam (' + attempt + ' из ' + retries + '), повторяю через ' + wait + ' с…');
                for (let i = 0; i < wait && !this.cancelled; i++) await new Promise(r => setTimeout(r, 1000));
                if (this.cancelled) break;
            } else this._say('SteamCMD обновил сам себя, повторяю запуск (' + attempt + ')…');
        }
        return last;
    }
    async installSteamcmd() {
        const p = this.paths();
        if (!p.steamDir) throw new HttpErr(400, 'Не задана папка сервера (Настройки).');
        await fsp.mkdir(p.steamDir, { recursive: true });
        const tmp = path.join(p.steamDir, isWin ? 'steamcmd.zip.part' : 'steamcmd.tar.gz.part');
        this._step('Скачиваю SteamCMD');
        let dlErr = null;
        for (const u of STEAMCMD_URLS) {
            try { await this._download(u, tmp, 'SteamCMD'); dlErr = null; break; }
            catch (e) { dlErr = e; if (this.cancelled) throw e; this._say('SteamCMD: не удалось скачать с ' + new URL(u).host + ' — ' + e.message); }
        }
        if (dlErr) throw dlErr;
        this._step('Распаковываю SteamCMD');
        try {
            if (isWin) {
                const z = await ZipReader.open(tmp);
                try {
                    for (const e of z.entries) {
                        if (e.isDir) continue;
                        const parts = safeParts(e.name); if (!parts) continue;
                        const dst = path.join(p.steamDir, ...parts);
                        await fsp.mkdir(path.dirname(dst), { recursive: true });
                        await z.extract(e, dst);
                    }
                } finally { await z.close(); }
            } else {
                const r = await this._exec('tar', ['-xzf', tmp, '-C', p.steamDir], p.steamDir, (l) => this._say(l));
                if (r.code !== 0) throw new Error('не удалось распаковать steamcmd_linux.tar.gz (код ' + r.code + ')');
            }
        } finally { await fsp.rm(tmp, { force: true }).catch(() => {}); }
        if (!fs.existsSync(p.steamExe)) throw new Error('после распаковки не найден ' + path.basename(p.steamExe));
        this._say('SteamCMD установлен: ' + p.steamDir);
    }

    // ---- сеть ----
    // Скачивание с докачкой: обрыв посреди файла — обычное дело, поэтому до 6 попыток, каждая продолжает с того места, где оборвалось (Range).
    // Если встроенная загрузка не справляется (антивирус, прокси, VPN режут соединение), последняя попытка идёт через curl — он есть в Windows 10/11 и в Linux.
    async _download(url, dest, label, expectSha256) {
        const tries = 6;
        let lastErr = '';
        await fsp.rm(dest, { force: true }).catch(() => {});
        for (let i = 1; i <= tries; i++) {
            try {
                if (i === tries) await this._downloadCurl(url, dest, label);
                else await this._download1(url, dest, label);
                if (expectSha256) {
                    const h = crypto.createHash('sha256'); h.update(await fsp.readFile(dest));
                    if (h.digest('hex') !== expectSha256.toLowerCase()) { await fsp.rm(dest, { force: true }).catch(() => {}); throw new Error(label + ': не совпала контрольная сумма SHA-256.'); }
                }
                const size = (await fsp.stat(dest)).size;
                this._say(label + ': скачано ' + fmtSize(size) + (expectSha256 ? ', контрольная сумма совпала' : ''));
                if (this.job) this.job.percent = null;
                return;
            } catch (e) {
                lastErr = e.message;
                if (this.cancelled) { await fsp.rm(dest, { force: true }).catch(() => {}); throw new Error('отменено'); }
                if (/ответил «4\d\d»|контрольная сумма/.test(e.message) || i === tries) { await fsp.rm(dest, { force: true }).catch(() => {}); throw e; }
                const wait = 2 * i;
                this._say(label + ': ' + e.message + ' Повторяю (' + i + ' из ' + (tries - 1) + ') через ' + wait + ' с…');
                for (let k = 0; k < wait && !this.cancelled; k++) await new Promise(r => setTimeout(r, 1000));
            }
        }
    }
    // одна попытка встроенной загрузкой; если файл уже частично скачан — продолжает с его конца
    async _download1(url, dest, label) {
        this.abort = new AbortController();
        const timer = setTimeout(() => this.abort.abort(), 15 * 60e3);
        try {
            let offset = 0; try { offset = (await fsp.stat(dest)).size; } catch (e) { /* файла нет */ }
            const headers = { 'User-Agent': UA, Accept: 'application/octet-stream' };
            if (offset > 0) headers.Range = 'bytes=' + offset + '-';
            const res = await fetch(url, { headers, redirect: 'follow', signal: this.abort.signal });
            if (res.status === 416) return;                                   // всё уже скачано
            if (!res.ok || !res.body) throw new Error(label + ': сервер ответил «' + res.status + '»');
            if (offset > 0 && res.status !== 206) offset = 0;                 // сервер не умеет докачку — начинаем сначала
            const len = parseInt(res.headers.get('content-length'), 10) || 0;
            const total = len ? offset + len : 0;
            let got = offset, lastSay = 0;
            const rs = Readable.fromWeb(res.body);
            rs.on('data', (c) => {
                got += c.length;
                const now = Date.now();
                if (now - lastSay > 500) { lastSay = now; if (total && this.job) this.job.percent = Math.round(got * 100 / total); this._say(label + ': ' + fmtSize(got) + (total ? ' из ' + fmtSize(total) : ''), { progress: true }); }
            });
            await pipeline(rs, fs.createWriteStream(dest, { flags: offset > 0 ? 'a' : 'w' })).catch((e) => { throw new Error(label + ': соединение оборвано' + (e && e.message ? ' (' + e.message + ')' : '') + '.'); });
            if (total && got !== total) throw new Error(label + ': файл скачан не полностью (' + fmtSize(got) + ' из ' + fmtSize(total) + ').');
        } catch (e) {
            if (this.cancelled) throw new Error('отменено');
            throw new Error(e.name === 'AbortError' ? label + ': время ожидания загрузки истекло.' : (e.cause && e.cause.message ? e.message + ' (' + e.cause.message + ')' : e.message));
        } finally { clearTimeout(timer); this.abort = null; }
    }
    async _downloadCurl(url, dest, label) {
        this._say(label + ': встроенная загрузка не справилась — пробую через curl…');
        await fsp.rm(dest, { force: true }).catch(() => {});
        const r = await this._exec('curl', ['-L', '--fail', '--silent', '--show-error', '--retry', '3', '-A', UA, '-o', dest, url], path.dirname(dest), (l) => this._say(label + ': ' + l));
        if (r.code !== 0) throw new Error(label + ': curl завершился с кодом ' + r.code + (r.text ? ' (' + r.text.split('\n').pop() + ')' : '') + '.');
    }
    async _json(url) {
        const res = await fetch(url, { headers: { 'User-Agent': UA, Accept: 'application/vnd.github+json' }, signal: AbortSignal.timeout(30000) });
        if (!res.ok) throw new Error('GitHub ответил «' + res.status + '»' + (res.status === 403 ? ' (лимит запросов, повторите позже)' : ''));
        return res.json();
    }

    // ---- проверка версий ----
    async _latestOxide() {
        const list = this.settings.oxideChannel === 'prerelease' ? await this._json(OXIDE_API + '?per_page=10') : [await this._json(OXIDE_API + '/latest')];
        const rel = (Array.isArray(list) ? list : []).find(r => r && !r.draft && Array.isArray(r.assets));
        if (!rel) throw new Error('не найден релиз Oxide.Rust');
        const zips = rel.assets.filter(a => /\.zip$/i.test(a.name) && /rust/i.test(a.name));
        const asset = isWin ? zips.find(a => !/linux/i.test(a.name)) : zips.find(a => /linux/i.test(a.name));
        if (!asset) throw new Error('в релизе ' + rel.tag_name + ' нет архива для ' + (isWin ? 'Windows' : 'Linux'));
        const sha = /^sha256:([0-9a-f]{64})$/i.exec(asset.digest || '');
        return { tag: String(rel.tag_name).replace(/^v/i, ''), published: Date.parse(rel.published_at) || null, prerelease: !!rel.prerelease, asset: asset.name, url: asset.browser_download_url, size: asset.size || 0, sha256: sha ? sha[1] : null };
    }
    async _latestRust() {
        const p = this.paths();
        if (!this.available()) throw new Error('SteamCMD не установлен');
        const r = await this._steamRun(['+login', 'anonymous', '+app_info_update', '1', '+app_info_print', APP_ID, '+quit'], () => {}, 3);
        const b = parseBuildId(r.text, this.settings.branch);
        if (!b) throw new Error('не удалось получить версию из Steam' + (r.code ? ' (SteamCMD, код ' + r.code + ')' : ''));
        return b;
    }
    async check() {
        if (this.job && this.job.st === 'run') throw new HttpErr(409, 'Сейчас выполняется обновление.');
        return this._check();
    }
    async _check() {
        const info = { at: Date.now(), rust: null, oxide: null, errors: {} };
        const run = async (k, f) => { try { info[k] = await f(); } catch (e) { info.errors[k] = e && e.message || String(e); } };
        await Promise.all([run('oxide', () => this._latestOxide()), run('rust', () => this._latestRust())]);
        this.checkInfo = info;
        this.db.setSetting('update_check', info);
        return info;
    }

    // ---- установка Oxide ----
    async _installOxide(ox) {
        const p = this.paths();
        const tmpDir = path.join(p.installDir, '.panel-oxide-tmp');
        await fsp.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
        await fsp.mkdir(tmpDir, { recursive: true });
        const zipPath = path.join(tmpDir, ox.asset);
        try {
            this._step('Скачиваю Oxide ' + ox.tag, 0);
            await this._download(ox.url, zipPath, ox.asset, ox.sha256);
            this._step('Устанавливаю Oxide ' + ox.tag);
            this.touched = true;
            const z = await ZipReader.open(zipPath);
            let n = 0, kept = 0;
            try {
                for (const e of z.entries) {
                    if (e.isDir || e.isLink) continue;
                    const parts = safeParts(e.name);
                    if (!parts || !parts.length) continue;
                    const rel = parts.join('/');
                    const dst = path.join(p.installDir, ...parts);
                    if (!inside(dst, p.installDir)) continue;
                    // настройки, данные и плагины пользователя не перезаписываем, если файл уже есть
                    if (/^oxide\/(config|data|plugins|lang)\//i.test(rel) && fs.existsSync(dst)) { kept++; continue; }
                    await fsp.mkdir(path.dirname(dst), { recursive: true });
                    const part = dst + '.oxide-new';
                    await z.extract(e, part);
                    if (e.mtime) { const t = new Date(e.mtime); await fsp.utimes(part, t, t).catch(() => {}); }
                    try { await fsp.rename(part, dst); }
                    catch (err) { if (isWin && (err.code === 'EPERM' || err.code === 'EEXIST')) { await fsp.rm(dst, { force: true }); await fsp.rename(part, dst); } else throw err; }
                    n++;
                }
            } finally { await z.close(); }
            if (!n) throw new Error('в архиве нет файлов для установки');
            this._say('Oxide ' + ox.tag + ': записано файлов ' + n + (kept ? ', сохранено существующих файлов пользователя: ' + kept : ''));
            this.db.setSetting('oxide_installed', { tag: ox.tag, at: Date.now(), asset: ox.asset, fileVer: peFileVersion(path.join(p.installDir, 'RustDedicated_Data', 'Managed', 'Oxide.Core.dll')) });
        } finally { await fsp.rm(tmpDir, { recursive: true, force: true }).catch(() => {}); }
    }

    // ---- главная операция ----
    // o: { what: 'all'|'rust'|'oxide', backup: 'none'|'data'|'full', onlyNeeded, src: 'manual'|'schedule', save (server.save перед остановкой) }
    async run(o) {
        o = o || {};
        const what = ['all', 'rust', 'oxide'].includes(o.what) ? o.what : 'all';
        if (!BACKUP_MODES.includes(o.backup)) throw new HttpErr(400, 'Нужно выбрать: делать ли бэкап перед обновлением.');
        const p = this.paths();
        if (!p.serverDir) throw new HttpErr(400, 'Не задана папка сервера (Настройки).');
        if (!fs.existsSync(p.serverDir)) throw new HttpErr(400, 'Папка сервера не найдена: ' + p.serverDir);
        if (this.job && this.job.st === 'run') throw new HttpErr(409, 'Обновление уже выполняется.');
        const src = o.src === 'schedule' ? 'schedule' : 'manual';
        // общий замок с бэкапами: пока идёт обновление, бэкапы и восстановление не стартуют (по расписанию — ждут своей очереди)
        await this.backups.lock('update', src === 'schedule');
        let j;
        try { j = this._job(what, src); } catch (e) { this.backups.unlock(); throw e; }
        this.logCb = typeof o.log === 'function' ? o.log : null;
        this.touched = false;
        const wasRunning = this.proc.state !== 'stopped';
        let stopped = false, result = '';
        try {
            const oxideOn = o.oxide !== undefined ? !!o.oxide : this.settings.oxide;
            const rustDo = what !== 'oxide', oxideDo = what !== 'rust' && oxideOn;
            if (what === 'oxide' && !oxideOn) throw new Error('Oxide отключён в настройках обновления.');

            // 1) что нужно обновлять
            let needRust = rustDo, needOxide = oxideDo, ox = null;
            const rust0 = this.installedRust();
            if (rustDo && !this.available()) { this._step('SteamCMD не найден — устанавливаю'); await this.installSteamcmd(); }
            if (o.onlyNeeded) {
                this._step('Проверяю наличие новых версий');
                const c = await this._check().catch((e) => { throw new Error('не удалось проверить версии: ' + e.message); });
                if (rustDo) {
                    if (!c.rust) throw new Error('версия Rust: ' + (c.errors.rust || 'неизвестная ошибка'));
                    needRust = !rust0.exists || rust0.buildid !== c.rust.buildid;
                }
                if (oxideDo) {
                    if (!c.oxide) throw new Error('версия Oxide: ' + (c.errors.oxide || 'неизвестная ошибка'));
                    const io = this.installedOxide();
                    needOxide = needRust || !io.exists || !io.version || cmpVer(io.version, c.oxide.tag) < 0;
                    ox = c.oxide;
                }
                if (!needRust && !needOxide) {
                    this._say('Новых версий нет.');
                    result = 'Обновлений нет — сервер не затронут.';
                    this.backups.unlock();
                    this._finishJob('ok', result);
                    return { ok: true, skipped: true, result };
                }
            } else if (oxideDo) needOxide = true;
            // после обновления Rust файлы Oxide затираются оригинальными — Oxide нужно ставить заново
            if (needRust && oxideDo) needOxide = true;
            if (needOxide) {
                if (!ox) { this._step('Получаю данные о релизе Oxide'); ox = await this._latestOxide(); }
                this._say('Oxide: ' + ox.tag + ' (' + ox.asset + ')');
            }
            this._say('План: ' + [needRust ? (rust0.exists ? 'обновить Rust' : 'установить Rust') : null, needOxide ? 'установить Oxide ' + ox.tag : null].filter(Boolean).join(', ') + '.');

            // место на диске
            if (needRust) {
                const free = await this._freeSpace(p.installDir);
                const need = (rust0.exists ? 3 : 12) * 1073741824;
                if (free !== null && free < need) throw new Error('мало места на диске: свободно ' + fmtSize(free) + ', нужно не меньше ' + fmtSize(need));
            }

            // 2) бэкап
            if (o.backup !== 'none') {
                this._step(o.backup === 'full' ? 'Бэкап: вся папка сервера' : 'Бэкап: только данные (без файлов игры)');
                const ex = o.backup === 'data' ? this._dataOnlyExclude() : [];
                const r = await this.backups.create({ src: 'update', internal: true, note: 'перед обновлением' + (o.backup === 'data' ? ' (только данные)' : ''), force: true, save: o.save !== false, wait: true, extraExclude: ex, log: (t) => this._say(t, { progress: true }) });
                this._say('Бэкап создан: ' + r.id + ', ' + fmtSize(r.size) + (r.skipped.length ? ' (часть файлов не удалось прочитать: ' + r.skipped.length + ')' : ''));
                if (this.cancelled) throw new Error('отменено');
            }

            // 3) остановка сервера
            if (this.proc.state !== 'stopped') {
                this._step('Останавливаю сервер');
                await this.proc.stop({ save: o.save !== false });
                if (this.proc.state !== 'stopped') throw new Error('сервер не остановился');
                stopped = true;
                this._say('Сервер остановлен.');
            }
            if (this.cancelled) throw new Error('отменено');

            // 4) Rust через SteamCMD
            const parts = [];
            if (needRust) {
                this.touched = true;
                await fsp.mkdir(p.installDir, { recursive: true });
                this._steamCode = null;
                this._step((rust0.exists ? 'Обновляю' : 'Устанавливаю') + ' Rust (SteamCMD)');
                const app = APP_ID + (this.settings.branch !== 'public' ? ' -beta ' + this.settings.branch + (this.settings.branchPassword ? ' -betapassword ' + this.settings.branchPassword : '') : (rust0.branch && rust0.branch !== 'public' ? ' -beta public' : ''));
                if (p.steamDir && inside(p.steamDir, p.installDir)) throw new Error('SteamCMD (' + p.steamDir + ') лежит внутри папки установки сервера (' + p.installDir + '). SteamCMD не ставит игру в папку, где лежит он сам. Укажите другую папку SteamCMD во вкладке «Обновление» (например, ' + path.join(path.dirname(p.installDir), 'steam') + ').');
                const args = ['+@ShutdownOnFailedCommand', '1', '+@NoPromptForPassword', '1', '+force_install_dir', p.installDir, '+login', 'anonymous', '+app_update', app + (this.settings.validate ? ' validate' : ''), '+quit'];
                const stopWatch = this._watchDisk(p.installDir, 'Rust');
                let r;
                try { r = await this._steamRun(args, (l) => this._steamLine(l.replace(this.settings.branchPassword || '\u0000', '***')), 5); } finally { stopWatch(); }
                if (this.cancelled) throw new Error('отменено');
                if (r.code !== 0) {
                    const err = /(Error!|ERROR!)[^\n]*/i.exec(r.text);
                    throw new Error('SteamCMD завершился с кодом ' + r.code + (err ? ': ' + err[0] : '') + '.' + (/state is 0x[0-9a-f]+ after update job/i.test(r.text) ? ' Панель уже повторила запуск; если ошибка осталась, проверьте свободное место на диске, закройте программы, которые могут держать файлы сервера (антивирус, проводник), и запустите обновление ещё раз.' : '') + ' Подробности — в журнале.');
                }
                if (/Please set the game install path/i.test(r.text)) throw new Error('SteamCMD отклонил папку установки (' + p.installDir + '): она совпадает с папкой SteamCMD или содержит её. Укажите другую папку SteamCMD во вкладке «Обновление».');
                const after = this.installedRust();
                if (!after.exists) throw new Error('SteamCMD завершился без ошибок, но RustDedicated не найден в ' + p.installDir);
                parts.push('Rust ' + (after.buildid ? 'build ' + after.buildid : 'обновлён'));
            }

            // 5) Oxide
            if (needOxide) {
                await this._installOxide(ox); parts.push('Oxide ' + ox.tag);
                try { if (this.afterOxide) this.afterOxide((t) => this._say(t)); } catch (e) { this._say('Плагины панели не скопированы: ' + e.message); }
            }

            result = (rust0.exists || !needRust ? 'Обновлено: ' : 'Установлено: ') + parts.join(', ') + '.';
            // повторная проверка версий: виджеты «Сервер Rust» и «Oxide» должны сразу показать «актуальная версия»
            this._step('Проверяю версии после обновления');
            try {
                const c = await this._check();
                const bad = Object.keys(c.errors || {});
                if (bad.length) this._say('Проверка версий не удалась (' + bad.map(k => k + ': ' + c.errors[k]).join('; ') + ') — нажмите «Проверить обновления» позже.');
            } catch (e) { this.checkInfo = null; this.db.setSetting('update_check', null); }
        } catch (e) {
            const m = e instanceof HttpErr ? e.message : (e && e.message || String(e));
            this._say('ОШИБКА: ' + m);
            if (stopped && this.settings.startAfter) {
                if (!this.touched) await this._startBack(wasRunning);
                else this._say('Сервер оставлен остановленным: файлы могли обновиться не полностью. Повторите обновление или восстановите бэкап «перед обновлением».');
            }
            this.backups.unlock();
            this._finishJob('err', this.cancelled ? 'Отменено пользователем.' : m);
            throw new HttpErr(500, this.cancelled ? 'Отменено пользователем.' : m);
        }
        // 6) возвращаем сервер (замок снимаем до запуска — запуск от него не зависит)
        this.backups.unlock();
        let startMsg = '';
        if (stopped && this.settings.startAfter) startMsg = await this._startBack(wasRunning);
        else if (stopped) this._say('Сервер оставлен остановленным (так задано в настройках).');
        this._finishJob(startMsg ? 'err' : 'ok', result + (startMsg ? ' ' + startMsg : ''));
        if (startMsg) throw new HttpErr(500, this.job.result);
        return { ok: true, result };
    }
    // ---- удаление и переустановка сервера ----
    // Что будет удалено: всё содержимое папки установки (игра, мир, игроки, Oxide), кроме самой панели, хранилища бэкапов, SteamCMD
    // и (если игра лежит прямо в папке сервера) файлов запуска *.bat / *.cmd / *.sh.
    wipePlan() {
        const p = this.paths();
        if (!p.serverDir) throw new HttpErr(400, 'Не задана папка сервера (Настройки).');
        const dir = p.installDir;
        if (!dir) throw new HttpErr(400, 'Не удалось определить папку установки сервера.');
        if (path.parse(dir).root === dir) throw new HttpErr(400, 'Папка установки — корень диска. Удаление отменено: укажите папку сервера в настройках.');
        const plan = { installDir: dir, found: false, remove: [], keep: [] };
        let ents;
        try { ents = fs.readdirSync(dir, { withFileTypes: true }); } catch (e) { return plan; }
        const looksLikeServer = fs.existsSync(p.rustExe) || fs.existsSync(path.join(dir, 'RustDedicated_Data')) || fs.existsSync(path.join(dir, 'steamapps'));
        if (!looksLikeServer) return plan;     // сервера здесь нет — удалять нечего (защита от неверно указанной папки)
        plan.found = true;
        const root = this.backups.root, store = this.backups.storeDir();
        const protectedPaths = [[root, 'папка панели'], [store, 'хранилище бэкапов'], [p.steamDir, 'SteamCMD']].filter(x => x[0]);
        const scripts = same(dir, p.serverDir) ? /\.(bat|cmd|sh|ps1|lnk)$/i : null;
        for (const e of ents.sort((a, b) => a.name.localeCompare(b.name))) {
            const abs = path.join(dir, e.name);
            const hit = protectedPaths.find(([x]) => inside(x, abs));        // запись совпадает с защищённой папкой или содержит её
            if (hit) { plan.keep.push({ name: e.name, why: hit[1] }); continue; }
            if (scripts && e.isFile() && scripts.test(e.name)) { plan.keep.push({ name: e.name, why: 'файл запуска' }); continue; }
            plan.remove.push({ name: e.name, dir: e.isDirectory() });
        }
        return plan;
    }
    // o: { mode: 'delete'|'reinstall', backup: 'none'|'data'|'full', oxide }
    async reinstall(o) {
        o = o || {};
        const mode = o.mode === 'reinstall' ? 'reinstall' : 'delete';
        if (!BACKUP_MODES.includes(o.backup)) throw new HttpErr(400, 'Нужно выбрать: делать ли бэкап перед удалением.');
        if (this.proc.state !== 'stopped') throw new HttpErr(409, 'Сначала остановите сервер Rust.');
        if (this.job && this.job.st === 'run') throw new HttpErr(409, 'Сейчас выполняется другая операция.');
        const plan = this.wipePlan();
        await this.backups.lock('update', false);
        try { this._job('wipe', 'manual'); } catch (e) { this.backups.unlock(); throw e; }
        this.logCb = null;
        try {
            if (!plan.found) this._say('Установленный сервер в ' + plan.installDir + ' не найден — удалять нечего.');
            else {
                if (o.backup !== 'none') {
                    this._step(o.backup === 'full' ? 'Бэкап: вся папка сервера' : 'Бэкап: только данные (без файлов игры)');
                    const ex = o.backup === 'data' ? this._dataOnlyExclude() : [];
                    const r = await this.backups.create({ src: 'update', internal: true, note: 'перед удалением сервера' + (o.backup === 'data' ? ' (только данные)' : ''), force: true, save: false, wait: true, extraExclude: ex, log: (t) => this._say(t, { progress: true }) });
                    this._say('Бэкап создан: ' + r.id + ', ' + fmtSize(r.size));
                    if (this.cancelled) throw new Error('отменено');
                }
                this._step('Удаляю файлы сервера из ' + plan.installDir);
                let n = 0;
                for (const e of plan.remove) {
                    if (this.cancelled) throw new Error('отменено');
                    await fsp.rm(path.join(plan.installDir, e.name), { recursive: true, force: true, maxRetries: 5, retryDelay: 300 });
                    n++; this._say('Удалено: ' + e.name + (e.dir ? '/' : '') + ' (' + n + ' из ' + plan.remove.length + ')', { progress: true });
                }
                for (const k of plan.keep) this._say('Оставлено: ' + k.name + ' (' + k.why + ')');
            }
            this.checkInfo = null; this.db.setSetting('update_check', null);
        } catch (e) {
            const m = e instanceof HttpErr ? e.message : (e && e.code ? 'не удалось удалить ' + (e.path || '') + ' (' + e.code + ')' : (e && e.message || String(e)));
            this._say('ОШИБКА: ' + m);
            this.backups.unlock();
            this._finishJob('err', m);
            throw new HttpErr(500, m);
        }
        this.backups.unlock();
        if (mode === 'delete') { this._finishJob('ok', plan.found ? 'Сервер удалён.' : 'Удалять было нечего.'); return { ok: true }; }
        this._finishJob('ok', plan.found ? 'Сервер удалён, начинаю установку.' : 'Начинаю установку.');
        return await this.run({ what: 'all', backup: 'none', src: 'manual', oxide: !!o.oxide, save: false });
    }
    async _freeSpace(dir) {
        try {
            let d = dir;
            while (d && !fs.existsSync(d)) { const up = path.dirname(d); if (up === d) break; d = up; }
            const s = await fsp.statfs(d);
            return Number(s.bavail) * Number(s.bsize);
        } catch (e) { return null; }
    }
    close() { this.cancelled = true; if (this.child && this.child.pid) U.killTree(this.child.pid); }
    async _startBack() {
        this._step('Запускаю сервер');
        for (let i = 0; i < 50 && this.proc.rcon && this.proc.rcon.isOpen; i++) await new Promise(r => setTimeout(r, 100));
        const r = this.proc.start(true);
        if (r.ok) { this._say('Сервер запущен (PID ' + this.proc.pid + ').'); return ''; }
        this._say('Не удалось запустить сервер: ' + r.error);
        return 'Сервер не запустился: ' + r.error;
    }
    // исключения для «только данные»: файлы игры и сам SteamCMD (их можно скачать заново), всё остальное — сохраняется
    _dataOnlyExclude() {
        const p = this.paths();
        const rel = (a) => path.relative(p.serverDir, a).split(path.sep).join('/');
        const out = [];
        if (p.steamDir && inside(p.steamDir, p.serverDir) && !same(p.steamDir, p.serverDir)) out.push(rel(p.steamDir));
        if (p.installDir && inside(p.installDir, p.serverDir)) {
            const base = same(p.installDir, p.serverDir) ? '' : rel(p.installDir) + '/';
            for (const n of ['RustDedicated_Data', 'Bundles', 'steamapps', 'EasyAntiCheat', 'EasyAntiCheat_EOS', 'MonoBleedingEdge', '*.exe', '*.dll', '*.pdb']) out.push(base + n);
            // Oxide-dll'ы лежат в RustDedicated_Data/Managed — они тоже в исключении, но oxide/ (плагины, данные, конфиги) копируется
        }
        return out;
    }

    // ---- HTTP ----
    async handle(req, res) {
        const json = (c, o) => { res.writeHead(c, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' }); res.end(JSON.stringify(o)); };
        try {
            const u = new URL(req.url, 'http://localhost');
            const op = u.pathname.slice('/api/update/'.length);
            if (req.method === 'GET') {
                if (op === 'state') return json(200, this.state(u.searchParams.get('since')));
                if (op === 'job' || op === 'log') return json(200, this.jobLog(u.searchParams.get('id')));
                if (op === 'wipe-plan') return json(200, { ok: true, plan: this.wipePlan(), serverRunning: this.proc.state !== 'stopped' });
                throw new HttpErr(404, 'Неизвестная операция.');
            }
            if (req.method !== 'POST') throw new HttpErr(405, 'Метод не поддерживается.');
            if (req.headers['x-panel'] !== '1') throw new HttpErr(403, 'Forbidden');
            const body = await new Promise((resolve, reject) => {
                let n = 0; const ch = [];
                req.on('data', c => { n += c.length; if (n > 64 * 1024) { reject(new HttpErr(413, 'Слишком большой запрос.')); req.destroy(); } else ch.push(c); });
                req.on('end', () => { try { resolve(JSON.parse(Buffer.concat(ch).toString('utf8') || '{}')); } catch (e) { reject(new HttpErr(400, 'Некорректный запрос.')); } });
                req.on('error', reject);
            });
            const bg = (p) => { p.catch(e => U.log('[обновление] ' + (e && e.message))); };
            if (op === 'settings') return json(200, { ok: true, settings: this.setSettings(body.settings) });
            if (op === 'check') { const info = await this.check(); return json(200, { ok: true, check: info, status: this.status() }); }
            if (op === 'cancel') { this.cancel(); return json(200, { ok: true }); }
            if (op === 'install-steamcmd') {
                if (this.job && this.job.st === 'run') throw new HttpErr(409, 'Обновление уже выполняется.');
                if (this.backups.cur) throw new HttpErr(409, 'Сейчас выполняется операция с бэкапами.');
                this._job('steamcmd', 'manual');
                bg(this.installSteamcmd().then(() => this._finishJob('ok', 'SteamCMD установлен.'), (e) => { this._say('ОШИБКА: ' + e.message); this._finishJob('err', e.message); }));
                await new Promise(r => setTimeout(r, 50));
                return json(200, { ok: true });
            }
            if (op === 'reinstall') {
                if (body.confirm !== 'УДАЛИТЬ') throw new HttpErr(400, 'Нет подтверждения удаления.');
                if (!BACKUP_MODES.includes(body.backup)) throw new HttpErr(400, 'Нужно выбрать: делать ли бэкап перед удалением.');
                if (this.proc.state !== 'stopped') throw new HttpErr(409, 'Сначала остановите сервер Rust.');
                if (this.job && this.job.st === 'run') throw new HttpErr(409, 'Сейчас выполняется другая операция.');
                if (this.backups.cur) throw new HttpErr(409, 'Сейчас выполняется операция с бэкапами.');
                this.wipePlan();
                bg(this.reinstall({ mode: body.mode, backup: body.backup, oxide: body.oxide !== false }));
                await new Promise(r => setTimeout(r, 50));
                return json(200, { ok: true });
            }
            if (op === 'run') {
                if (body.confirm !== true) throw new HttpErr(400, 'Нет подтверждения обновления.');
                if (!BACKUP_MODES.includes(body.backup)) throw new HttpErr(400, 'Нужно выбрать: делать ли бэкап перед обновлением.');
                if (this.job && this.job.st === 'run') throw new HttpErr(409, 'Обновление уже выполняется.');
                const o = { what: body.what, backup: body.backup, onlyNeeded: !!body.onlyNeeded, src: 'manual', save: body.save !== false };
                // быстрые проверки — синхронно, чтобы ошибка попала в ответ, а не только в журнал
                const p = this.paths();
                if (!p.serverDir) throw new HttpErr(400, 'Не задана папка сервера (Настройки).');
                if (this.backups.cur) throw new HttpErr(409, 'Сейчас выполняется операция с бэкапами.');
                bg(this.run(o));
                await new Promise(r => setTimeout(r, 50));
                return json(200, { ok: true });
            }
            throw new HttpErr(404, 'Неизвестная операция.');
        } catch (e) {
            const err = e instanceof HttpErr ? e : new HttpErr(500, 'Ошибка: ' + (e && e.message));
            if (res.headersSent) { res.destroy(); return; }
            json(err.code, { ok: false, error: err.message });
        }
    }
}

module.exports = { Updater, parseBuildId, peFileVersion, cmpVer };
