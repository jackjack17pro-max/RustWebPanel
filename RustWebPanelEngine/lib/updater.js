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
const { tr, setLang } = require('./i18n');
const { ZipReader, safeParts } = require('./zip');
const { parse } = require('./startbat');
const U = require('./util');

const isWin = process.platform === 'win32';
const APP_ID = '258550';
// основной адрес — тот же, что на сайте Valve; запасной — старый CDN
const STEAMCMD_URLS = isWin ? ['https://client-update.steamstatic.com/installer/steamcmd.zip', 'https://steamcdn-a.akamaihd.net/client/installer/steamcmd.zip']
    : ['https://client-update.steamstatic.com/installer/steamcmd_linux.tar.gz', 'https://steamcdn-a.akamaihd.net/client/installer/steamcmd_linux.tar.gz'];
const OXIDE_API = process.env.RUSTPANEL_OXIDE_API || 'https://api.github.com/repos/OxideMod/Oxide.Rust/releases';
const CARBON_API = process.env.RUSTPANEL_CARBON_API || 'https://api.github.com/repos/CarbonCommunity/Carbon/releases/tags/';
const FRAMEWORKS = ['vanilla', 'oxide', 'carbon'];
const FW_NAME = { oxide: 'Oxide', carbon: 'Carbon' };
const UA = 'rust-webpanel';
const DEFAULTS = {
    steamDir: '',              // пусто — авто: <папка сервера>/steam
    installDir: '',            // пусто — авто: папка RustDedicated из строки запуска, иначе <папка сервера>/rustds
    branch: 'public',          // ветка Steam: public или имя бета-ветки (например, staging)
    branchPassword: '',
    validate: true,            // app_update ... validate: проверять и докачивать повреждённые файлы
    framework: 'oxide',        // vanilla — без модов; oxide или carbon — ставить и обновлять выбранный фреймворк вместе с сервером
    carbonChannel: 'production', // production — стабильная сборка Carbon, edge — свежая (обновляется с каждым коммитом)
    oxide: true,               // устарело: вычисляется из framework (оставлено для совместимости со старыми записями)
    oxideChannel: 'release',   // release — последний релиз, prerelease — включая предварительные
    checkOnStart: true,        // проверять наличие новых версий при запуске панели
    checkOnStart: true,        // проверять наличие новых версий при запуске панели
    startAfter: true,          // запустить сервер после обновления, если он был запущен
    scheduleBackup: 'data',    // бэкап перед обновлением по расписанию: none | data | full
    scheduleOnlyNeeded: true   // обновление по расписанию ничего не делает (и не перезапускает сервер), если новых версий нет
};
const BACKUP_MODES = ['none', 'data', 'full'];

const fwOf = (s) => FRAMEWORKS.includes(s.framework) ? s.framework : (s.oxide === false ? 'vanilla' : 'oxide');

class HttpErr extends Error { constructor(code, msg) { super(msg); this.code = code; } }
const fmtSize = (b) => { if (b < 1024) return b + ' ' + tr('updater_server.unit.b'); const u = [tr('updater_server.unit.kb'), tr('updater_server.unit.mb'), tr('updater_server.unit.gb'), tr('updater_server.unit.tb')]; let v = b / 1024, i = 0; while (v >= 1024 && i < u.length - 1) { v /= 1024; i++; } return v.toFixed(1).replace(/\.0$/, '').replace('.', tr('updater_server.dec')) + ' ' + u[i]; };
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

const STEAM_STATES = new Set(['0x3', '0x5', '0x11', '0x61', '0x81', '0x101']);

