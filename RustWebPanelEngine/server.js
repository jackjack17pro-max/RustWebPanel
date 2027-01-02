'use strict';
// Rust WebPanel — бэкенд. Автор: Jack Nova
//
//   /            страницы панели и карты из папки public/
//   /rcon        общее подключение к RCON сервера (для WebPanel.html и WebMap.html)
//   /ctl         управление панелью: запуск/остановка сервера, консоль процесса, статистика, настройки
//
// Запуск: node server.js  (или Start-Panel.bat)
const http = require('http');
const fs = require('fs');
const path = require('path');
const os = require('os');

if (parseInt(process.versions.node, 10) < 18) {
    console.error('Нужен Node.js 18 или новее (сейчас ' + process.versions.node + '). Скачайте LTS-версию с https://nodejs.org');
    process.exit(1);
}

const WebSocket = require('./lib/vendor/ws');
const { Config } = require('./lib/config');
const { RconHub } = require('./lib/rcon');
const { Sampler } = require('./lib/stats');
const { ProcMan } = require('./lib/procman');
const { createWeb } = require('./lib/web');
const { Wizard } = require('./lib/wizard');
const { Players } = require('./lib/players');
const { Addons } = require('./lib/addons');
const { createFiles } = require('./lib/files');
const { Scheduler } = require('./lib/scheduler');
const { BackupManager } = require('./lib/backups');
const { PanelDb } = require('./lib/db');
const { Updater } = require('./lib/updater');
const { parse, argValue, maskArgs } = require('./lib/startbat');
const launchfile = require('./lib/launchfile');
const { log } = require('./lib/util');
const autostart = require('./lib/autostart');
const plugins = require('./lib/plugins');
const pubmap = require('./lib/pubmap');
const worldmap = require('./lib/worldmap');
const { tr, setLang } = require('./lib/i18n');

process.title = 'Rust WebPanel';
const VERSION = '0.14.9';

const dataDir = process.env.PANEL_DATA_DIR || path.join(__dirname, 'data');
fs.mkdirSync(dataDir, { recursive: true });
const publicDir = path.join(__dirname, 'public');

const db = new PanelDb(path.join(dataDir, 'panel.db'));
db.importLegacy(dataDir, (m) => log(m));
const cfg = new Config(db);

// Публичный IP: запрашивается у внешнего сервиса (api.ipify.org) только по просьбе вкладки «Управление» и кэшируется на 10 минут
let pubCache = { ip: '', at: 0 };
async function publicIp(force) {
    if (!force && pubCache.at && Date.now() - pubCache.at < 600000) return pubCache.ip;
    for (const url of ['https://api.ipify.org', 'https://ifconfig.me/ip']) {
        try {
            const ctl = new AbortController(), t = setTimeout(() => ctl.abort(), 4000);
            const r = await fetch(url, { signal: ctl.signal }); clearTimeout(t);
            const ip = (await r.text()).trim();
            if (/^\d{1,3}(\.\d{1,3}){3}$/.test(ip)) { pubCache = { ip, at: Date.now() }; return ip; }
        } catch { /* пробуем следующий */ }
    }
    pubCache = { ip: '', at: Date.now() - 540000 };   // при неудаче повторим через минуту
    return '';
}

// Данные для подключения к RCON: явные настройки, иначе +rcon.port и +rcon.password из строки запуска
function rconCreds() {
    const r = cfg.data.rcon;
    const args = parse(cfg.data.server.startBat).args;
    const port = r.port || argValue(args, '+rcon.port');
    const password = r.password || argValue(args, '+rcon.password');
    if (!port || !password) return null;
    return { host: r.host || '127.0.0.1', port: parseInt(port, 10), password: String(password) };
}

