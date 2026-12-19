'use strict';
// Управление процессом сервера Rust: запуск, остановка, принудительное завершение, автозапуск после падения,
// сбор вывода процесса (с первой миллисекунды) и охранник, который гасит сервер, если панель исчезла.
const cp = require('child_process');
const fs = require('fs');
const path = require('path');
const EventEmitter = require('events');
const { StringDecoder } = require('string_decoder');
const U = require('./util');
const { parse, argValue, maskArgs } = require('./startbat');

const LOG_MAX = 2000;                 // строк консоли, которые панель помнит (новое подключение получает их сразу)
const ANSI = /\x1b\[[0-9;?]*[A-Za-z]/g;
const SILENT_WAIT_MS = 20000;         // сколько ждём вывод из процесса, прежде чем читать лог-файл
const RESTART_DELAY_MS = 5000;
const RESTART_LIMIT = 5;              // не больше стольких автоперезапусков за 10 минут
const RESTART_WINDOW_MS = 10 * 60 * 1000;

class ProcMan extends EventEmitter {
    constructor({ cfg, rcon, stats, dataDir }) {
        super();
        this.cfg = cfg;
        this.rcon = rcon;
        this.stats = stats;
        this.pidFile = path.join(dataDir, 'server.pid');

        this.state = 'stopped';       // stopped | running | stopping | orphan (сервер от прошлого сеанса панели)
        this.pid = null;
        this.child = null;
        this.startedAt = null;
        this.exitInfo = null;
        this.wantStop = false;        // остановка запрошена панелью — автозапуск не нужен

        this.log = [];
        this.batch = [];
        this.flushT = null;
        this.decoders = {};
        this.partial = {};
        this.lineCount = 0;

        this.restartTimes = [];
        this.restartTimer = null;
        this.stopTimer = null;
        this.tailT = null;
        this.silentT = null;
        this.orphanT = null;

        this._adoptOrphan();
    }

    snapshot() {
        return { state: this.state, pid: this.pid, startedAt: this.startedAt, exit: this.exitInfo, ready: !!this.ready };
    }

    _flushNow() {
        clearTimeout(this.flushT);
        this.flushT = null;
        if (!this.batch.length) return;
        const b = this.batch;
        this.batch = [];
        this.emit('log', b);
    }

    _setState(s) {
        if (this.state === s) return;
        this._flushNow();                 // строки консоли не должны отставать от смены состояния
        this.state = s;
        if (s === 'stopped') this.ready = false;
        this.emit('state', this.snapshot());
        if (s === 'stopped') this.emit('stopped');
    }

    // ---------- журнал консоли ----------
    _line(src, text) {
        const e = { ts: Date.now(), src, text };
        // Rust пишет «Server startup complete», когда мир загружен и сервер принимает игроков
        if (!this.ready && this.state === 'running' && src !== 'sys' && /Server startup complete/i.test(text)) { this.ready = true; this._flushNow(); this.emit('state', this.snapshot()); }
        this.log.push(e);
        if (this.log.length > LOG_MAX) this.log.splice(0, this.log.length - LOG_MAX);
        this.batch.push(e);
        if (!this.flushT) this.flushT = setTimeout(() => this._flushNow(), 100);
    }

    sys(text) { this._line('sys', text); U.log('[сервер] ' + text); }

    // Сервер (или система вывода) иногда присылает каждую строку дважды: по stdout и stderr, либо ещё и через лог-файл.
    // Такая копия — та же строка из ДРУГОГО потока в течение 2 с (или та же строка тем же потоком в пределах 30 мс) — отбрасывается.
    _isDup(key, text) {
        const now = Date.now(), r = this.recent || (this.recent = []);
        while (r.length && now - r[0].ts > 2000) r.shift();
        for (let i = r.length - 1; i >= 0; i--) {
            const x = r[i];
            if (x.text !== text || x.used) continue;
            if (x.key !== key) { x.used = true; return true; }
            if (now - x.ts < 30) { x.used = true; return true; }
        }
        r.push({ key, text, ts: now, used: false });
        if (r.length > 200) r.shift();
        return false;
    }

    _feed(src, buf, key) {
        key = key || src;
        const dec = this.decoders[key] || (this.decoders[key] = new StringDecoder('utf8'));
        const parts = ((this.partial[key] || '') + dec.write(buf)).split(/\r\n|\n|\r/);
        this.partial[key] = parts.pop();
        for (const p of parts) {
            const t = p.replace(ANSI, '');
            if (!t.trim()) continue;
            this.lineCount++;
            if (this._isDup(key, t)) continue;
            this._line(src, t);
        }
    }

    _flushPartial() {
        for (const k of Object.keys(this.partial)) {
            const t = (this.partial[k] || '').replace(ANSI, '');
            if (t.trim()) this._line(k === 'err' ? 'err' : 'out', t);
        }
        this.partial = {};
        this.decoders = {};
    }

    // ---------- параметры запуска ----------
    launchInfo() {
        const s = this.cfg.data.server;
        const p = parse(s.startBat);
        const info = { exe: p.exe, args: p.args, warnings: p.warnings.slice(), ignored: p.ignored, dir: s.dir, exeAbs: null, logFile: null, error: null };
        if (!s.dir) { info.error = 'Укажите папку сервера'; return info; }
        try { if (!fs.statSync(s.dir).isDirectory()) throw new Error(); } catch (e) { info.error = 'Папка сервера не найдена: ' + s.dir; return info; }
        if (!p.exe) { info.error = 'В тексте Start.bat не найдена строка запуска RustDedicated'; return info; }
        let exe = path.resolve(s.dir, p.exe);
        if (!fs.existsSync(exe) && U.isWin && !path.extname(exe) && fs.existsSync(exe + '.exe')) exe += '.exe';
        info.exeAbs = exe;
        if (!fs.existsSync(exe)) { info.error = 'Не найден файл запуска: ' + exe; return info; }
        // Rust ищет Bundles, server/<identity>, относительные пути лога и т.п. от рабочей папки процесса, поэтому запускаем из папки с RustDedicated
        // (если Start.bat лежит выше, например rustds\RustDedicated.exe, то там Bundles не найдётся и сервер не загрузится)
        info.cwd = path.dirname(exe);
        const lf = s.logFile || argValue(p.args, '-logfile');
        if (lf && lf !== '-') info.logFile = path.resolve(info.cwd, lf);
        return info;
    }

    // ---------- запуск ----------
    start(manual) {
        if (this.state !== 'stopped') return { ok: false, error: 'Сервер уже запущен (состояние: ' + this.state + ')' };
        if (this.rcon.isOpen) return { ok: false, error: 'Сервер уже отвечает по RCON: похоже, он запущен не из панели. Остановите его и повторите' };
        const li = this.launchInfo();
        if (li.error) { this.sys(li.error); return { ok: false, error: li.error }; }

        clearTimeout(this.restartTimer);
        this.restartTimer = null;
        if (manual !== false) this.restartTimes = [];
        this.wantStop = false;
        this.exitInfo = null;
        this.lineCount = 0;
        this.partial = {};
        this.decoders = {};
        // каждый запуск сервера — новый журнал консоли (как в Minecraft-серверах)
        this._flushNow();
        this.log.length = 0; this.batch = []; this.recent = [];
        this.ready = false;
        this.emit('clear');

        let child;
        try {
            child = cp.spawn(li.exeAbs, li.args, { cwd: li.cwd || li.dir, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
        } catch (e) {
            this.sys('Не удалось запустить сервер: ' + e.message);
            return { ok: false, error: e.message };
        }
        child.on('error', (e) => this.sys('Ошибка процесса: ' + e.message));
        if (!child.pid) return { ok: false, error: 'Не удалось запустить процесс (см. консоль)' };

        this.child = child;
        this.pid = child.pid;
        this.startedAt = Date.now();
        child.stdout.on('data', (b) => this._feed('out', b));
        child.stderr.on('data', (b) => this._feed('err', b));
        child.stdin.on('error', () => {});
        child.on('close', (code, sig) => this._onExit(child, code, sig));

        try { fs.writeFileSync(this.pidFile, JSON.stringify({ pid: child.pid, exe: li.exeAbs, started: this.startedAt })); } catch (e) { /* не критично */ }
        this._spawnGuard(child.pid);
        this.stats.attach(child.pid);
        this.sys('Сервер запущен (PID ' + child.pid + '): ' + path.basename(li.exeAbs) + ' ' + maskArgs(li.args).join(' '));
        this._setupLog(li);
        this._setState('running');
        return { ok: true };
    }

    _spawnGuard(pid) {
        try {
            const g = cp.spawn(process.execPath, [path.join(__dirname, 'guard.js'), String(process.pid), String(pid)],
                { detached: true, stdio: 'ignore', windowsHide: true });
            g.on('error', () => {});
            g.unref();
        } catch (e) { this.sys('Охранник не запущен: ' + e.message + ' — при падении панели сервер может остаться работать'); }
    }

    _setupLog(li) {
        const mode = this.cfg.data.server.logMode;
        if (mode === 'file') {
            if (li.logFile) this._startTail(li.logFile);
            else this.sys('Режим чтения лог-файла включён, но в строке запуска нет -logfile');
            return;
        }
        if (mode === 'auto') {
            this.silentT = setTimeout(() => {
                if (this.lineCount > 0 || this.state !== 'running') return;
                if (li.logFile) {
                    this.sys('Вывод процесса пуст — читаю лог-файл: ' + li.logFile);
                    this._startTail(li.logFile);
                } else {
                    this.sys('Вывод процесса пуст. Добавьте в строку запуска -logfile "output.txt" — панель будет читать этот файл');
                }
            }, SILENT_WAIT_MS);
        }
    }

    _startTail(file) {
        this._stopTail();
        let pos = 0;
        const tick = () => {
            fs.stat(file, (e, st) => {
                if (e || !this.tailT) return;
                if (st.size < pos) pos = 0;                  // файл начали заново
                if (st.size === pos) return;
                const len = Math.min(st.size - pos, 1 << 20);
                try {
                    const fd = fs.openSync(file, 'r');
                    const b = Buffer.alloc(len);
                    const n = fs.readSync(fd, b, 0, len, pos);
                    fs.closeSync(fd);
                    pos += n;
                    this._feed('out', b.slice(0, n), 'tail');
                } catch (err) { /* файл занят — прочитаем в следующий раз */ }
            });
        };
        this.tailT = setInterval(tick, 500);
        tick();
    }

    _stopTail() {
        clearInterval(this.tailT);
        this.tailT = null;
    }

    _onExit(child, code, sig) {
        if (this.child !== child) return;
        this._stopTail();
        clearTimeout(this.silentT);
        this._flushPartial();
        this.stats.detach();
        this.child = null;
        this.pid = null;
        try { fs.unlinkSync(this.pidFile); } catch (e) {}
        clearTimeout(this.stopTimer);
        this.stopTimer = null;
        this.exitInfo = { code, signal: sig, at: Date.now() };
        const planned = this.wantStop;
        this.sys('Процесс сервера завершён' + (code !== null ? ' (код ' + code + ')' : sig ? ' (сигнал ' + sig + ')' : ''));
        this._setState('stopped');
        this.wantStop = false;
        if (!planned) {
            if (this.cfg.data.server.autoRestart) this._scheduleRestart();
            else this.sys('Сервер остановился не по команде панели. Автозапуск выключен.');
        }
    }

    _scheduleRestart() {
        const now = Date.now();
        this.restartTimes = this.restartTimes.filter((t) => now - t < RESTART_WINDOW_MS);
        if (this.restartTimes.length >= RESTART_LIMIT) {
            this.sys('Слишком много аварийных перезапусков (' + RESTART_LIMIT + ' за 10 минут) — автозапуск остановлен до ручного запуска');
            return;
        }
        this.restartTimes.push(now);
        this.sys('Автозапуск: перезапуск через ' + RESTART_DELAY_MS / 1000 + ' с (попытка ' + this.restartTimes.length + ')');
        this.restartTimer = setTimeout(() => { this.restartTimer = null; this.start(false); }, RESTART_DELAY_MS);
    }

    // ---------- остановка ----------
    _waitStopped() {
        return new Promise((resolve) => {
            if (this.state === 'stopped') resolve();
            else this.once('stopped', resolve);
        });
    }

    // Мягкая остановка: server.save, затем quit; если не успел за stopTimeoutSec — принудительно
    async stop(opts) {
        if (this.state === 'stopped') {
            if (this.restartTimer) { clearTimeout(this.restartTimer); this.restartTimer = null; this.sys('Автоперезапуск отменён'); }
            return;
        }
        if (this.state === 'stopping') return this._waitStopped();

        this.wantStop = true;
        this._setState('stopping');
        this.sys('Останавливаю сервер…');
        const sec = Math.max(5, +this.cfg.data.server.stopTimeoutSec || 60);
        this.stopTimer = setTimeout(() => {
            this.sys('Сервер не остановился за ' + sec + ' с — завершаю принудительно');
            this.kill();
        }, sec * 1000);

        if (this.rcon.isOpen) {
            if (!opts || opts.save !== false) {
                try { await this.rcon.command('server.save', 10000); } catch (e) { this.sys('server.save: ' + e.message); }
            }
            if (this.state !== 'stopped') this.rcon.command('quit', 3000).catch(() => {});
        } else {
            this.sys('RCON недоступен — завершаю принудительно');
            this.kill();
        }
        return this._waitStopped();
    }

    kill() {
        if (!this.pid) return;
        this.wantStop = true;
        if (this.state === 'running' || this.state === 'orphan') this._setState('stopping');
        this.sys('Принудительное завершение (PID ' + this.pid + ')');
        U.killTree(this.pid);
    }

    async restart() {
        await this.stop();
        if (this.state === 'stopped') {
            // процесс уже завершился, но RCON-сокет может закрыться на мгновение позже — иначе start() решит, что сервер ещё жив
            for (let i = 0; i < 50 && this.rcon.isOpen; i++) await new Promise((r) => setTimeout(r, 100));
            this.sys('Запускаю сервер заново…');
            return this.start();
        }
        return { ok: false, error: 'Сервер не остановился' };
    }

    // Для выхода самой панели: мягко остановить, а если не вышло за maxSec — убить
    async shutdown(maxSec) {
        if (this.state === 'stopped') return;
        const limit = new Promise((r) => setTimeout(r, maxSec * 1000));
        await Promise.race([this.stop(), limit]);
        if (this.state !== 'stopped') { this.kill(); await new Promise((r) => setTimeout(r, 1500)); }
    }

    killSync() {
        if (this.pid) U.killTreeSync(this.pid);
    }

    // ---------- ввод в консоль ----------
    // Через RCON, если он подключён (надёжно), иначе — в stdin процесса
    input(text) {
        text = String(text || '').trim();
        if (!text) return;
        this._line('sys', '> ' + text);
        if (this.rcon.isOpen) {
            this.rcon.command(text, 8000)
                .then((m) => {
                    if (m && m.Message) for (const l of String(m.Message).split(/\r?\n/)) if (l.trim()) this._line('out', l);
                })
                .catch((e) => this._line('sys', 'Команда не выполнена: ' + e.message));
            return;
        }
        if (this.child && this.child.stdin.writable) this.child.stdin.write(text + '\n');
        else this._line('sys', 'Команду некуда отправить: RCON не подключён, процесс не запущен');
    }

    // ---------- сервер от прошлого сеанса ----------
    _adoptOrphan() {
        let j;
        try { j = JSON.parse(fs.readFileSync(this.pidFile, 'utf8')); } catch (e) { return; }
        if (j && U.isAlive(j.pid) && /rustdedicated/.test(U.procName(j.pid))) {
            this.pid = j.pid;
            this.startedAt = j.started || null;
            this.state = 'orphan';
            this.sys('Найден сервер от прошлого сеанса панели (PID ' + j.pid + '). Его консоль недоступна — остановите его кнопкой панели.');
            this.stats.attach(j.pid);
            this.orphanT = setInterval(() => {
                if (U.isAlive(this.pid)) return;
                clearInterval(this.orphanT);
                this.stats.detach();
                this.pid = null;
                clearTimeout(this.stopTimer);
                try { fs.unlinkSync(this.pidFile); } catch (e) {}
                this.sys('Сервер от прошлого сеанса завершён');
                this.ready = true; this._setState('stopped');
            }, 2000);
        } else {
            try { fs.unlinkSync(this.pidFile); } catch (e) {}
        }
    }
}

module.exports = { ProcMan };
