'use strict';
// Единая база данных панели: data/panel.db (SQLite, встроенный в Node.js модуль node:sqlite — без установки и без нативных зависимостей).
// Здесь лежат все настройки и данные панели: настройки, задания планировщика и их история, настройки и журнал бэкапов.
// Старые файлы config.json / scheduler.json / backups.json при первом запуске переносятся сюда автоматически
// и переименовываются в *.json.imported (их можно удалить вручную, когда убедитесь, что всё на месте).
const fs = require('fs');
const path = require('path');

// модуль помечен как экспериментальный, и Node печатает об этом предупреждение — оно в логе только мешает
let sqlite;
{
    const orig = process.emitWarning;
    process.emitWarning = function (w, ...a) { if (/sqlite/i.test(String(w && w.message || w))) return; return orig.call(process, w, ...a); };
    try { sqlite = require('node:sqlite'); } finally { process.emitWarning = orig; }
}

const SCHEMA_VERSION = 1;
const SCHEMA = [
    `CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL) WITHOUT ROWID`,
    // настройки: одна строка на раздел, значение — JSON
    `CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL, updated INTEGER NOT NULL) WITHOUT ROWID`,
    // планировщик
    `CREATE TABLE IF NOT EXISTS sched_tasks (id TEXT PRIMARY KEY, pos INTEGER NOT NULL, data TEXT NOT NULL) WITHOUT ROWID`,
    `CREATE TABLE IF NOT EXISTS sched_runs (task_id TEXT NOT NULL, n INTEGER NOT NULL, data TEXT NOT NULL, PRIMARY KEY (task_id, n)) WITHOUT ROWID`,
    // журнал операций бэкапов
    `CREATE TABLE IF NOT EXISTS backup_jobs (id TEXT PRIMARY KEY, when_ts INTEGER NOT NULL, data TEXT NOT NULL) WITHOUT ROWID`
];

class PanelDb {
    constructor(file, opts) {
        opts = opts || {};
        fs.mkdirSync(path.dirname(file), { recursive: true });
        this.file = file;
        this.db = new sqlite.DatabaseSync(file, opts.readOnly ? { readOnly: true } : {});
        this.db.exec('PRAGMA busy_timeout = 5000');
        if (!opts.readOnly) {
            this.db.exec('PRAGMA journal_mode = WAL');
            this.db.exec('PRAGMA synchronous = NORMAL');
            this.db.exec('PRAGMA foreign_keys = ON');
            for (const q of SCHEMA) this.db.exec(q);
            const v = this.db.prepare('PRAGMA user_version').get().user_version;
            if (v > SCHEMA_VERSION) throw new Error('База данных создана более новой версией панели (схема ' + v + ').');
            if (v < SCHEMA_VERSION) this.db.exec('PRAGMA user_version = ' + SCHEMA_VERSION);
        }
        this._st = new Map();
    }

    prep(sql) {
        let s = this._st.get(sql);
        if (!s) { s = this.db.prepare(sql); this._st.set(sql, s); }
        return s;
    }
    run(sql, ...a) { return this.prep(sql).run(...a); }
    all(sql, ...a) { return this.prep(sql).all(...a); }
    one(sql, ...a) { return this.prep(sql).get(...a); }

    // всё внутри fn выполняется одной транзакцией: либо записано целиком, либо не записано совсем
    tx(fn) {
        if (this._depth) return fn();            // вложенный вызов — работаем в уже открытой транзакции
        this.db.exec('BEGIN IMMEDIATE');
        this._depth = 1;
        try { const r = fn(); this.db.exec('COMMIT'); return r; }
        catch (e) { try { this.db.exec('ROLLBACK'); } catch (e2) { /* уже откатилась */ } throw e; }
        finally { this._depth = 0; }
    }

    // ---- настройки ----
    getSetting(key, def) {
        const r = this.one('SELECT value FROM settings WHERE key = ?', key);
        if (!r) return def;
        try { return JSON.parse(r.value); } catch (e) { return def; }
    }
    setSetting(key, val) {
        this.run('INSERT INTO settings (key, value, updated) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated = excluded.updated', key, JSON.stringify(val), Date.now());
    }
    getMeta(key) { const r = this.one('SELECT value FROM meta WHERE key = ?', key); return r ? r.value : null; }
    setMeta(key, val) { this.run('INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value', key, String(val)); }