const rcon = new RconHub(rconCreds);
const stats = new Sampler();
const proc = new ProcMan({ cfg, rcon, stats, dataDir });
const backups = new BackupManager({ db, root: __dirname, cfg, proc, rcon });
const updater = new Updater({ db, cfg, proc, backups });
const sched = new Scheduler({ db, cfg, proc, rcon, backups, updater });
const wizard = new Wizard({
    db, cfg, updater, proc, root: __dirname,
    actions: { setLaunch: (m) => actSetLaunch(m), setPanel: (m) => actSetPanel(m), setAutoStart: (m) => actSetAutoStart(m), setSyncPlugins: (m) => actSetSyncPlugins(m), sysAutostart: (on) => autostart.set(__dirname, on) }
});
const players = new Players({ db, cfg, proc, dataDir, rcon });
const addons = new Addons({ updater, db, dataDir, proc, root: __dirname });
addons.cleanStage();
const web = createWeb(publicDir, () => cfg.data.http, () => ({ panel: 'rust-webpanel', version: VERSION, pid: process.pid }), createFiles(() => cfg.data.server.dir), sched, backups, updater, settingsApi(), worldmapApi(), wizard, players, addons);

// ---------- канал управления /ctl ----------
const wssCtl = new WebSocket.Server({ noServer: true, maxPayload: 1024 * 1024 });
const wssRcon = new WebSocket.Server({ noServer: true, maxPayload: 4 * 1024 * 1024 });
let lastStats = null;

function send(ws, obj) {
    if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(obj));
}

function broadcast(obj) {
    const text = JSON.stringify(obj);
    for (const c of wssCtl.clients) if (c.readyState === WebSocket.OPEN) c.send(text);
}

// Настройки для браузера. Пароль RCON не отдаём; в строке запуска он скрыт
function publicConfig() {
    const s = cfg.data.server, r = cfg.data.rcon;
    const li = proc.launchInfo();
    const creds = rconCreds();
    return {
        serverDir: s.dir,
        startBat: s.startBat,
        worldUnlocked,
        autoRestart: !!s.autoRestart,
        autoStart: !!s.autoStart,
        stopTimeoutSec: s.stopTimeoutSec,
        logMode: s.logMode,
        logFile: s.logFile,
        launch: {
            exe: li.exeAbs || li.exe,
            args: maskArgs(li.args),
            warnings: li.warnings,
            ignored: li.ignored,
            logFile: li.logFile,
            error: li.error
        },
        rcon: { login: r.login, port: r.port || (creds ? creds.port : null), hasPassword: !!creds, portFromBat: !r.port },
        exitWhenClosed: cfg.data.panel.exitWhenClosed !== false,
        syncPlugins: cfg.data.panel.syncPlugins !== false
    };
}

// ---------- плагины панели (WebMap.cs) ----------
// Фреймворк, стоящий на сервере: 'oxide' | 'carbon' | 'none' (плагины панели и файлы карты кладутся в oxide/ или carbon/)
const fwNow = () => updater.activeFw();
const fwKey = () => fwNow() === 'carbon' ? 'carbon' : 'oxide';
// Копируем в oxide/plugins (у Carbon — carbon/plugins) сервера: после установки Oxide, при старте панели и перед каждым запуском сервера. Старше на сервере — обновляем.
function syncPlugins(say) {
    if (cfg.data.panel.syncPlugins === false) return;
    try {
        const p = updater.paths();
        plugins.sync({ root: __dirname, installDir: p.installDir, oxideExists: fwNow() !== 'none', fw: fwKey(), log: say || ((m) => log(m)) });
        if (proc.state === 'stopped') plugins.syncMods({ root: __dirname, installDir: p.installDir, log: say || ((m) => log(m)) });   // у запущенного сервера файлы заняты
    } catch (e) { log(tr('core_server.app.plugins', { msg: e.message })); }
}
// После восстановления бэкапа: если вместе с ним вернулся Start.bat (start.sh), параметры запуска панели берутся из него,
// иначе сервер стартовал бы со старыми параметрами (другой сид и размер карты — и мир сгенерировался бы заново)
function importRestoredLaunch(files) {
    const lf = launchfile.fileName().toLowerCase(), dir = cfg.data.server.dir;
    if (!dir || !(files || []).some(r => String(r).toLowerCase() === lf)) return false;
    let text; try { text = fs.readFileSync(path.join(dir, launchfile.fileName()), 'utf8'); } catch (e) { return false; }
    const pr = wizard.parseText(text); if (!pr.ok) return false;
    let line; try { line = wizard.build({ exe: pr.exe, params: pr.params, flags: pr.flags }).line; } catch (e) { return false; }
    if (line === cfg.data.server.startBat) return false;
    const r = actSetLaunch({ serverDir: dir, startBat: line });
    return !!(r && r.ok);
}
backups.onRestored = (info) => { updater.syncFramework(); return importRestoredLaunch(info && info.files); };
updater.afterOxide = (say) => { syncPlugins(say); pubmapSync(); };
{
    const startOrig = proc.start.bind(proc);
    proc.start = (manual) => { syncPlugins(); pubmapSync(); return startOrig(manual); };
}

