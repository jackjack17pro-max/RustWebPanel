'use strict';
// Планировщик задач: хранит задания в базе данных (panel.db), раз в секунду проверяет, не пора ли что-то запустить,
// выполняет команды (запуск/остановка/перезапуск/обновление/RCON), ведёт историю запусков.
// HTTP-интерфейс: /api/sched/* (list, save, delete, history, run).
const fs = require('fs');
const path = require('path');
const cp = require('child_process');
const U = require('./util');

const GRACE_MS = 120 * 1000;          // опоздание больше этого — запуск считается пропущенным (панель была выключена)
const HISTORY_MAX = 50;               // запусков в истории одного задания
const OUT_MAX = 20000;                // символов вывода одного запуска
const TASKS_MAX = 200;
const UPDATE_TIMEOUT_MS = 2 * 60 * 60 * 1000;
const CMDS = ['restart', 'start', 'stop', 'update', 'backup', 'rcon'];
const REPEATS = ['none', 'forever', 'custom'];
const UNITS = ['minute', 'hour', 'day', 'week', 'month'];
const CMD_NAME = { restart: 'Перезапуск', start: 'Запуск', stop: 'Остановка', update: 'Обновление', backup: 'Бэкап', rcon: 'RCON-команда' };
const WARN_TEXT = { restart: 'Сервер перезапустится через {min} мин.', stop: 'Сервер будет остановлен через {min} мин.', update: 'Сервер будет остановлен для обновления через {min} мин.' };

class HttpErr extends Error { constructor(code, msg) { super(msg); this.code = code; } }

// ---------- время в часовых поясах ----------
const WALL_RE = /^(\d{4})-(\d{2})-(\d{2}) (\d{2}):(\d{2}):(\d{2})$/;
function parseWall(s) {
    const m = WALL_RE.exec(String(s));
    if (!m) return null;
    const c = { y: +m[1], mo: +m[2], d: +m[3], h: +m[4], mi: +m[5], s: +m[6] };
    const t = new Date(Date.UTC(c.y, c.mo - 1, c.d, c.h, c.mi, c.s));
    return t.getUTCFullYear() === c.y && t.getUTCMonth() === c.mo - 1 && t.getUTCDate() === c.d && c.h < 24 && c.mi < 60 && c.s < 60 ? c : null;
}
const p2 = (n) => String(n).padStart(2, '0');
const wallStr = (c) => c.y + '-' + p2(c.mo) + '-' + p2(c.d) + ' ' + p2(c.h) + ':' + p2(c.mi) + ':' + p2(c.s);
const fmtFromUtcDate = (t) => wallStr({ y: t.getUTCFullYear(), mo: t.getUTCMonth() + 1, d: t.getUTCDate(), h: t.getUTCHours(), mi: t.getUTCMinutes(), s: t.getUTCSeconds() });