class Updater {
    // opts: { db, cfg, proc, backups }
    constructor(opts) {
        this.db = opts.db; this.cfg = opts.cfg; this.proc = opts.proc; this.backups = opts.backups;
        this.settings = Object.assign({}, DEFAULTS, this.db.getSetting('updater', {}));
        this.settings = this._clean(this.settings);
        // выбор фреймворка ещё не сохранялся (панель старой версии), а на диске стоит только Carbon — считаем выбранным его, чтобы не «переключить» на Oxide
        try { if (!FRAMEWORKS.includes((this.db.getSetting('updater', {}) || {}).framework) && this.activeFw() === 'carbon') { this.settings.framework = 'carbon'; this.settings.oxide = false; } } catch (e) { /* пути ещё не заданы */ }
        this.history = this.db.getSetting('update_jobs', []);
        if (!Array.isArray(this.history)) this.history = [];
        for (const j of this.history) if (j.st === 'run') { j.st = 'err'; j.result = tr('updater_server.interrupted'); }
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
            validate: s.validate !== false, framework: fwOf(s), oxide: fwOf(s) === 'oxide', carbonChannel: s.carbonChannel === 'edge' ? 'edge' : 'production', oxideChannel: s.oxideChannel === 'prerelease' ? 'prerelease' : 'release',
            checkOnStart: s.checkOnStart !== false, startAfter: s.startAfter !== false, scheduleBackup: BACKUP_MODES.includes(s.scheduleBackup) ? s.scheduleBackup : 'data', scheduleOnlyNeeded: s.scheduleOnlyNeeded !== false
        };
    }
    // После восстановления бэкапа на диске мог оказаться другой фреймворк (Oxide вместо Carbon и наоборот): выбор в настройках подстраиваем под него
    syncFramework() {
        const act = this.activeFw();
        if ((act === 'oxide' || act === 'carbon') && ['oxide', 'carbon'].includes(this.settings.framework) && act !== this.settings.framework) {
            this.setSettings({ framework: act });
        }
    }
    setSettings(body) {
        if (this.job && this.job.st === 'run') throw new HttpErr(409, tr('updater_server.m01'));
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
    // Carbon: папка carbon/managed с Carbon*.dll (или winhttp.dll рядом с папкой carbon). Версия — только та, что поставила панель.
    installedCarbon() {
        const p = this.paths();
        if (!p.installDir) return { exists: false, version: null, channel: null, at: null };
        const dir = path.join(p.installDir, 'carbon');
        let exists = false;
        try { exists = fs.readdirSync(path.join(dir, 'managed')).some(f => /^Carbon.*\.dll$/i.test(f)); } catch (e) { /* нет */ }
        if (!exists) exists = fs.existsSync(dir) && fs.existsSync(path.join(p.installDir, 'winhttp.dll'));
        if (!exists) return { exists: false, version: null, channel: null, at: null };
        const rec = this.db.getSetting('carbon_installed', null);
        return { exists: true, version: rec && rec.tag || null, channel: rec && rec.channel || null, at: rec && rec.at || null };
    }
    // какой фреймворк реально стоит на диске: 'oxide' | 'carbon' | 'none'. Если вдруг оба — тот, что выбран в настройках.
    activeFw() {
        const o = this.installedOxide().exists, c = this.installedCarbon().exists;
        if (o && c) return this.settings.framework === 'carbon' ? 'carbon' : 'oxide';
        return o ? 'oxide' : c ? 'carbon' : 'none';
    }
    status() {
        const p = this.paths();
        const rust = this.installedRust(), oxide = this.installedOxide(), carbon = this.installedCarbon(), c = this.checkInfo;
        const out = {
            paths: p, steamcmd: this.available(), rust, oxide, carbon, framework: this.settings.framework, active: this.activeFw(), check: c,
            rustNew: !!(c && c.rust && rust.buildid && c.rust.buildid !== rust.buildid),
            oxideNew: !!(c && c.oxide && c.oxide.tag && (!oxide.exists || !oxide.version || cmpVer(oxide.version, c.oxide.tag) < 0)),
            carbonNew: !!(c && c.carbon && c.carbon.tag && (!carbon.exists || !carbon.version || carbon.version !== c.carbon.tag || carbon.channel !== c.carbon.channel)),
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
        try { this.db.setSetting('update_jobs', this.history); } catch (e) { U.log(tr('updater_server.logSave', { msg: e.message })); }
        U.log(tr(st === 'ok' ? 'updater_server.logDone' : 'updater_server.logErr', { result }));
    }
    cancel() {
        if (!this.job || this.job.st !== 'run') throw new HttpErr(409, tr('updater_server.m02'));
        this.cancelled = true;
        this._say(tr('updater_server.m20'));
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
        if (!h) throw new HttpErr(404, tr('updater_server.m03'));
        return { ok: true, lines: h.lines || [] };
    }

    // ---- SteamCMD ----
    async _exec(exe, args, cwd, onLine) {
        const out = [];
        const code = await new Promise((resolve) => {
            let child;
            try { child = cp.spawn(exe, args, { cwd, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] }); }
            catch (e) { onLine(tr('updater_server.spawnFail', { msg: e.message })); resolve(-1); return; }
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
            const to = setTimeout(() => { onLine(tr('updater_server.timeout3h')); U.killTree(child.pid); }, 3 * 3600e3);
            child.on('error', (e) => onLine(tr('updater_server.procErr', { msg: e.message })));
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
            const stKey = 'updater_server.steamState.' + code.toLowerCase();
            const stName = STEAM_STATES.has(code.toLowerCase()) ? tr(stKey) : m[1].trim();
            this._say(tr('updater_server.steamProgress', { state: stName, pct }), { progress: true });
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
                if (prev && now > prev.t && size >= prev.size) { const v = (size - prev.size) * 1000 / (now - prev.t); if (v > 0) speed = ', ' + tr('updater_server.perSec', { size: fmtSize(Math.round(v)) }); }
                prev = { t: now, size };
                // процент от самого SteamCMD (если он давно что-то присылал) не затираем меньшим значением
                // процент только растёт (иначе полоса прыгает туда-обратно между данными SteamCMD и манифеста); 0% не показываем — пока данных нет, полоса «бегает» без заполнения
                if (pct !== null && pct > 0 && pct > (this.job.percent || 0)) this.job.percent = pct;
                const sec = Math.round((now - t0) / 1000);
                this._say(tr('updater_server.onDisk', { label, size: fmtSize(size), pct: this.job.percent != null ? ' (' + this.job.percent + '%)' : '', speed, time: Math.floor(sec / 60) + ':' + String(sec % 60).padStart(2, '0') }), { progress: true });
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
                this._say(tr('updater_server.stateRetry', { n: stateTries }));
                for (let i = 0; i < 4 && !this.cancelled; i++) await new Promise(r => setTimeout(r, 1000));
                if (this.cancelled) break;
            } else if (netErr) {
                const wait = 5 * attempt;
                this._say(tr('updater_server.noSteam', { n: attempt, total: retries, wait }));
                for (let i = 0; i < wait && !this.cancelled; i++) await new Promise(r => setTimeout(r, 1000));
                if (this.cancelled) break;
            } else this._say(tr('updater_server.selfUpd', { n: attempt }));
        }
        return last;
    }
    async installSteamcmd() {
        const p = this.paths();
        if (!p.steamDir) throw new HttpErr(400, tr('updater_server.m04'));
        await fsp.mkdir(p.steamDir, { recursive: true });
        const tmp = path.join(p.steamDir, isWin ? 'steamcmd.zip.part' : 'steamcmd.tar.gz.part');
        this._step(tr('updater_server.m25'));
        let dlErr = null;
        for (const u of STEAMCMD_URLS) {
            try { await this._download(u, tmp, 'SteamCMD'); dlErr = null; break; }
            catch (e) { dlErr = e; if (this.cancelled) throw e; this._say(tr('updater_server.steamDlFail', { host: new URL(u).host, msg: e.message })); }
        }
        if (dlErr) throw dlErr;
        this._step(tr('updater_server.m26'));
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
                if (r.code !== 0) throw new Error(tr('updater_server.untar', { code: r.code }));
            }
        } finally { await fsp.rm(tmp, { force: true }).catch(() => {}); }
        if (!fs.existsSync(p.steamExe)) throw new Error(tr('updater_server.noExe', { name: path.basename(p.steamExe) }));
        this._say(tr('updater_server.steamInst', { dir: p.steamDir }));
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
                    if (h.digest('hex') !== expectSha256.toLowerCase()) { await fsp.rm(dest, { force: true }).catch(() => {}); throw Object.assign(new Error(tr('updater_server.sha', { label })), { fatal: true }); }
                }
                const size = (await fsp.stat(dest)).size;
                this._say(tr(expectSha256 ? 'updater_server.dlOkSha' : 'updater_server.dlOk', { label, size: fmtSize(size) }));
                if (this.job) this.job.percent = null;
                return;
            } catch (e) {
                lastErr = e.message;
                if (this.cancelled) { await fsp.rm(dest, { force: true }).catch(() => {}); throw new Error(tr('updater_server.m33')); }
                if (e.fatal || i === tries) { await fsp.rm(dest, { force: true }).catch(() => {}); throw e; }
                const wait = 2 * i;
                this._say(tr('updater_server.dlRetry', { label, msg: e.message, i, total: tries - 1, wait }));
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
            if (!res.ok || !res.body) throw Object.assign(new Error(tr('updater_server.srvAnswer', { label, code: res.status })), { fatal: res.status >= 400 && res.status < 500 });
            if (offset > 0 && res.status !== 206) offset = 0;                 // сервер не умеет докачку — начинаем сначала
            const len = parseInt(res.headers.get('content-length'), 10) || 0;
            const total = len ? offset + len : 0;
            let got = offset, lastSay = 0;
            const rs = Readable.fromWeb(res.body);
            rs.on('data', (c) => {
                got += c.length;
                const now = Date.now();
                if (now - lastSay > 500) { lastSay = now; if (total && this.job) this.job.percent = Math.round(got * 100 / total); this._say(tr(total ? 'updater_server.gotOf' : 'updater_server.got', { label, got: fmtSize(got), total: total ? fmtSize(total) : '' }), { progress: true }); }
            });
            await pipeline(rs, fs.createWriteStream(dest, { flags: offset > 0 ? 'a' : 'w' })).catch((e) => { throw new Error(tr(e && e.message ? 'updater_server.connLostMsg' : 'updater_server.connLost', { label, msg: e && e.message })); });
            if (total && got !== total) throw new Error(tr('updater_server.partial', { label, got: fmtSize(got), total: fmtSize(total) }));
        } catch (e) {
            if (this.cancelled) throw new Error(tr('updater_server.m33'));
            throw new Error(e.name === 'AbortError' ? tr('updater_server.dlTimeout', { label }) : (e.cause && e.cause.message ? e.message + ' (' + e.cause.message + ')' : e.message));
        } finally { clearTimeout(timer); this.abort = null; }
    }
    async _downloadCurl(url, dest, label) {
        this._say(tr('updater_server.tryCurl', { label }));
        await fsp.rm(dest, { force: true }).catch(() => {});
        const r = await this._exec('curl', ['-L', '--fail', '--silent', '--show-error', '--retry', '3', '-A', UA, '-o', dest, url], path.dirname(dest), (l) => this._say(label + ': ' + l));
        if (r.code !== 0) throw new Error(tr(r.text ? 'updater_server.curlMsg' : 'updater_server.curl', { label, code: r.code, msg: r.text ? r.text.split('\n').pop() : '' }));
    }
    async _json(url) {
        const res = await fetch(url, { headers: { 'User-Agent': UA, Accept: 'application/vnd.github+json' }, signal: AbortSignal.timeout(30000) });
        if (!res.ok) throw new Error(tr(res.status === 403 ? 'updater_server.gh403' : 'updater_server.gh', { code: res.status }));
        return res.json();
    }

    // ---- проверка версий ----
    async _latestOxide() {
        const list = this.settings.oxideChannel === 'prerelease' ? await this._json(OXIDE_API + '?per_page=10') : [await this._json(OXIDE_API + '/latest')];
        const rel = (Array.isArray(list) ? list : []).find(r => r && !r.draft && Array.isArray(r.assets));
        if (!rel) throw new Error(tr('updater_server.m34'));
        const zips = rel.assets.filter(a => /\.zip$/i.test(a.name) && /rust/i.test(a.name));
        const asset = isWin ? zips.find(a => !/linux/i.test(a.name)) : zips.find(a => /linux/i.test(a.name));
        if (!asset) throw new Error(tr('updater_server.noAsset', { tag: rel.tag_name, os: isWin ? 'Windows' : 'Linux' }));
        const sha = /^sha256:([0-9a-f]{64})$/i.exec(asset.digest || '');
        return { tag: String(rel.tag_name).replace(/^v/i, ''), published: Date.parse(rel.published_at) || null, prerelease: !!rel.prerelease, asset: asset.name, url: asset.browser_download_url, size: asset.size || 0, sha256: sha ? sha[1] : null };
    }
    async _latestCarbon() {
        const ch = this.settings.carbonChannel === 'edge' ? 'edge' : 'production';
        const rel = await this._json(CARBON_API + ch + '_build');
        if (!rel || !Array.isArray(rel.assets)) throw new Error(tr('updater_server.carbNoRel'));
        const osn = isWin ? 'Windows' : 'Linux';
        const list = rel.assets.filter(a => new RegExp('^Carbon\\.' + osn + '\\.(Release|Debug)\\.zip$', 'i').test(a.name));
        const asset = list.find(a => /\.Release\.zip$/i.test(a.name)) || list[0];
        if (!asset) throw new Error(tr('updater_server.noAsset', { tag: rel.tag_name, os: osn }));
        const m = /v?(\d+\.\d+\.\d+)/.exec(String(rel.name || ''));
        const sha = /^sha256:([0-9a-f]{64})$/i.exec(asset.digest || '');
        return { tag: m ? m[1] : String(rel.tag_name), published: Date.parse(asset.updated_at || rel.published_at) || null, prerelease: ch === 'edge', channel: ch, asset: asset.name, url: asset.browser_download_url, size: asset.size || 0, sha256: sha ? sha[1] : null };
    }
    async _latestRust() {
        const p = this.paths();
        if (!this.available()) throw new Error(tr('updater_server.m35'));
        const r = await this._steamRun(['+login', 'anonymous', '+app_info_update', '1', '+app_info_print', APP_ID, '+quit'], () => {}, 3);
        const b = parseBuildId(r.text, this.settings.branch);
        if (!b) throw new Error(tr(r.code ? 'updater_server.verFailCode' : 'updater_server.verFail', { code: r.code }));
        return b;
    }
    async check() {
        if (this.job && this.job.st === 'run') throw new HttpErr(409, tr('updater_server.m05'));
        return this._check();
    }
    async _check() {
        const info = { at: Date.now(), rust: null, oxide: null, carbon: null, errors: {} };
        const run = async (k, f) => { try { info[k] = await f(); } catch (e) { info.errors[k] = e && e.message || String(e); } };
        const fw = this.settings.framework, onDisk = this.activeFw();
        const jobs = [run('rust', () => this._latestRust())];
        if (fw === 'oxide' || onDisk === 'oxide' || fw === 'vanilla' && onDisk === 'none') jobs.push(run('oxide', () => this._latestOxide()));
        if (fw === 'carbon' || onDisk === 'carbon') jobs.push(run('carbon', () => this._latestCarbon()));
        await Promise.all(jobs);
        this.checkInfo = info;
        this.db.setSetting('update_check', info);
        return info;
    }

    // ---- установка Oxide / Carbon (оба — zip-архив, распаковывается в папку сервера с сохранением структуры) ----
    async _installMod(fw, mi) {
        const p = this.paths(), nm = FW_NAME[fw];
        const tmpDir = path.join(p.installDir, '.panel-' + fw + '-tmp');
        await fsp.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
        await fsp.mkdir(tmpDir, { recursive: true });
        const zipPath = path.join(tmpDir, mi.asset);
        const keepRe = fw === 'carbon' ? /^carbon\/(configs|data|plugins|lang|logs|profiles)\//i : /^oxide\/(config|data|plugins|lang)\//i;
        try {
            this._step(tr('updater_server.dl' + nm, { tag: mi.tag }), 0);
            await this._download(mi.url, zipPath, mi.asset, mi.sha256);
            this._step(tr('updater_server.inst' + nm, { tag: mi.tag }));
            this.touched = true;
            const z = await ZipReader.open(zipPath);
            let n = 0, kept = 0; const files = [];
            try {
                for (const e of z.entries) {
                    if (e.isDir || e.isLink) continue;
                    const parts = safeParts(e.name);
                    if (!parts || !parts.length) continue;
                    const rel = parts.join('/');
                    const dst = path.join(p.installDir, ...parts);
                    if (!inside(dst, p.installDir)) continue;
                    // настройки, данные и плагины пользователя не перезаписываем, если файл уже есть
                    if (keepRe.test(rel) && fs.existsSync(dst)) { kept++; continue; }
                    await fsp.mkdir(path.dirname(dst), { recursive: true });
                    const part = dst + '.panel-new';
                    await z.extract(e, part);
                    if (e.mtime) { const t = new Date(e.mtime); await fsp.utimes(part, t, t).catch(() => {}); }
                    try { await fsp.rename(part, dst); }
                    catch (err) { if (isWin && (err.code === 'EPERM' || err.code === 'EEXIST')) { await fsp.rm(dst, { force: true }); await fsp.rename(part, dst); } else throw err; }
                    n++; if (files.length < 6000) files.push(rel);
                }
            } finally { await z.close(); }
            if (!n) throw new Error(tr('updater_server.m36'));
            this._say(tr(fw === 'carbon' ? (kept ? 'updater_server.carbWrittenKept' : 'updater_server.carbWritten') : (kept ? 'updater_server.oxWrittenKept' : 'updater_server.oxWritten'), { tag: mi.tag, n, kept }));
            if (fw === 'carbon') {
                this.db.setSetting('carbon_installed', { tag: mi.tag, at: Date.now(), asset: mi.asset, channel: mi.channel, files });
                if (!isWin) this._say(tr('updater_server.carbLinux'));
            } else this.db.setSetting('oxide_installed', { tag: mi.tag, at: Date.now(), asset: mi.asset, fileVer: peFileVersion(path.join(p.installDir, 'RustDedicated_Data', 'Managed', 'Oxide.Core.dll')), files });
        } finally { await fsp.rm(tmpDir, { recursive: true, force: true }).catch(() => {}); }
    }
    // Удаление фреймворка при переходе на другой. Плагины, настройки и данные пользователя (oxide/ или carbon/ plugins, config(s), data, lang) остаются.
    async _removeMod(fw) {
        const p = this.paths(); let n = 0;
        const rm = async (abs) => { try { if (fs.existsSync(abs)) { await fsp.rm(abs, { recursive: true, force: true, maxRetries: 5, retryDelay: 300 }); n++; } } catch (e) { this._say(tr('updater_server.rmModFail', { path: path.relative(p.installDir, abs), msg: e.code || e.message })); } };
        if (fw === 'oxide') {
            const mg = path.join(p.installDir, 'RustDedicated_Data', 'Managed');
            let list = []; try { list = fs.readdirSync(mg); } catch (e) { /* нет */ }
            for (const f of list) if (/^Oxide\..*\.dll$/i.test(f) || /^Oxide\./i.test(f)) await rm(path.join(mg, f));
            this.db.setSetting('oxide_installed', null);
        } else {
            const rec = this.db.getSetting('carbon_installed', null);
            const user = /^carbon\/(configs|data|plugins|lang|logs|profiles)\//i;
            for (const rel of (rec && Array.isArray(rec.files) ? rec.files : [])) { if (user.test(rel) || rel.split('/').includes('..')) continue; await rm(path.join(p.installDir, ...rel.split('/'))); }
            for (const f of ['winhttp.dll', 'doorstop_config.ini', 'libdoorstop.so', '.doorstop_version']) await rm(path.join(p.installDir, f));
            for (const d of ['managed', 'native', 'tools', 'extensions', 'modules']) await rm(path.join(p.installDir, 'carbon', d));
            this.db.setSetting('carbon_installed', null);
        }
        this._say(tr('updater_server.rmMod', { name: FW_NAME[fw], n }));
    }
    // копия плагинов (*.cs) из папки прежнего фреймворка в папку нового; уже существующие файлы не трогаем
    _carryPlugins(from) {
        const p = this.paths(), to = from === 'oxide' ? 'carbon' : 'oxide';
        const src = path.join(p.installDir, from, 'plugins'), dst = path.join(p.installDir, to, 'plugins');
        let n = 0;
        try {
            for (const f of fs.readdirSync(src)) {
                if (!/\.cs$/i.test(f)) continue;
                const d = path.join(dst, f); if (fs.existsSync(d)) continue;
                fs.mkdirSync(dst, { recursive: true }); fs.copyFileSync(path.join(src, f), d); n++;
            }
        } catch (e) { /* плагинов нет */ }
        if (n) this._say(tr('updater_server.carried', { n, from: FW_NAME[from], to: FW_NAME[to] }));
    }

    // ---- главная операция ----
    // o: { what: 'all'|'rust'|'mod', framework: 'oxide'|'carbon'|'vanilla' (по умолчанию из настроек), backup: 'none'|'data'|'full', onlyNeeded, src: 'manual'|'schedule', save (server.save перед остановкой) }
    async run(o) {
        o = o || {};
        const what = ['all', 'rust', 'mod'].includes(o.what === 'oxide' ? 'mod' : o.what) ? (o.what === 'oxide' ? 'mod' : o.what) : 'all';
        if (!BACKUP_MODES.includes(o.backup)) throw new HttpErr(400, tr('updater_server.m06'));
        const p = this.paths();
        if (!p.serverDir) throw new HttpErr(400, tr('updater_server.m04'));
        if (!fs.existsSync(p.serverDir)) throw new HttpErr(400, tr('updater_server.noServerDir', { dir: p.serverDir }));
        if (this.job && this.job.st === 'run') throw new HttpErr(409, tr('updater_server.m07'));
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
            const fw = FRAMEWORKS.includes(o.framework) ? o.framework : (o.oxide !== undefined ? (o.oxide ? 'oxide' : 'vanilla') : this.settings.framework);
            const modOn = fw !== 'vanilla', nm = FW_NAME[fw] || '';
            const rustDo = what !== 'mod', modDo = what !== 'rust' && modOn;
            if (what === 'mod' && !modOn) throw new Error(tr('updater_server.m37'));
            // переход Oxide <-> Carbon: на диске стоит другой фреймворк
            const other = fw === 'oxide' ? 'carbon' : fw === 'carbon' ? 'oxide' : null;
            const switching = modDo && other && (other === 'oxide' ? this.installedOxide().exists : this.installedCarbon().exists) ? other : null;

            // 1) что нужно обновлять
            let needRust = rustDo || switching === 'oxide', needMod = modDo, mi = null;
            const forceValidate = switching === 'oxide';     // Oxide подменяет Assembly-CSharp.dll: при уходе с него файлы игры нужно проверить и восстановить
            const rust0 = this.installedRust();
            if (rustDo && !this.available()) { this._step(tr('updater_server.m27')); await this.installSteamcmd(); }
            if (o.onlyNeeded) {
                this._step(tr('updater_server.m28'));
                const c = await this._check().catch((e) => { throw new Error(tr('updater_server.checkFail', { msg: e.message })); });
                if (rustDo) {
                    if (!c.rust) throw new Error(tr('updater_server.verRust', { msg: c.errors.rust || tr('updater_server.unknownErr') }));
                    needRust = !rust0.exists || rust0.buildid !== c.rust.buildid;
                }
                if (modDo) {
                    if (!c[fw]) throw new Error(tr('updater_server.ver' + nm, { msg: c.errors[fw] || tr('updater_server.unknownErr') }));
                    mi = c[fw];
                    if (fw === 'carbon') { const ic = this.installedCarbon(); needMod = needRust || !ic.exists || !ic.version || ic.version !== mi.tag || ic.channel !== mi.channel; }
                    else { const io = this.installedOxide(); needMod = needRust || !io.exists || !io.version || cmpVer(io.version, mi.tag) < 0; }
                    if (switching) needMod = true;
                }
                if (!needRust && !needMod) {
                    this._say(tr('updater_server.m21'));
                    result = tr('updater_server.noUpdates');
                    this.backups.unlock();
                    this._finishJob('ok', result);
                    return { ok: true, skipped: true, result };
                }
            } else if (modDo) needMod = true;
            // после обновления Rust файлы Oxide затираются оригинальными — Oxide нужно ставить заново (Carbon ставим заново для надёжности)
            if (needRust && modDo) needMod = true;
            if (needMod) {
                if (!mi) { this._step(tr('updater_server.m29')); mi = fw === 'carbon' ? await this._latestCarbon() : await this._latestOxide(); }
                this._say(nm + ': ' + mi.tag + ' (' + mi.asset + ')');
                if (switching) this._say(tr('updater_server.switching', { from: FW_NAME[switching], to: nm }));
            }
            this._say(tr('updater_server.plan', { list: [needRust ? tr(rust0.exists ? 'updater_server.planUpdRust' : 'updater_server.planInstRust') : null, needMod ? tr('updater_server.plan' + nm, { tag: mi.tag }) : null].filter(Boolean).join(', ') }));

            // место на диске
            if (needRust) {
                const free = await this._freeSpace(p.installDir);
                const need = (rust0.exists ? 3 : 12) * 1073741824;
                if (free !== null && free < need) throw new Error(tr('updater_server.lowDisk', { free: fmtSize(free), need: fmtSize(need) }));
            }

            // 2) бэкап
            if (o.backup !== 'none') {
                this._step(tr(o.backup === 'full' ? 'updater_server.bkFull' : 'updater_server.bkData'));
                const ex = o.backup === 'data' ? this._dataOnlyExclude() : [];
                const r = await this.backups.create({ src: 'update', internal: true, note: tr(o.backup === 'data' ? 'updater_server.noteUpdData' : 'updater_server.noteUpd'), force: true, save: o.save !== false, wait: true, extraExclude: ex, log: (t) => this._say(t, { progress: true }) });
                this._say(tr(r.skipped.length ? 'updater_server.bkDoneSkip' : 'updater_server.bkDone', { id: r.id, size: fmtSize(r.size), n: r.skipped.length }));
                if (this.cancelled) throw new Error(tr('updater_server.m33'));
            }

            // 3) остановка сервера
            if (this.proc.state !== 'stopped') {
                this._step(tr('updater_server.m30'));
                await this.proc.stop({ save: o.save !== false });
                if (this.proc.state !== 'stopped') throw new Error(tr('updater_server.m38'));
                stopped = true;
                this._say(tr('updater_server.m22'));
            }
            if (this.cancelled) throw new Error(tr('updater_server.m33'));

            // 4) Rust через SteamCMD
            const parts = [];
            if (needRust) {
                this.touched = true;
                await fsp.mkdir(p.installDir, { recursive: true });
                this._steamCode = null;
                this._step(tr(rust0.exists ? 'updater_server.stepUpdRust' : 'updater_server.stepInstRust'));
                const app = APP_ID + (this.settings.branch !== 'public' ? ' -beta ' + this.settings.branch + (this.settings.branchPassword ? ' -betapassword ' + this.settings.branchPassword : '') : (rust0.branch && rust0.branch !== 'public' ? ' -beta public' : ''));
                if (p.steamDir && inside(p.steamDir, p.installDir)) throw new Error(tr('updater_server.steamInside', { steam: p.steamDir, inst: p.installDir, ex: path.join(path.dirname(p.installDir), 'steam') }));
                const args = ['+@ShutdownOnFailedCommand', '1', '+@NoPromptForPassword', '1', '+force_install_dir', p.installDir, '+login', 'anonymous', '+app_update', app + (this.settings.validate || forceValidate ? ' validate' : ''), '+quit'];
                const stopWatch = this._watchDisk(p.installDir, 'Rust');
                let r;
                try { r = await this._steamRun(args, (l) => this._steamLine(l.replace(this.settings.branchPassword || '\u0000', '***')), 5); } finally { stopWatch(); }
                if (this.cancelled) throw new Error(tr('updater_server.m33'));
                if (r.code !== 0) {
                    const err = /(Error!|ERROR!)[^\n]*/i.exec(r.text);
                    throw new Error(tr(err ? 'updater_server.steamExitMsg' : 'updater_server.steamExit', { code: r.code, msg: err ? err[0] : '' }) + (/state is 0x[0-9a-f]+ after update job/i.test(r.text) ? ' ' + tr('updater_server.steamExitHint') : '') + ' ' + tr('updater_server.seeLog'));
                }
                if (/Please set the game install path/i.test(r.text)) throw new Error(tr('updater_server.steamRejected', { dir: p.installDir }));
                const after = this.installedRust();
                if (!after.exists) throw new Error(tr('updater_server.noRustDed', { dir: p.installDir }));
                parts.push(after.buildid ? tr('updater_server.partBuild', { id: after.buildid }) : tr('updater_server.partUpdated'));
            }

            // 5) Oxide
            if (needMod) {
                if (switching) { await this._removeMod(switching); this._carryPlugins(switching); }
                await this._installMod(fw, mi); parts.push(nm + ' ' + mi.tag);
                try { if (this.afterOxide) this.afterOxide((t) => this._say(t)); } catch (e) { this._say(tr('updater_server.pluginsNotCopied', { msg: e.message })); }
            }

            result = tr(rust0.exists || !needRust ? 'updater_server.resUpdated' : 'updater_server.resInstalled', { list: parts.join(', ') });
            // повторная проверка версий: виджеты «Сервер Rust» и «Oxide» должны сразу показать «актуальная версия»
            this._step(tr('updater_server.m31'));
            try {
                const c = await this._check();
                const bad = Object.keys(c.errors || {});
                if (bad.length) this._say(tr('updater_server.recheckFail', { list: bad.map(k => k + ': ' + c.errors[k]).join('; ') }));
            } catch (e) { this.checkInfo = null; this.db.setSetting('update_check', null); }
        } catch (e) {
            const m = e instanceof HttpErr ? e.message : (e && e.message || String(e));
            this._say(tr('updater_server.errorPrefix', { msg: m }));
            if (stopped && this.settings.startAfter) {
                if (!this.touched) await this._startBack(wasRunning);
                else this._say(tr('updater_server.m23'));
            }
            this.backups.unlock();
            this._finishJob('err', this.cancelled ? tr('updater_server.userCancel') : m);
            throw new HttpErr(500, this.cancelled ? tr('updater_server.userCancel') : m);
        }
        // 6) возвращаем сервер (замок снимаем до запуска — запуск от него не зависит)
        this.backups.unlock();
        let startMsg = '';
        if (stopped && this.settings.startAfter) startMsg = await this._startBack(wasRunning);
        else if (stopped) this._say(tr('updater_server.m24'));
        this._finishJob(startMsg ? 'err' : 'ok', result + (startMsg ? ' ' + startMsg : ''));
        if (startMsg) throw new HttpErr(500, this.job.result);
        return { ok: true, result };
    }
    // ---- удаление и переустановка сервера ----
    // Что будет удалено: всё содержимое папки установки (игра, мир, игроки, Oxide), кроме самой панели, хранилища бэкапов, SteamCMD
    // и (если игра лежит прямо в папке сервера) файлов запуска *.bat / *.cmd / *.sh.
    wipePlan() {
        const p = this.paths();
        if (!p.serverDir) throw new HttpErr(400, tr('updater_server.m04'));
        const dir = p.installDir;
        if (!dir) throw new HttpErr(400, tr('updater_server.m08'));
        if (path.parse(dir).root === dir) throw new HttpErr(400, tr('updater_server.m09'));
        const plan = { installDir: dir, found: false, remove: [], keep: [] };
        let ents;
        try { ents = fs.readdirSync(dir, { withFileTypes: true }); } catch (e) { return plan; }
        const looksLikeServer = fs.existsSync(p.rustExe) || fs.existsSync(path.join(dir, 'RustDedicated_Data')) || fs.existsSync(path.join(dir, 'steamapps'));
        if (!looksLikeServer) return plan;     // сервера здесь нет — удалять нечего (защита от неверно указанной папки)
        plan.found = true;
        const root = this.backups.root, store = this.backups.storeDir();
        const protectedPaths = [[root, tr('updater_server.why.panel')], [store, tr('updater_server.why.backups')], [p.steamDir, tr('updater_server.why.steamcmd')]].filter(x => x[0]);
        const scripts = same(dir, p.serverDir) ? /\.(bat|cmd|sh|ps1|lnk)$/i : null;
        for (const e of ents.sort((a, b) => a.name.localeCompare(b.name))) {
            const abs = path.join(dir, e.name);
            const hit = protectedPaths.find(([x]) => inside(x, abs));        // запись совпадает с защищённой папкой или содержит её
            if (hit) { plan.keep.push({ name: e.name, why: hit[1] }); continue; }
            if (scripts && e.isFile() && scripts.test(e.name)) { plan.keep.push({ name: e.name, why: tr('updater_server.why.script') }); continue; }
            plan.remove.push({ name: e.name, dir: e.isDirectory() });
        }
        return plan;
    }
    // o: { mode: 'delete'|'reinstall', backup: 'none'|'data'|'full', framework }
    async reinstall(o) {
        o = o || {};
        const mode = o.mode === 'reinstall' ? 'reinstall' : 'delete';
        if (!BACKUP_MODES.includes(o.backup)) throw new HttpErr(400, tr('updater_server.m10'));
        if (this.proc.state !== 'stopped') throw new HttpErr(409, tr('updater_server.m11'));
        if (this.job && this.job.st === 'run') throw new HttpErr(409, tr('updater_server.m12'));
        const plan = this.wipePlan();
        await this.backups.lock('update', false);
        try { this._job('wipe', 'manual'); } catch (e) { this.backups.unlock(); throw e; }
        this.logCb = null;
        try {
            if (!plan.found) this._say(tr('updater_server.noInstalled', { dir: plan.installDir }));
            else {
                if (o.backup !== 'none') {
                    this._step(tr(o.backup === 'full' ? 'updater_server.bkFull' : 'updater_server.bkData'));
                    const ex = o.backup === 'data' ? this._dataOnlyExclude() : [];
                    const r = await this.backups.create({ src: 'update', internal: true, note: tr(o.backup === 'data' ? 'updater_server.noteDelData' : 'updater_server.noteDel'), force: true, save: false, wait: true, extraExclude: ex, log: (t) => this._say(t, { progress: true }) });
                    this._say(tr('updater_server.bkDone', { id: r.id, size: fmtSize(r.size) }));
                    if (this.cancelled) throw new Error(tr('updater_server.m33'));
                }
                this._step(tr('updater_server.deleting', { dir: plan.installDir }));
                let n = 0;
                for (const e of plan.remove) {
                    if (this.cancelled) throw new Error(tr('updater_server.m33'));
                    await fsp.rm(path.join(plan.installDir, e.name), { recursive: true, force: true, maxRetries: 5, retryDelay: 300 });
                    n++; this._say(tr('updater_server.deleted', { name: e.name + (e.dir ? '/' : ''), n, total: plan.remove.length }), { progress: true });
                }
                for (const k of plan.keep) this._say(tr('updater_server.kept', { name: k.name, why: k.why }));
            }
            this.checkInfo = null; this.db.setSetting('update_check', null);
        } catch (e) {
            const m = e instanceof HttpErr ? e.message : (e && e.code ? tr('updater_server.rmFail', { path: e.path || '', code: e.code }) : (e && e.message || String(e)));
            this._say(tr('updater_server.errorPrefix', { msg: m }));
            this.backups.unlock();
            this._finishJob('err', m);
            throw new HttpErr(500, m);
        }
        this.backups.unlock();
        if (mode === 'delete') { this._finishJob('ok', tr(plan.found ? 'updater_server.deletedOk' : 'updater_server.nothingToDel')); return { ok: true }; }
        this._finishJob('ok', tr(plan.found ? 'updater_server.delThenInst' : 'updater_server.startInst'));
        this.db.setSetting('oxide_installed', null); this.db.setSetting('carbon_installed', null);
        return await this.run({ what: 'all', backup: 'none', src: 'manual', framework: o.framework, save: false });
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
        this._step(tr('updater_server.m32'));
        for (let i = 0; i < 50 && this.proc.rcon && this.proc.rcon.isOpen; i++) await new Promise(r => setTimeout(r, 100));
        const r = this.proc.start(true);
        if (r.ok) { this._say(tr('updater_server.started', { pid: this.proc.pid })); return ''; }
        this._say(tr('updater_server.startFail', { msg: r.error }));
        return tr('updater_server.notStarted', { msg: r.error });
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
        setLang(req.headers['x-lang']);
        const json = (c, o) => { res.writeHead(c, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' }); res.end(JSON.stringify(o)); };
        try {
            const u = new URL(req.url, 'http://localhost');
            const op = u.pathname.slice('/api/update/'.length);
            if (req.method === 'GET') {
                if (op === 'state') return json(200, this.state(u.searchParams.get('since')));
                if (op === 'job' || op === 'log') return json(200, this.jobLog(u.searchParams.get('id')));
                if (op === 'wipe-plan') return json(200, { ok: true, plan: this.wipePlan(), serverRunning: this.proc.state !== 'stopped' });
                throw new HttpErr(404, tr('updater_server.m13'));
            }
            if (req.method !== 'POST') throw new HttpErr(405, tr('updater_server.m14'));
            if (req.headers['x-panel'] !== '1') throw new HttpErr(403, 'Forbidden');
            const body = await new Promise((resolve, reject) => {
                let n = 0; const ch = [];
                req.on('data', c => { n += c.length; if (n > 64 * 1024) { reject(new HttpErr(413, tr('updater_server.m15'))); req.destroy(); } else ch.push(c); });
                req.on('end', () => { try { resolve(JSON.parse(Buffer.concat(ch).toString('utf8') || '{}')); } catch (e) { reject(new HttpErr(400, tr('updater_server.m16'))); } });
                req.on('error', reject);
            });
            const bg = (p) => { p.catch(e => U.log(tr('updater_server.logGeneric', { msg: e && e.message }))); };
            if (op === 'settings') return json(200, { ok: true, settings: this.setSettings(body.settings) });
            if (op === 'check') { const info = await this.check(); return json(200, { ok: true, check: info, status: this.status() }); }
            if (op === 'cancel') { this.cancel(); return json(200, { ok: true }); }
            if (op === 'install-steamcmd') {
                if (this.job && this.job.st === 'run') throw new HttpErr(409, tr('updater_server.m07'));
                if (this.backups.cur) throw new HttpErr(409, tr('updater_server.m17'));
                this._job('steamcmd', 'manual');
                bg(this.installSteamcmd().then(() => this._finishJob('ok', tr('updater_server.steamInstalled')), (e) => { this._say(tr('updater_server.errorPrefix', { msg: e.message })); this._finishJob('err', e.message); }));
                await new Promise(r => setTimeout(r, 50));
                return json(200, { ok: true });
            }
            if (op === 'reinstall') {
                if (body.confirm !== 'DELETE' && body.confirm !== 'УДАЛИТЬ') throw new HttpErr(400, tr('updater_server.m18'));
                if (!BACKUP_MODES.includes(body.backup)) throw new HttpErr(400, tr('updater_server.m10'));
                if (this.proc.state !== 'stopped') throw new HttpErr(409, tr('updater_server.m11'));
                if (this.job && this.job.st === 'run') throw new HttpErr(409, tr('updater_server.m12'));
                if (this.backups.cur) throw new HttpErr(409, tr('updater_server.m17'));
                this.wipePlan();
                bg(this.reinstall({ mode: body.mode, backup: body.backup, framework: FRAMEWORKS.includes(body.framework) ? body.framework : (body.oxide === false ? 'vanilla' : undefined) }));
                await new Promise(r => setTimeout(r, 50));
                return json(200, { ok: true });
            }
            if (op === 'run') {
                if (body.confirm !== true) throw new HttpErr(400, tr('updater_server.m19'));
                if (!BACKUP_MODES.includes(body.backup)) throw new HttpErr(400, tr('updater_server.m06'));
                if (this.job && this.job.st === 'run') throw new HttpErr(409, tr('updater_server.m07'));
                const o = { what: body.what, framework: FRAMEWORKS.includes(body.framework) ? body.framework : undefined, backup: body.backup, onlyNeeded: !!body.onlyNeeded, src: 'manual', save: body.save !== false };
                // быстрые проверки — синхронно, чтобы ошибка попала в ответ, а не только в журнал
                const p = this.paths();
                if (!p.serverDir) throw new HttpErr(400, tr('updater_server.m04'));
                if (this.backups.cur) throw new HttpErr(409, tr('updater_server.m17'));
                bg(this.run(o));
                await new Promise(r => setTimeout(r, 50));
                return json(200, { ok: true });
            }
            throw new HttpErr(404, tr('updater_server.m13'));
        } catch (e) {
            const err = e instanceof HttpErr ? e : new HttpErr(500, tr('updater_server.error', { msg: e && e.message }));
            if (res.headersSent) { res.destroy(); return; }
            json(err.code, { ok: false, error: err.message });
        }
    }
}

module.exports = { Updater, parseBuildId, peFileVersion, cmpVer };