// ---------- публичная карта для игроков (плагин WebMap.cs отдаёт её по HTTP; см. lib/pubmap.js) ----------
let fwState = { supported: process.platform === 'win32', open: false, error: '', cmd: '' };
let pubmapSyncErr = '';
// Файлы настроек и страница карты -> <сервер>/oxide/data/WebMap (у Carbon — carbon/data/WebMap). Возвращает текст ошибки или ''
function pubmapSync() {
    try {
        const pm = cfg.data.pubmap, p = updater.paths(), ox = { exists: fwNow() !== 'none' };
        if (!p.installDir || !ox.exists) { pubmapSyncErr = ''; return ''; }
        const has = fs.existsSync(path.join(pubmap.dataDirOf(p.installDir, fwKey()), 'public.json'));
        if (!pm.enabled && !has) { pubmapSyncErr = ''; return ''; }          // карта никогда не включалась — ничего не создаём
        pubmap.writeConfig(p.installDir, pm, fwKey());
        if (pm.enabled) pubmap.syncWww({ installDir: p.installDir, publicDir, dataDir, fw: fwKey() });
        pubmapSyncErr = '';
    } catch (e) { pubmapSyncErr = e.message; log(tr('core_server.app.pubmap', { msg: e.message })); }
    return pubmapSyncErr;
}
// Порт в брандмауэре открыт, только пока карта включена, плагин установлен и сервер запущен
let fwBusy = null;
async function pubmapApplyFw() {
    while (fwBusy) await fwBusy;
    fwBusy = (async () => {
        const pm = cfg.data.pubmap, p = updater.paths(), ox = { exists: fwNow() !== 'none' };
        const want = !!pm.enabled && proc.state !== 'stopped' && !!ox.exists && plugins.status(__dirname, p.installDir, fwKey()).installed;
        try { fwState = await pubmap.fw.apply(want, pm.port); } catch (e) { fwState = { supported: true, open: false, error: tr('pubmap_server.fwPrefix', { msg: e.message }), cmd: '' }; }
    })();
    try { await fwBusy; } finally { fwBusy = null; }
    return fwState;
}
async function pubmapState() {
    const pm = cfg.data.pubmap, p = updater.paths(), ox = { exists: fwNow() !== 'none' }, pl = plugins.status(__dirname, p.installDir, fwKey());
    let plugin = null;
    if (rcon.isOpen && pl.installed) { try { const m = await rcon.command('webmap.pub', 4000); plugin = JSON.parse(m.Message); } catch (e) { plugin = null; } }
    const warn = pubmap.usedPorts(parse(cfg.data.server.startBat).args, argValue).filter(x => x.port === pm.port).map(x => tr('pubmap_server.portBusy', { port: pm.port, what: x.what }));
    return { ok: true, cfg: pm, oxide: !!ox.exists, framework: fwNow(), pluginFile: pl, pluginOld: !!(pl.installedVersion && plugins.cmp(pl.installedVersion, '1.11.0') < 0), serverRunning: proc.state !== 'stopped', rconUp: rcon.isOpen, plugin, firewall: fwState, warn, syncError: pubmapSyncErr };
}
async function pubmapSave(body) {
    let c;
    try { c = pubmap.clean(body); } catch (e) { throw Object.assign(new Error(e.message), { code: 400 }); }
    cfg.update((d) => { d.pubmap = c; });
    pubmapSync();
    await pubmapApplyFw();
    if (rcon.isOpen) { try { await rcon.command('webmap.pub reload', 4000); } catch (e) { /* плагин сам перечитает файл через несколько секунд */ } }
    return pubmapState();
}
{
    let last = '';
    proc.on('state', () => { if (proc.state === last) return; last = proc.state; pubmapApplyFw().catch(() => {}); });
}

function rconState() {
    return { t: 'rcon', up: rcon.isOpen, configured: !!rconCreds() };
}