const dtfCache = new Map();
function dtf(tz) {
    let f = dtfCache.get(tz);
    if (!f) { f = new Intl.DateTimeFormat('en-US', { timeZone: tz, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit' }); dtfCache.set(tz, f); }
    return f;
}
function validTz(tz) {
    if (tz === 'local') return true;
    try { dtf(tz); return true; } catch (e) { return false; }
}
// смещение пояса tz относительно UTC (мс) в момент epoch
function tzOffset(epoch, tz) {
    const o = {};
    for (const p of dtf(tz).formatToParts(new Date(Math.floor(epoch / 1000) * 1000))) if (p.type !== 'literal') o[p.type] = +p.value;
    return Date.UTC(o.year, o.month - 1, o.day, o.hour % 24, o.minute, o.second) - Math.floor(epoch / 1000) * 1000;
}
function wallToEpoch(wall, tz) {
    const c = parseWall(wall);
    if (!c) return NaN;
    if (tz === 'local') return new Date(c.y, c.mo - 1, c.d, c.h, c.mi, c.s).getTime();
    const guess = Date.UTC(c.y, c.mo - 1, c.d, c.h, c.mi, c.s);
    let t = guess - tzOffset(guess, tz);
    t = guess - tzOffset(t, tz);
    return t;
}
function epochToWall(epoch, tz) {
    if (tz === 'local') { const d = new Date(epoch); return wallStr({ y: d.getFullYear(), mo: d.getMonth() + 1, d: d.getDate(), h: d.getHours(), mi: d.getMinutes(), s: d.getSeconds() }); }
    return fmtFromUtcDate(new Date(epoch + tzOffset(epoch, tz)));
}
// wall + n периодов (day/week/month — по настенным часам, чтобы время не «плыло» при переходе на летнее)
function addPeriods(wall, tz, unit, period, n) {
    if (unit === 'minute' || unit === 'hour') {
        return epochToWall(wallToEpoch(wall, tz) + n * period * (unit === 'minute' ? 60000 : 3600000), tz);
    }
    const c = parseWall(wall);
    if (unit === 'day' || unit === 'week') {
        return fmtFromUtcDate(new Date(Date.UTC(c.y, c.mo - 1, c.d + n * period * (unit === 'week' ? 7 : 1), c.h, c.mi, c.s)));
    }
    const total = c.y * 12 + (c.mo - 1) + n * period;
    const y = Math.floor(total / 12), mo = total % 12;
    const last = new Date(Date.UTC(y, mo + 1, 0)).getUTCDate();
    return wallStr({ y, mo: mo + 1, d: Math.min(c.d, last), h: c.h, mi: c.mi, s: c.s });
}
// Первое время серии (wall + k*период, k ≥ 0), которое строго позже now
function nextAfter(t, now) {
    const base = t.wall;
    if (wallToEpoch(base, t.tz) > now) return base;
    let k = 1;
    if (unitMs(t.unit)) k = Math.max(1, Math.floor((now - wallToEpoch(base, t.tz)) / (unitMs(t.unit) * t.period)));
    for (let i = 0; i < 200000; i++, k++) {
        const w = addPeriods(base, t.tz, t.unit, t.period, k);
        if (wallToEpoch(w, t.tz) > now) return w;
    }
    return base;
}
function unitMs(u) { return { minute: 60000, hour: 3600000, day: 86400000, week: 7 * 86400000 }[u] || 0; }

// ---------- планировщик ----------
class Scheduler {
    constructor({ db, cfg, proc, rcon, backups, updater }) {
        this.db = db; this.cfg = cfg; this.proc = proc; this.rcon = rcon; this.backups = backups; this.updater = updater;
        this.tasks = []; this.history = {};
        this.running = new Set();       // id заданий, которые выполняются сейчас
        this.queue = Promise.resolve();
        this.warned = new Set();
        this.saveT = null;
        this._load();
        // запуски, прерванные остановкой панели
        for (const id of Object.keys(this.history)) for (const r of this.history[id]) {
            if (r.st === 'run') { r.st = 'err'; r.end = r.end || Date.now(); r.code = r.code === null ? -1 : r.code; r.out += '\n[Прервано: панель была остановлена во время выполнения]'; }
        }
        this._catchUp();
        this._flush();
        this.timer = setInterval(() => this._tick(), 1000);
        this.timer.unref && this.timer.unref();
    }

    _load() {
        try {
            const j = this.db.loadSched();
            this.tasks = j.tasks.filter(t => t && typeof t.id === 'string' && CMDS.includes(t.cmd) && parseWall(t.wall));
            this.history = j.history;
        } catch (e) { U.log('[планировщик] не удалось прочитать базу: ' + e.message); }
    }
    _save() { clearTimeout(this.saveT); this.saveT = setTimeout(() => this._flush(), 500); }
    _flush() {
        clearTimeout(this.saveT);
        try { this.db.saveSched(this.tasks, this.history); }
        catch (e) { U.log('[планировщик] не удалось сохранить: ' + e.message); }
    }

    pub(t) {
        return { id: t.id, name: t.name, cmd: t.cmd, rcon: t.rcon, active: t.active, wall: t.wall, tz: t.tz, repeat: t.repeat, count: t.count, period: t.period, unit: t.unit,
            warn: t.warn, msg: t.msg, save: t.save, skipOff: t.skipOff, bkScope: t.bkScope || 'all', bkInclude: t.bkInclude || [], bkForce: t.bkForce !== false, done: !!t.done, runsDone: t.runsDone || 0, running: this.running.has(t.id) };
    }
    list() { return this.tasks.map(t => this.pub(t)); }
    getHistory(id) { return (this.history[id] || []).slice().sort((a, b) => b.start - a.start); }

    // ---- изменение заданий ----
    validate(b, old) {
        const bad = (m) => { throw new HttpErr(400, m); };
        if (!b || typeof b !== 'object') bad('Некорректные данные.');
        const t = {
            name: typeof b.name === 'string' ? b.name.trim() : '', cmd: b.cmd, rcon: typeof b.rcon === 'string' ? b.rcon.trim() : '', active: !!b.active,
            wall: String(b.wall || '').trim(), tz: b.tz || 'local', repeat: b.repeat, count: parseInt(b.count, 10), period: parseInt(b.period, 10), unit: b.unit,
            warn: parseInt(b.warn, 10) || 0, msg: typeof b.msg === 'string' ? b.msg.trim() : '', save: b.save !== false, skipOff: !!b.skipOff,
            bkScope: ['all', 'oxide', 'custom'].includes(b.bkScope) ? b.bkScope : 'all',
            bkInclude: Array.isArray(b.bkInclude) ? b.bkInclude.filter(x => typeof x === 'string' && x && x.length < 260).slice(0, 200) : [],
            bkForce: b.bkForce !== false
        };
        if (t.cmd === 'backup' && t.bkScope === 'custom' && !t.bkInclude.length) bad('Отметьте хотя бы одну папку для бэкапа.');
        if (t.name.length > 128) bad('Название длиннее 128 символов.');
        if (!CMDS.includes(t.cmd)) bad('Неизвестная команда.');
        if (t.cmd === 'rcon' && (!t.rcon || t.rcon.length > 1000)) bad('Введите RCON-команду (до 1000 символов).');
        if (!parseWall(t.wall)) bad('Дата должна быть в формате ГГГГ-ММ-ДД ЧЧ:ММ:СС.');
        if (typeof t.tz !== 'string' || !validTz(t.tz)) bad('Неизвестный часовой пояс.');
        if (!REPEATS.includes(t.repeat)) bad('Неверный режим повтора.');
        if (!UNITS.includes(t.unit)) bad('Неверная единица периода.');
        if (!(t.period >= 1 && t.period <= 10000)) bad('Период повтора: от 1 до 10000.');
        if (!(t.count >= 1 && t.count <= 100000)) bad('Количество повторов: от 1 до 100000.');
        if (!(t.warn >= 0 && t.warn <= 1440)) bad('Предупреждение: от 0 до 1440 минут.');
        if (t.msg.length > 200) bad('Сообщение игрокам длиннее 200 символов.');
        if (t.repeat === 'none' && t.active && wallToEpoch(t.wall, t.tz) < Date.now() - 1000 && (!old || old.wall !== t.wall || old.tz !== t.tz || old.done)) bad('Эта дата уже прошла: укажите время в будущем или включите повтор.');
        return t;
    }
    save(body) {
        const old = body && body.id ? this.tasks.find(x => x.id === body.id) : null;
        if (body && body.id && !old) throw new HttpErr(404, 'Задание не найдено.');
        if (!old && this.tasks.length >= TASKS_MAX) throw new HttpErr(400, 'Слишком много заданий.');
        const nt = this.validate(body, old);
        const t = old || { id: 't' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6), created: Date.now() };
        Object.assign(t, nt, { runsDone: 0, done: false });
        if (t.repeat !== 'none') t.wall = nextAfter(t, Date.now());     // прошлую дату серии сразу переносим на ближайшее будущее
        if (!old) { this.tasks.push(t); this.history[t.id] = []; }
        this._cache(t);
        this._save();
        return this.pub(t);
    }
    remove(id) {
        const i = this.tasks.findIndex(x => x.id === id);
        if (i < 0) throw new HttpErr(404, 'Задание не найдено.');
        this.tasks.splice(i, 1); delete this.history[id];
        this._save();
    }
    _cache(t) { t._k = t.wall + '|' + t.tz; t._at = wallToEpoch(t.wall, t.tz); }

    // ---- ход времени ----
    _catchUp() {      // при старте панели: что просрочено за время простоя
        const now = Date.now();
        for (const t of this.tasks) {
            this._cache(t);
            if (t.active && !t.done && now - t._at > GRACE_MS) this._missed(t, now);
        }
    }
    _missed(t, now) {
        this._addRun(t, { st: 'skip', start: t._at, end: now, code: null, src: 'Расписание', out: 'Запуск пропущен: панель была выключена в запланированное время.' });
        this._finishOccurrence(t, now);
    }
    _finishOccurrence(t, now) {     // после запуска или пропуска: что дальше
        t.runsDone = (t.runsDone || 0) + 1;
        if (t.repeat === 'none' || (t.repeat === 'custom' && t.runsDone > t.count)) { t.done = true; }
        else t.wall = nextAfter(t, now);
        this._cache(t);
        this._save();
    }
    _tick() {
        const now = Date.now();
        for (const t of this.tasks) {
            if (!t.active || t.done) continue;
            if (t._k !== t.wall + '|' + t.tz) this._cache(t);
            if (t.warn > 0 && WARN_TEXT[t.cmd] && now < t._at) this._warnCheck(t, now);
            if (now < t._at) continue;
            if (this.running.has(t.id)) continue;
            if (now - t._at > GRACE_MS) { this._missed(t, now); continue; }
            this.run(t, 'Расписание', true);
        }
    }
    _warnCheck(t, now) {
        const left = t._at - now;
        for (const mins of [t.warn, 1]) {
            if (mins > t.warn || left > mins * 60000 || left < (mins * 60000) - 15000 - 1000) continue;
            const key = t.id + ':' + t._at + ':' + mins;
            if (this.warned.has(key)) continue;
            this.warned.add(key);
            if (this.warned.size > 1000) this.warned = new Set([key]);
            this._say(t, mins);
        }
    }
    _say(t, mins) {
        if (this.proc.state === 'stopped' || !this.rcon.isOpen) return;
        const text = (t.msg || WARN_TEXT[t.cmd]).replace(/\{min\}/g, String(mins)).replace(/["\r\n]/g, ' ');
        this.rcon.command('say "' + text + '"', 5000).catch(() => {});
        U.log('[планировщик] предупреждение игрокам: ' + text);
    }

    // ---- выполнение ----
    _addRun(t, r) {
        const run = Object.assign({ id: Math.random().toString(36).slice(2, 12) + Math.random().toString(36).slice(2, 12), st: 'run', start: Date.now(), end: null, code: null, src: 'Расписание', out: '' }, r);
        const h = this.history[t.id] || (this.history[t.id] = []);
        h.push(run);
        if (h.length > HISTORY_MAX) h.splice(0, h.length - HISTORY_MAX);
        this._save();
        return run;
    }
    run(t, src, scheduled) {
        if (this.running.has(t.id)) throw new HttpErr(409, 'Это задание уже выполняется.');
        this.running.add(t.id);
        const run = this._addRun(t, { src });
        const say = (line) => { if (run.out.length < OUT_MAX) run.out += (run.out ? '\n' : '') + line; if (run.out.length >= OUT_MAX) run.out = run.out.slice(0, OUT_MAX) + '\n[вывод обрезан]'; };
        const when = Date.now();
        this.queue = this.queue.then(async () => {
            let code = 0, st = 'ok';
            try {
                const r = await this._exec(t, say);
                if (r && r.skip) st = 'skip';
            } catch (e) {
                st = 'err'; code = e && typeof e.exitCode === 'number' ? e.exitCode : 1;
                say('Ошибка: ' + (e && e.message ? e.message : e));
            }
            run.st = st; run.code = st === 'skip' ? null : code; run.end = Date.now();
            this.running.delete(t.id);
            if (scheduled && this.tasks.includes(t)) this._finishOccurrence(t, Date.now());
            this._flush();
            U.log('[планировщик] «' + (t.name || CMD_NAME[t.cmd]) + '»: ' + (st === 'ok' ? 'выполнено' : st === 'skip' ? 'пропущено' : 'ошибка') + ' (' + Math.round((run.end - when) / 1000) + ' с)');
        });
        return run;
    }
    async _exec(t, say) {
        const proc = this.proc, running = () => proc.state !== 'stopped';
        const needsServer = ['restart', 'stop', 'update', 'rcon', 'backup'].includes(t.cmd);
        if (t.skipOff && needsServer && !running()) { say('Сервер выключен — задание пропущено (включён пропуск).'); return { skip: true }; }
        const stopOpts = { save: t.save };
        switch (t.cmd) {
            case 'start': {
                if (running()) { say('Сервер уже запущен.'); return; }
                const r = proc.start(true);
                if (!r.ok) throw new Error(r.error || 'не удалось запустить');
                say('Сервер запускается (PID ' + proc.pid + ').');
                return;
            }
            case 'stop': {
                if (!running()) { say('Сервер уже остановлен.'); return; }
                say('Останавливаю сервер…');
                await proc.stop(stopOpts);
                if (proc.state !== 'stopped') throw new Error('сервер не остановился');
                say('Сервер остановлен.');
                return;
            }
            case 'restart': {
                say(running() ? 'Перезапускаю сервер…' : 'Сервер был выключен — запускаю.');
                const r = running() ? (await proc.stop(stopOpts), proc.state === 'stopped' ? await this._startWait() : { ok: false, error: 'сервер не остановился' }) : proc.start(true);
                if (!r.ok) throw new Error(r.error || 'не удалось запустить');
                say('Сервер запущен (PID ' + proc.pid + ').');
                return;
            }
            case 'rcon': {
                if (!this.rcon.isOpen) throw new Error('RCON не подключён (сервер выключен или не отвечает).');
                const m = await this.rcon.command(t.rcon, 15000);
                say('> ' + t.rcon);
                const text = m && typeof m === 'object' ? (m.Message !== undefined ? m.Message : JSON.stringify(m)) : String(m || '');
                say(text ? String(text).trim() : '(пустой ответ)');
                return;
            }
            case 'update': return this._update(t, say);
            case 'backup': {
                if (!this.backups) throw new Error('Менеджер бэкапов недоступен.');
                if (t.bkForce === false && running()) { say('Сервер запущен — бэкап пропущен (не включено «Всё равно создать бэкап»).'); return { skip: true }; }
                const include = t.bkScope === 'oxide' ? ['oxide'] : (t.bkScope === 'custom' && t.bkInclude && t.bkInclude.length ? t.bkInclude : undefined);
                say(include ? 'Создаю бэкап: ' + include.join(', ') + '…' : 'Создаю бэкап папки сервера…');
                const r = await this.backups.create({ src: 'schedule', note: t.name || '', force: true, include, save: t.save !== false, wait: true, log: say });
                say('Готово: бэкап ' + r.id + '.');
                return;
            }
        }
    }
    async _startWait() {
        for (let i = 0; i < 50 && this.rcon.isOpen; i++) await new Promise(r => setTimeout(r, 100));
        return this.proc.start(true);
    }
    async _update(t, say) {
        if (!this.updater) throw new Error('Модуль обновления недоступен.');
        const st = this.updater.settings;
        say('Обновление сервера: бэкап — ' + ({ none: 'не делать', data: 'только данные', full: 'вся папка сервера' }[st.scheduleBackup]) + (st.scheduleOnlyNeeded ? ', только если есть новые версии' : '') + '.');
        const r = await this.updater.run({ what: 'all', backup: st.scheduleBackup, onlyNeeded: st.scheduleOnlyNeeded, src: 'schedule', save: t.save !== false, log: say });
        if (r && r.skipped) return { skip: true };
    }

    // ---- HTTP ----
    async handle(req, res) {
        const json = (c, o) => { res.writeHead(c, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' }); res.end(JSON.stringify(o)); };
        try {
            const u = new URL(req.url, 'http://localhost');
            const op = u.pathname.slice('/api/sched/'.length);
            if (req.method === 'GET') {
                if (op === 'list') return json(200, { ok: true, now: Date.now(), tasks: this.list() });
                if (op === 'history') { const id = u.searchParams.get('id'); if (!this.tasks.some(x => x.id === id)) throw new HttpErr(404, 'Задание не найдено.'); return json(200, { ok: true, runs: this.getHistory(id) }); }
                throw new HttpErr(404, 'Неизвестная операция.');
            }
            if (req.method !== 'POST') throw new HttpErr(405, 'Метод не поддерживается.');
            if (req.headers['x-panel'] !== '1') throw new HttpErr(403, 'Forbidden');
            const body = await new Promise((resolve, reject) => {
                let n = 0; const ch = [];
                req.on('data', c => { n += c.length; if (n > 256 * 1024) { reject(new HttpErr(413, 'Слишком большой запрос.')); req.destroy(); } else ch.push(c); });
                req.on('end', () => { try { resolve(JSON.parse(Buffer.concat(ch).toString('utf8') || '{}')); } catch (e) { reject(new HttpErr(400, 'Некорректный запрос.')); } });
                req.on('error', reject);
            });
            if (op === 'save') return json(200, { ok: true, task: this.save(body.task) });
            if (op === 'delete') { this.remove(body.id); return json(200, { ok: true }); }
            if (op === 'run') {
                const t = this.tasks.find(x => x.id === body.id);
                if (!t) throw new HttpErr(404, 'Задание не найдено.');
                this.run(t, 'Вручную', false);
                return json(200, { ok: true });
            }
            throw new HttpErr(404, 'Неизвестная операция.');
        } catch (e) {
            const err = e instanceof HttpErr ? e : new HttpErr(500, 'Ошибка: ' + (e && e.message));
            if (res.headersSent) { res.destroy(); return; }
            json(err.code, { ok: false, error: err.message });
        }
    }

    close() { clearInterval(this.timer); this._flush(); }
}

module.exports = { Scheduler, wallToEpoch, epochToWall, addPeriods, nextAfter, parseWall };