    // ---- планировщик ----
    loadSched() {
        const tasks = [], history = {};
        for (const r of this.all('SELECT data FROM sched_tasks ORDER BY pos')) { try { tasks.push(JSON.parse(r.data)); } catch (e) { /* битая строка */ } }
        for (const r of this.all('SELECT task_id, data FROM sched_runs ORDER BY task_id, n')) { try { (history[r.task_id] = history[r.task_id] || []).push(JSON.parse(r.data)); } catch (e) { /* битая строка */ } }
        return { tasks, history };
    }
    saveSched(tasks, history) {
        this.tx(() => {
            this.run('DELETE FROM sched_tasks');
            this.run('DELETE FROM sched_runs');
            tasks.forEach((t, i) => this.run('INSERT INTO sched_tasks (id, pos, data) VALUES (?, ?, ?)', t.id, i, JSON.stringify(t)));
            for (const id of Object.keys(history || {})) {
                if (!tasks.some(t => t.id === id)) continue;
                (history[id] || []).forEach((r, n) => this.run('INSERT INTO sched_runs (task_id, n, data) VALUES (?, ?, ?)', id, n, JSON.stringify(r)));
            }
        });
    }

    // ---- журнал бэкапов ----
    loadBackupJobs() {
        const out = [];
        for (const r of this.all('SELECT data FROM backup_jobs ORDER BY when_ts, id')) { try { out.push(JSON.parse(r.data)); } catch (e) { /* битая строка */ } }
        return out;
    }
    saveBackupJobs(jobs) {
        this.tx(() => {
            this.run('DELETE FROM backup_jobs');
            for (const j of jobs) this.run('INSERT OR REPLACE INTO backup_jobs (id, when_ts, data) VALUES (?, ?, ?)', String(j.id), j.when || 0, JSON.stringify(j));
        });
    }

    // ---- перенос из старых .json-файлов ----
    importLegacy(dataDir, log) {
        log = log || (() => {});
        const done = [];
        const readJson = (name) => {
            const f = path.join(dataDir, name);
            if (!fs.existsSync(f) || this.getMeta('imported:' + name)) return null;
            try { return { f, j: JSON.parse(fs.readFileSync(f, 'utf8')) }; }
            catch (e) { log('[база] не удалось прочитать ' + name + ' (' + e.message + ') — файл оставлен как есть, он не перенесён.'); return null; }
        };
        const mark = (name, r) => {
            this.setMeta('imported:' + name, new Date().toISOString());
            done.push(r.f);
        };
        this.tx(() => {
            let r = readJson('config.json');
            if (r && r.j && typeof r.j === 'object') {
                for (const k of Object.keys(r.j)) if (r.j[k] && typeof r.j[k] === 'object') this.setSetting(k, r.j[k]);
                mark('config.json', r);
            }
            r = readJson('scheduler.json');
            if (r && r.j && typeof r.j === 'object') {
                const tasks = Array.isArray(r.j.tasks) ? r.j.tasks.filter(t => t && typeof t.id === 'string') : [];
                this.run('DELETE FROM sched_tasks'); this.run('DELETE FROM sched_runs');
                tasks.forEach((t, i) => this.run('INSERT OR REPLACE INTO sched_tasks (id, pos, data) VALUES (?, ?, ?)', t.id, i, JSON.stringify(t)));
                const h = r.j.history && typeof r.j.history === 'object' ? r.j.history : {};
                for (const id of Object.keys(h)) if (Array.isArray(h[id])) h[id].forEach((x, n) => this.run('INSERT OR REPLACE INTO sched_runs (task_id, n, data) VALUES (?, ?, ?)', id, n, JSON.stringify(x)));
                mark('scheduler.json', r);
            }
            r = readJson('backups.json');
            if (r && r.j && typeof r.j === 'object') {
                if (r.j.settings && typeof r.j.settings === 'object') this.setSetting('backups', r.j.settings);
                if (Array.isArray(r.j.jobs)) {
                    this.run('DELETE FROM backup_jobs');
                    r.j.jobs.forEach(j => j && this.run('INSERT OR REPLACE INTO backup_jobs (id, when_ts, data) VALUES (?, ?, ?)', String(j.id || Math.random().toString(16).slice(2, 10)), j.when || 0, JSON.stringify(j)));
                }
                mark('backups.json', r);
            }
        });
        for (const f of done) {
            try { fs.renameSync(f, f + '.imported'); log('[база] перенесено в panel.db: ' + path.basename(f) + ' (файл переименован в ' + path.basename(f) + '.imported)'); }
            catch (e) { log('[база] ' + path.basename(f) + ' перенесён, но переименовать файл не удалось: ' + e.message); }
        }
    }

    close() { try { this.db.close(); } catch (e) { /* уже закрыта */ } }
}

// порт панели для launcher.js: читает базу только на чтение; null, если базы или настроек нет
function readPortSync(dataDir) {
    const f = path.join(dataDir, 'panel.db');
    if (!fs.existsSync(f)) return null;
    let d;
    try {
        d = new PanelDb(f, { readOnly: true });
        const h = d.getSetting('http', null);
        const p = h && parseInt(h.port, 10);
        return p > 0 && p < 65536 ? p : null;
    } catch (e) { return null; }
    finally { if (d) d.close(); }
}

module.exports = { PanelDb, readPortSync };