// Чем панель занята прямо сейчас (бэкап, обновление, задания планировщика): браузер предупреждает при закрытии вкладки
function busyInfo() {
    const b = { backup: null, update: null, tasks: [] };
    if (backups.cur) b.backup = { type: backups.cur.type };
    if (updater.job && updater.job.st === 'run') b.update = { step: updater.job.step || '' };
    for (const id of sched.running) { const t = sched.tasks.find((x) => x.id === id); b.tasks.push(t ? (t.name || t.cmd) : id); }
    b.any = !!(b.backup || b.update || b.tasks.length);
    return b;
}
let lastBusy = JSON.stringify(busyInfo());
setInterval(() => {
    const cur = JSON.stringify(busyInfo());
    if (cur !== lastBusy) { lastBusy = cur; broadcast({ t: 'busy', busy: JSON.parse(cur) }); }
}, 1000);

proc.on('state', (st) => broadcast({ t: 'state', state: st }));
proc.on('log', (lines) => broadcast({ t: 'log', lines }));
proc.on('clear', () => broadcast({ t: 'logclear' }));
stats.on('stats', (s) => { lastStats = s; broadcast({ t: 'stats', stats: s }); });
rcon.on('up', () => broadcast(rconState()));
rcon.on('down', () => broadcast(rconState()));

// ---------- действия с настройками (используются и каналом /ctl, и HTTP API /api/settings/*) ----------
const isStrV = (v, max) => typeof v === 'string' && v.length <= max;

// Параметры, смена которых перегенерирует мир. Подтверждение действует до перезапуска панели.
let worldUnlocked = false;
function worldVals(text) {
    const o = {}, re = /(?:^|[\s^])\+server\.(seed|worldsize|level|levelurl|identity)[ \t]+("[^"]*"|[^\s^]+)/gi;
    let m;
    while ((m = re.exec(String(text || '')))) o[m[1].toLowerCase()] = m[2].replace(/^"|"$/g, '');
    return o;
}
function worldChanges(oldLine, newLine) {
    const a = worldVals(oldLine), b = worldVals(newLine), out = [];
    for (const k of ['seed', 'worldsize', 'level', 'levelurl', 'identity']) {
        if ((a[k] || '') !== (b[k] || '')) out.push({ key: 'server.' + k, old: a[k] || '', new: b[k] || '' });
    }
    return out;
}

function actSetLaunch(m, guard) {
    if (!isStrV(m.serverDir, 1000) || !isStrV(m.startBat, 50000)) return { ok: false, error: tr('settings_server.badData') };
    if (guard) {
        const oc = cfg.data.server.startBat || '';
        console.log('[world-guard] v' + VERSION + ' pid=' + process.pid + ' unlocked=' + worldUnlocked + ' oldLen=' + oc.length + ' newLen=' + m.startBat.length + ' changes=' + JSON.stringify(worldChanges(oc, m.startBat)));
    }
    if (guard && !worldUnlocked && cfg.data.server.startBat && cfg.data.server.startBat.trim()) {
        const ch = worldChanges(cfg.data.server.startBat, m.startBat);
        if (ch.length) return { ok: false, code: 'world_confirm', changed: ch, error: tr('settings_server.worldGuard') };
    }
    const mode = ['auto', 'pipe', 'file'].includes(m.logMode) ? m.logMode : undefined;
    if (m.logFile !== undefined && !isStrV(m.logFile, 1000)) return { ok: false, error: tr('settings_server.badLog') };
    cfg.update((d) => {
        d.server.dir = m.serverDir.trim();
        d.server.startBat = m.startBat;
        if (mode) d.server.logMode = mode;
        if (m.logFile !== undefined) d.server.logFile = m.logFile.trim();
    });
    rcon.reconnect();
    broadcast({ t: 'config', config: publicConfig() });
    return Object.assign({ ok: true }, launchfile.write(cfg.data.server.dir, cfg.data.server.startBat));
}
function actSetAutoRestart(m) {
    cfg.update((d) => { d.server.autoRestart = !!m.value; });
    broadcast({ t: 'config', config: publicConfig() });
    return { ok: true };
}
function actSetRcon(m) {
    let port;
    if (m.port === '' || m.port === null || m.port === undefined) port = null;
    else { port = parseInt(m.port, 10); if (!(port > 0 && port < 65536)) return { ok: false, error: tr('settings_server.badPort') }; }
    if (!isStrV(m.login, 200) || (m.password !== undefined && !isStrV(m.password, 500))) return { ok: false, error: tr('settings_server.badData') };
    cfg.update((d) => {
        d.rcon.login = m.login;
        d.rcon.port = port;
        if (m.password) d.rcon.password = m.password;   // пустое поле — пароль не меняется
    });
    rcon.reconnect();
    broadcast({ t: 'config', config: publicConfig() });
    return { ok: true };
}
function actSetAutoStart(m) {
    cfg.update((d) => { d.server.autoStart = !!m.value; });
    broadcast({ t: 'config', config: publicConfig() });
    return { ok: true };
}
// Сброс панели к заводскому состоянию: настройки, задания планировщика, журналы и сохранённые версии. Файлы сервера и архивы бэкапов не трогаются.
function actReset(m) {
    if (m.confirm !== 'RESET' && m.confirm !== 'СБРОС') return { ok: false, error: tr('settings_server.noResetConfirm') };
    if (shuttingDown) return { ok: false, error: tr('settings_server.alreadyDown') };
    if (proc.state !== 'stopped') return { ok: false, error: tr('settings_server.stopFirst') };
    if (busyInfo().any) return { ok: false, error: tr('settings_server.busy') };
    shuttingDown = true;
    broadcast({ t: 'bye' });
    setTimeout(async () => {
        log(tr('core_server.app.reset'));
        try { await autostart.set(__dirname, false); } catch (e) { log(tr('core_server.app.resetAuto', { msg: e.message })); }
        try { sched.close(); } catch (e) { /* не мешаем */ }
        try { updater.close(); } catch (e) { /* не мешаем */ }
        try { db.close(); } catch (e) { /* не мешаем */ }
        const f = path.join(dataDir, 'panel.db');
        for (const suf of ['', '-wal', '-shm', '-journal']) { try { fs.rmSync(f + suf, { force: true }); } catch (e) { log(tr('core_server.app.resetRm', { file: f + suf, msg: e.message })); } }
        process.exit(0);
    }, 400);
    return { ok: true };
}
function actSetSyncPlugins(m) {
    cfg.update((d) => { d.panel.syncPlugins = !!m.value; });
    if (m.value) syncPlugins();
    broadcast({ t: 'config', config: publicConfig() });
    return { ok: true };
}
function actSetPanel(m) {
    cfg.update((d) => { d.panel.exitWhenClosed = !!m.exitWhenClosed; });
    broadcast({ t: 'config', config: publicConfig() });
    return { ok: true };
}
function actShutdown() {
    // Выключение панели кнопкой из интерфейса: сервер Rust сохраняется и останавливается, затем панель выходит
    if (!shuttingDown) {
        broadcast({ t: 'bye' });     // браузеры не должны пытаться переподключиться
        setTimeout(() => gracefulExit(tr('core_server.app.byPanel')), 300);
    }
    return { ok: true };
}

// Простая карта без плагина: рисуется из файла мира сервера (lib/worldmap.js)
// Кэш картинки карты лежит в папке сервера (рядом с игрой), поэтому удаляется вместе с сервером
function mapCacheDir() { const d = updater.paths().installDir; return d ? path.join(d, 'webpanel-cache') : dataDir; }
function worldmapApi() {
    return {
        handle(req, res) {
            setLang(req.headers['x-lang']);
            const json = (c, o) => { res.writeHead(c, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' }); res.end(JSON.stringify(o)); };
            try {
                const u = new URL(req.url, 'http://localhost');
                if (req.method !== 'GET') return json(405, { ok: false, error: tr('map_server.method') });
                if (u.pathname.startsWith('/api/lang/')) {
                    const r = require('./lib/lang').load(dataDir, u.pathname.slice('/api/lang/'.length));
                    return json(200, { ok: r.ok, code: r.code, dir: r.dir, files: r.files, errors: r.errors, migrated: !!r.migrated, menu: r.menu, npc: r.npc, places: r.places });
                }
                const op = u.pathname.slice('/api/worldmap/'.length);
                const p = updater.paths(), ox = { exists: fwNow() !== 'none' };
                const identity = argValue(parse(cfg.data.server.startBat).args, '+server.identity') || 'my_server';
                const found = p.installDir ? worldmap.findMapFile(p.installDir, identity) : null;
                if (op === 'info') {
                    const base = { ok: true, oxide: !!ox.exists, framework: fwNow(), plugin: plugins.status(__dirname, p.installDir, fwKey()), serverRunning: proc.state !== 'stopped' };
                    if (!found) return json(200, Object.assign(base, { found: false, reason: tr('map_server.noMapFile') }));
                    try { const m = worldmap.getMap(found.file, mapCacheDir()); return json(200, Object.assign(base, { found: true, size: m.size, seed: m.seed, name: m.name, key: m.key })); }
                    catch (e) { return json(200, Object.assign(base, { found: false, reason: tr('map_server.readFail', { file: path.basename(found.file), msg: e.message }) })); }
                }
                if (op === 'image.png') {
                    if (!found) return json(404, { ok: false, error: tr('map_server.noWorld') });
                    const m = worldmap.getMap(found.file, mapCacheDir());
                    res.writeHead(200, { 'Content-Type': 'image/png', 'Cache-Control': 'private, max-age=3600', 'Content-Length': m.png.length });
                    return res.end(m.png);
                }
                json(404, { ok: false, error: tr('map_server.unknownOp') });
            } catch (e) { if (!res.headersSent) json(500, { ok: false, error: tr('map_server.error', { msg: String(e && e.message) }) }); else res.destroy(); }
        }
    };
}

// HTTP API вкладки «Настройки»
function settingsApi() {
    const HttpErrS = (code, msg) => Object.assign(new Error(msg), { code });
    return {
        async handle(req, res) {
            setLang(req.headers['x-lang']);
            const json = (c, o) => { res.writeHead(c, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' }); res.end(JSON.stringify(o)); };
            try {
                const u = new URL(req.url, 'http://localhost');
                const op = u.pathname.slice('/api/settings/'.length);
                if (req.method === 'GET') {
                    if (op === 'state') return json(200, { ok: true, config: publicConfig(), serverState: proc.state, version: VERSION, logFile: path.join(dataDir, 'panel.log'), sysAutostart: await autostart.status(__dirname), plugin: plugins.status(__dirname, updater.paths().installDir) });
                    if (op === 'license') {   // полный текст лицензии: файл LICENSE в папке панели
                        try { return json(200, { ok: true, text: fs.readFileSync(path.join(__dirname, 'LICENSE'), 'utf8') }); }
                        catch (e) { return json(200, { ok: false, error: tr('settings_server.noLicense') }); }
                    }
                    if (op === 'addrs') {
                        const args = parse(cfg.data.server.startBat).args;
                        const port = parseInt(argValue(args, '+server.port'), 10) || 28015;
                        const ifs = os.networkInterfaces(), list = [];
                        for (const [name, arr] of Object.entries(ifs)) for (const a of arr || []) {
                            if (a.family !== 'IPv4' && a.family !== 4) continue;
                            if (a.internal || a.address.startsWith('169.254.')) continue;
                            list.push({ ip: a.address, name });
                        }
                        return json(200, { ok: true, port, local: list });
                    }
                    if (op === 'pubmap') return json(200, await pubmapState());
                    if (op === 'pubip') return json(200, { ok: true, ip: await publicIp(req.url.includes('refresh=1')) });
                    throw HttpErrS(404, tr('settings_server.unknownOp'));
                }
                if (req.method !== 'POST') throw HttpErrS(405, tr('settings_server.badMethod'));
                if (req.headers['x-panel'] !== '1') throw HttpErrS(403, 'Forbidden');
                const body = await new Promise((resolve, reject) => {
                    let n = 0; const ch = [];
                    req.on('data', c => { n += c.length; if (n > 128 * 1024) { reject(HttpErrS(413, tr('settings_server.tooBig'))); req.destroy(); } else ch.push(c); });
                    req.on('end', () => { try { resolve(JSON.parse(Buffer.concat(ch).toString('utf8') || '{}')); } catch (e) { reject(HttpErrS(400, tr('settings_server.badReq'))); } });
                    req.on('error', reject);
                });
                if (op === 'pubmap') return json(200, await pubmapSave(body));
                if (op === 'pubmapfw') { await pubmapApplyFw(); return json(200, await pubmapState()); }
                if (op === 'pubmapsync') { pubmapSync(); return json(200, await pubmapState()); }
                let r;
                if (op === 'worldunlock') { worldUnlocked = true; broadcast({ t: 'config', config: publicConfig() }); r = { ok: true }; }
                else if (op === 'launch') { r = actSetLaunch(body, true); if (r.code === 'world_confirm') return json(409, r); }
                else if (op === 'autorestart') r = actSetAutoRestart(body);
                else if (op === 'rcon') r = actSetRcon(body);
                else if (op === 'panel') r = actSetPanel(body);
                else if (op === 'syncplugins') r = actSetSyncPlugins(body);
                else if (op === 'serverautostart') r = actSetAutoStart(body);
                else if (op === 'sysautostart') { await autostart.set(__dirname, !!body.value); r = { ok: true }; }
                else if (op === 'reset') r = actReset(body);
                else if (op === 'shutdown') r = actShutdown();
                else throw HttpErrS(404, tr('settings_server.unknownOp'));
                if (!r.ok) throw HttpErrS(400, r.error);
                json(200, { ok: true, config: publicConfig() });
            } catch (e) {
                if (res.headersSent) { res.destroy(); return; }
                json(e.code || 500, { ok: false, error: e.code ? e.message : tr('settings_server.error', { msg: e && e.message }) });
            }
        }
    };
}

function onCtl(ws, raw) {
    let m;
    try { m = JSON.parse(raw); } catch (e) { return; }
    if (!m || typeof m.t !== 'string') return;
    const reply = (ok, error) => send(ws, { t: 'result', action: m.t, ok, error: error || null });
    const isStr = (v, max) => typeof v === 'string' && v.length <= max;

    switch (m.t) {
        case 'start': {
            const r = proc.start();
            reply(r.ok, r.error);
            break;
        }
        case 'stop':
            proc.stop().catch((e) => log('stop: ' + e.message));
            reply(true);
            break;
        case 'kill':
            proc.kill();
            reply(true);
            break;
        case 'restart':
            proc.restart().catch((e) => log('restart: ' + e.message));
            reply(true);
            break;
        case 'input':
            if (isStr(m.text, 2000)) proc.input(m.text);
            break;

        case 'shutdown':
            reply(true);
            actShutdown();
            break;

        case 'setLaunch': { const r = actSetLaunch(m, true); reply(r.ok, r.error); break; }
        case 'setAutoRestart': { const r = actSetAutoRestart(m); reply(r.ok, r.error); break; }
        case 'setRcon': { const r = actSetRcon(m); reply(r.ok, r.error); break; }
        default:
            reply(false, tr('core_server.app.unknownCmd'));
    }
}

wssCtl.on('connection', (ws) => {
    send(ws, { t: 'hello', version: VERSION, platform: process.platform, state: proc.snapshot(), rcon: rconState(), config: publicConfig(), log: proc.log, stats: lastStats, busy: JSON.parse(lastBusy) });
    ws.on('message', (d) => { try { onCtl(ws, d.toString()); } catch (e) { log('ctl: ' + (e && e.stack || e)); } });
    ws.on('error', () => {});
});

// ---------- HTTP + WebSocket ----------
const server = http.createServer(web.handler);

server.on('upgrade', (req, socket, head) => {
    if (!web.allowed(req)) { socket.write('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n'); socket.destroy(); return; }
    const url = req.url.split('?')[0];
    if (url === '/rcon') wssRcon.handleUpgrade(req, socket, head, (ws) => rcon.attach(ws));
    else if (url === '/ctl') wssCtl.handleUpgrade(req, socket, head, (ws) => wssCtl.emit('connection', ws, req));
    else socket.destroy();
});

server.on('error', (e) => {
    if (e.code === 'EADDRINUSE') console.error('\nПорт ' + cfg.data.http.port + ' уже занят — возможно, панель уже запущена. Закройте её или смените порт в настройках панели.');
    else console.error('\nОшибка HTTP-сервера: ' + e.message);
    process.exit(1);
});

server.listen(cfg.data.http.port, cfg.data.http.host, () => {
    const h = cfg.data.http;
    console.log('');
    console.log('  Rust WebPanel ' + VERSION + ' (Node.js ' + process.versions.node + ')');
    console.log('  Откройте в браузере:  http://localhost:' + h.port + '/');
    if (h.host !== '127.0.0.1' && h.host !== 'localhost') console.log('  ВНИМАНИЕ: панель слушает ' + h.host + ' — пока в ней нет входа по паролю, открывать её по сети нельзя.');
    if (process.env.PANEL_BACKGROUND) console.log('  Панель работает в фоне, без окна. Выключить её можно кнопкой выключения в панели: сервер Rust будет остановлен вместе с ней.');
    else console.log('  Закрытие этого окна или Ctrl+C остановит и сервер Rust.');
    console.log('');
    if (proc.state === 'orphan') log(tr('core_server.app.orphan', { pid: proc.pid }));
    rcon.start();
    syncPlugins();
    // кэш простой карты раньше лежал в data панели и копился после переустановок сервера — убираем остатки
    try { for (const f of fs.readdirSync(dataDir)) if (/^worldmap-.*\.png(\.json)?$/.test(f)) fs.rmSync(path.join(dataDir, f), { force: true }); } catch (e) { /* не критично */ }
    // проверка новых версий Rust/Oxide при запуске панели (отключается в «Обновление» → «Настройки»)
    if (updater.settings.checkOnStart !== false && cfg.data.server.dir && wizard.isDone()) {
        setTimeout(() => { if (shuttingDown || (updater.job && updater.job.st === 'run')) return; updater.check().then(() => log(tr('core_server.app.checkOk'))).catch((e) => log(tr('core_server.app.checkFail', { msg: e.message }))); }, 5000);
    }
    pubmapApplyFw().catch(() => {});
    if (cfg.data.server.autoStart && proc.state === 'stopped') {
        setTimeout(() => {
            if (shuttingDown || proc.state !== 'stopped') return;
            const r = proc.start(true);
            log(r.ok ? tr('core_server.app.autoOk') : tr('core_server.app.autoFail', { msg: r.error }));
        }, 3000);
    }
});

// ---------- самовыключение после закрытия вкладки ----------
// Все страницы панели держат /ctl-соединение. Когда соединений не осталось, сервер Rust не запущен и ничего не выполняется,
// панель выключается сама (через несколько секунд: при обновлении страницы F5 вкладка успевает подключиться снова).
const IDLE_GRACE_MS = parseInt(process.env.PANEL_IDLE_GRACE_MS, 10) || 15000;
let everClient = false, idleSince = 0;
setInterval(() => {
    if (wssCtl.clients.size > 0) { everClient = true; idleSince = 0; return; }
    if (!everClient || shuttingDown || cfg.data.panel.exitWhenClosed === false) return;
    if (proc.state !== 'stopped' || rcon.isOpen || busyInfo().any || !wizard.isDone()) { idleSince = 0; return; }   // пока не пройден мастер установки, панель не выключается
    if (!idleSince) { idleSince = Date.now(); return; }
    if (Date.now() - idleSince >= IDLE_GRACE_MS) gracefulExit(tr('core_server.app.tabClosed'));
}, 2000);

// ---------- завершение ----------
// Панель не должна оставлять сервер без присмотра: при выходе сервер останавливается.
// Если панель убили жёстко (диспетчер задач, сбой питания), сервер добьёт охранник (lib/guard.js).
let shuttingDown = false;

async function gracefulExit(reason) {
    if (shuttingDown) {                      // второй сигнал — не ждём
        proc.kill();
        proc.killSync();
        process.exit(1);
    }
    shuttingDown = true;
    log(tr('core_server.app.exiting', { reason }));
    try { sched.close(); } catch (e) { /* не мешаем выходу */ }
    try { updater.close(); } catch (e) { /* не мешаем выходу */ }
    try { await proc.shutdown(25); } catch (e) { /* выходим в любом случае */ }
    try { db.close(); } catch (e) { /* не мешаем выходу */ }
    process.exit(0);
}

['SIGINT', 'SIGTERM', 'SIGHUP', 'SIGBREAK'].forEach((s) => process.on(s, () => gracefulExit(s)));
process.on('uncaughtException', (e) => { log(tr('core_server.app.fatal', { msg: e && e.stack || e })); gracefulExit(tr('core_server.app.crash')); });
process.on('unhandledRejection', (e) => log(tr('core_server.app.unhandled', { msg: e && e.stack || e })));
process.on('exit', () => { try { proc.killSync(); } catch (e) {} });
