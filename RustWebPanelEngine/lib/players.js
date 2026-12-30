'use strict';
// Вкладка «Список игроков»: то, чего нет в RCON.
//  • журнал событий игроков (входы, выходы, кики, баны, муты, предупреждения, строки консоли с их SteamID) — в SQLite;
//  • списки администраторов/модераторов (users.cfg) и банов (bans.cfg) из папки сервера;
//  • белый список (хранится в панели; на сервер уходят команды whitelist.add / whitelist.remove — работает, если стоит плагин белого списка);
//  • страна по IP (ipwho.is, результат хранится в базе).
const fs = require('fs');
const path = require('path');
const { parse, argValue } = require('./startbat');
const { tr, setLang } = require('./i18n');

const STEAMID = /\b(7656119\d{10})\b/;
const JOIN = /(\d{1,3}(?:\.\d{1,3}){3}):\d+\/(\d{17})\/(.+?) joined \[/;
const LEAVE = /(\d{1,3}(?:\.\d{1,3}){3}):\d+\/(\d{17})\/(.+?) disconnecting: (.*)$/;
const VIOLATIONS = ['kick', 'ban', 'tempban', 'unban', 'mute', 'unmute', 'warn'];
const KINDS = VIOLATIONS.concat(['join', 'leave', 'console']);
const KEEP_DAYS = 365;
const PER_PLAYER = 1500;

const { GeoIP } = require('./geoip');

class HttpErr extends Error { constructor(code, msg) { super(msg); this.code = code; } }

const isPrivateIp = (ip) => /^(10\.|127\.|0\.|169\.254\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/.test(ip) || !/^\d{1,3}(\.\d{1,3}){3}$/.test(ip);

class Players {
    // deps: { db, cfg, proc }
    constructor(deps) {
        Object.assign(this, deps);
        const d = this.db.db;
        d.exec(`CREATE TABLE IF NOT EXISTS players (steamid TEXT PRIMARY KEY, name TEXT NOT NULL, ip TEXT, first_seen INTEGER NOT NULL, last_seen INTEGER NOT NULL) WITHOUT ROWID`);
        d.exec(`CREATE TABLE IF NOT EXISTS player_events (id INTEGER PRIMARY KEY AUTOINCREMENT, steamid TEXT NOT NULL, ts INTEGER NOT NULL, kind TEXT NOT NULL, detail TEXT NOT NULL DEFAULT '')`);
        d.exec(`CREATE INDEX IF NOT EXISTS ix_pe ON player_events (steamid, ts)`);
        d.exec(`CREATE TABLE IF NOT EXISTS geo (ip TEXT PRIMARY KEY, cc TEXT, country TEXT, ts INTEGER NOT NULL) WITHOUT ROWID`);
        try { this.db.run('DELETE FROM player_events WHERE ts < ?', Date.now() - KEEP_DAYS * 86400e3); } catch (e) { /* не критично */ }
        this.geoip = new GeoIP(this.dataDir, this.db);
        this.proc.on('log', (lines) => { try { this._onLines(lines); } catch (e) { /* журнал игроков не должен ломать консоль */ } });
        // История сессий с момента последнего запуска сервера (в памяти). События берём у плагина PanelTools (paneltools.events);
        // без плагина — только входы и выходы из строк консоли.
        this._histReset();
        this._prevState = this.proc.state;
        this.proc.on('state', (snap) => { const st = snap && snap.state; if (st === 'running' && this._prevState !== 'running') this._histReset(); this._prevState = st; });
        this._histTimer = setInterval(() => { this._histPoll().catch(() => {}); }, 3000);
        if (this._histTimer.unref) this._histTimer.unref();
    }

    // ---- история сессий ----
    _histReset() { this.hist = { boot: null, since: 0, plugin: false, busy: false, sid: 0, sessions: [], started: Date.now() }; }
    _openSession(id) { const l = this.hist.sessions; for (let i = l.length - 1; i >= 0; i--) if (l[i].steamid === id && !l[i].leave) return l[i]; return null; }
    _histApply(e) {
        const h = this.hist, id = String(e.id || '');
        if (!/^\d{17}$/.test(id)) return;
        const pos = (o) => ({ ts: e.ts, x: e.x != null ? e.x : null, z: e.z != null ? e.z : null, cell: e.g || '' });
        if (e.k === 'j') {
            const old = this._openSession(id);
            if (old) old.leave = { ts: e.ts, x: null, z: null, cell: '', reason: tr('players_server.lostLeave') };
            h.sessions.push({ sid: ++h.sid, steamid: id, name: String(e.n || id).slice(0, 100), ip: e.ip || '', join: pos(), leave: null, events: [] });
            if (h.sessions.length > 3000) h.sessions.splice(0, h.sessions.length - 3000);
            return;
        }
        let s = this._openSession(id);
        if (e.k === 'l') {
            if (!s) return;                                   // выход без входа (игрок был в сети до загрузки плагина) — пропускаем
            s.leave = Object.assign(pos(), { reason: String(e.r || '') });
            return;
        }
        if (!s) return;                                       // событие игрока, которого нет в сети (например, убит спящий) — в историю сессий не пишем
        const ev = { ts: e.ts, k: e.k };
        if (e.k === 'c') { ev.m = String(e.m || ''); ev.ch = String(e.ch || ''); }
        else if (e.k === 'k') { ev.t = String(e.t || ''); ev.tp = e.tp === 'p' ? 'p' : 'n'; if (e.w) ev.w = String(e.w); }
        else if (e.k === 'd') { ev.by = String(e.by || ''); ev.bt = e.bt || 'n'; if (e.w) ev.w = String(e.w); if (e.g) ev.g = e.g; }
        else return;
        s.events.push(ev);
        if (s.events.length > 1000) s.events.splice(0, s.events.length - 1000);
    }
    async _histPoll() {
        const h = this.hist;
        if (h.busy || !this.rcon || !this.rcon.isOpen || this.proc.state !== 'running') return;
        h.busy = true;
        try {
            for (let i = 0; i < 12; i++) {
                const reqSince = this.hist.since;
                let m; try { m = await this.rcon.command('paneltools.events ' + reqSince, 6000); } catch (e) { return; }
                let j; try { j = JSON.parse(m.Message); } catch (e) { h.plugin = false; return; }   // плагина нет: «Unknown command»
                if (!j || typeof j !== 'object' || j.boot == null || !Array.isArray(j.ev)) { h.plugin = false; return; }
                if (this.hist.boot !== j.boot) {                          // плагин (или сервер) перезапущен — история начинается заново
                    this._histReset(); this.hist.boot = j.boot; this.hist.plugin = true;
                    if (reqSince !== 0) continue;                 // этот ответ считался для старого номера — спросим заново с нуля
                }
                const hh = this.hist;
                hh.plugin = true;
                for (const e of j.ev) { try { this._histApply(e); } catch (er) { /* битое событие пропускаем */ } }
                hh.since = j.last || hh.since;
                if (!j.more) break;
            }
        } finally { this.hist.busy = false; }
    }
    history() {
        const h = this.hist;
        return {
            plugin: h.plugin, started: h.started, now: Date.now(),
            sessions: h.sessions.map(s => ({ sid: s.sid, steamid: s.steamid, name: s.name, ip: s.ip, join: s.join, leave: s.leave, ec: s.events.length })).reverse()
        };
    }
    historyEvents(sid) { const s = this.hist.sessions.find(x => x.sid === sid); return s ? s.events : []; }

    // ---- журнал ----
    _event(steamid, kind, detail, ts) {
        this.db.run('INSERT INTO player_events (steamid, ts, kind, detail) VALUES (?, ?, ?, ?)', steamid, ts || Date.now(), kind, String(detail || '').slice(0, 400));
        const n = this.db.one('SELECT COUNT(*) AS n FROM player_events WHERE steamid = ?', steamid).n;
        if (n > PER_PLAYER) this.db.run('DELETE FROM player_events WHERE id IN (SELECT id FROM player_events WHERE steamid = ? ORDER BY id LIMIT ?)', steamid, n - PER_PLAYER);
    }
    _seen(steamid, name, ip, ts) {
        this.db.run('INSERT INTO players (steamid, name, ip, first_seen, last_seen) VALUES (?, ?, ?, ?, ?) ON CONFLICT(steamid) DO UPDATE SET name = excluded.name, ip = COALESCE(excluded.ip, ip), last_seen = excluded.last_seen', steamid, String(name).slice(0, 100), ip || null, ts, ts);
    }
    _onLines(lines) {
        for (const l of lines) {
            if (l.src === 'sys') continue;
            const t = String(l.text || ''), ts = l.ts || Date.now();
            let m = JOIN.exec(t);
            if (m) { this._seen(m[2], m[3], m[1], ts); this._event(m[2], 'join', 'IP ' + m[1], ts); if (!this.hist.plugin) this._histApply({ k: 'j', id: m[2], n: m[3], ip: m[1], ts }); continue; }
            m = LEAVE.exec(t);
            if (m) {
                this._seen(m[2], m[3], m[1], ts);
                const reason = m[4].trim();
                this._event(m[2], 'leave', reason, ts);
                if (!this.hist.plugin) this._histApply({ k: 'l', id: m[2], n: m[3], r: reason, ts });
                if (/kick/i.test(reason)) this._event(m[2], 'kick', tr('players_server.byServer', { reason }), ts);
                else if (/\bban/i.test(reason)) this._event(m[2], 'ban', tr('players_server.byServer', { reason }), ts);
                continue;
            }
            m = STEAMID.exec(t);
            if (m) this._event(m[1], 'console', t, ts);
        }
    }

    // ---- файлы сервера ----
    _cfgDir() {
        const s = this.cfg.data.server;
        if (!s.dir) return null;
        const p = parse(s.startBat);
        if (!p.exe) return null;
        const exeDir = path.dirname(path.resolve(s.dir, p.exe));
        const identity = argValue(p.args, '+server.identity') || 'my_server_identity';
        return path.join(exeDir, 'server', identity, 'cfg');
    }
    _readCfg(name) {
        const d = this._cfgDir();
        if (!d) return [];
        let text; try { text = fs.readFileSync(path.join(d, name), 'utf8'); } catch (e) { return []; }
        return text.split(/\r?\n/).map(x => x.trim()).filter(Boolean);
    }
    // строка вида: ownerid 7656... "name" "reason" [expiry]
    _tokens(line) { return (line.match(/"[^"]*"|\S+/g) || []).map(x => x.replace(/^"|"$/g, '')); }

    lists() {
        const admins = [];
        for (const l of this._readCfg('users.cfg')) {
            const t = this._tokens(l);
            if ((t[0] === 'ownerid' || t[0] === 'moderatorid') && /^\d{17}$/.test(t[1] || '')) admins.push({ steamid: t[1], name: t[2] || '', note: t[3] || '', role: t[0] === 'ownerid' ? 'admin' : 'moderator' });
        }
        const bans = [];
        for (const l of this._readCfg('bans.cfg')) {
            const t = this._tokens(l);
            if (t[0] === 'banid' && /^\d{17}$/.test(t[1] || '')) { const exp = parseInt(t[4], 10); bans.push({ steamid: t[1], name: t[2] || '', reason: t[3] || '', expiry: exp > 0 ? exp * 1000 : null }); }
        }
        const now = Date.now();
        const live = bans.filter(b => !b.expiry || b.expiry > now);
        const whitelist = this.db.getSetting('players_whitelist', []);
        // имена из журнала для тех, у кого в файле имени нет
        const names = (id) => { const r = this.db.one('SELECT name FROM players WHERE steamid = ?', id); return r ? r.name : ''; };
        for (const a of admins) if (!a.name) a.name = names(a.steamid);
        for (const b of live) if (!b.name) b.name = names(b.steamid);
        for (const w of whitelist) if (!w.name) w.name = names(w.steamid);
        return { admins, bans: live, whitelist, cfgDir: this._cfgDir() };
    }

    // ---- карточки игрока ----
    info(steamid) {
        const p = this.db.one('SELECT * FROM players WHERE steamid = ?', steamid) || null;
        const events = this.db.all("SELECT ts, kind, detail FROM player_events WHERE steamid = ? AND kind IN ('join','leave','console') ORDER BY id DESC LIMIT 300", steamid);
        const sessions = this.db.all("SELECT ts, kind FROM player_events WHERE steamid = ? AND kind IN ('join','leave') ORDER BY id DESC LIMIT 2", steamid);
        const lastJoin = this.db.one("SELECT ts FROM player_events WHERE steamid = ? AND kind = 'join' ORDER BY id DESC LIMIT 1", steamid);
        const lastLeave = this.db.one("SELECT ts FROM player_events WHERE steamid = ? AND kind = 'leave' ORDER BY id DESC LIMIT 1", steamid);
        return { player: p, lastJoin: lastJoin ? lastJoin.ts : null, lastLeave: lastLeave ? lastLeave.ts : null, events, sessions };
    }
    violations(steamid) {
        const q = VIOLATIONS.map(() => '?').join(',');
        return this.db.all('SELECT ts, kind, detail FROM player_events WHERE steamid = ? AND kind IN (' + q + ') ORDER BY id DESC LIMIT 300', steamid, ...VIOLATIONS);
    }
    violationCounts() {
        const q = VIOLATIONS.map(() => '?').join(',');
        const out = {};
        for (const r of this.db.all('SELECT steamid, COUNT(*) AS n FROM player_events WHERE kind IN (' + q + ') GROUP BY steamid', ...VIOLATIONS)) out[r.steamid] = r.n;
        return out;
    }

    // ---- страна по IP ----
    async geo(ips) {
        const out = {}, need = [];
        this.geoip.maybeUpdate();
        const maxAge = 30 * 86400e3, now = Date.now();
        for (const ip of ips.slice(0, 60)) {
            if (isPrivateIp(ip)) { out[ip] = { cc: '', country: tr('players_server.localNet') }; continue; }
            const lc = this.geoip.lookup(ip);
            if (lc) { out[ip] = { cc: lc, country: this.geoip.countryName(lc) }; continue; }     // локальная база: без сети и без кэша
            const r = this.db.one('SELECT cc, country, ts FROM geo WHERE ip = ?', ip);
            if (r && now - r.ts < maxAge) out[ip] = { cc: r.cc || '', country: r.country || '' };
            else need.push(ip);
        }
        // за один запрос — не больше 6 новых адресов; остальные придут при следующем опросе
        await Promise.all(need.slice(0, 6).map(async (ip) => {
            try {
                const res = await fetch('https://ipwho.is/' + encodeURIComponent(ip) + '?fields=success,country,country_code', { signal: AbortSignal.timeout(4000), headers: { 'User-Agent': 'RustWebPanel' } });
                const j = await res.json();
                if (j && j.success) { out[ip] = { cc: String(j.country_code || '').toLowerCase(), country: j.country || '' }; this.db.run('INSERT INTO geo (ip, cc, country, ts) VALUES (?, ?, ?, ?) ON CONFLICT(ip) DO UPDATE SET cc = excluded.cc, country = excluded.country, ts = excluded.ts', ip, out[ip].cc, out[ip].country, now); }
            } catch (e) { /* нет связи — страна просто не покажется */ }
        }));
        return out;
    }

    // ---- каталог предметов (его отдаёт плагин PanelTools, панель хранит копию) и иконки ----
    items() { const l = this.db.getSetting('items_catalog', null); return Array.isArray(l) && l.length ? l : null; }
    setItems(list) {
        if (!Array.isArray(list) || list.length > 5000) throw new HttpErr(400, tr('players_server.m01'));
        const ok = list.filter(x => Array.isArray(x) && /^[a-z0-9._-]{1,80}$/i.test(String(x[0]))).map(x => [String(x[0]), String(x[1] || x[0]).slice(0, 80), String(x[2] || '').slice(0, 40)]);
        if (!ok.length) throw new HttpErr(400, tr('players_server.m02'));
        this.db.setSetting('items_catalog', ok);
        return { ok: true, count: ok.length };
    }
    // Иконка предмета: берём один раз из интернета и кладём в папку данных панели
    async icon(short, res) {
        if (!/^[a-z0-9._-]{1,80}$/i.test(short)) throw new HttpErr(400, tr('players_server.m03'));
        const dir = path.join(this.dataDir, 'icons'), f = path.join(dir, short + '.png');
        this._noIcon = this._noIcon || new Map();
        const send = (buf) => { res.writeHead(200, { 'Content-Type': 'image/png', 'Cache-Control': 'public, max-age=604800' }); res.end(buf); };
        try { return send(fs.readFileSync(f)); } catch (e) { /* ещё не скачана */ }
        if (this._noIcon.get(short) > Date.now()) throw new HttpErr(404, tr('players_server.m04'));
        const urls = ['https://rustlabs.com/img/items180/' + short + '.png', 'https://www.rustedit.io/images/imagelibrary/' + short + '.png'];
        for (const u of urls) {
            try {
                const r = await fetch(u, { signal: AbortSignal.timeout(6000), headers: { 'User-Agent': 'RustWebPanel' } });
                if (!r.ok || !/image\/png/i.test(r.headers.get('content-type') || '')) continue;
                const buf = Buffer.from(await r.arrayBuffer());
                if (buf.length < 100 || buf.length > 600 * 1024) continue;
                fs.mkdirSync(dir, { recursive: true }); fs.writeFileSync(f, buf);
                return send(buf);
            } catch (e) { /* пробуем следующий источник */ }
        }
        this._noIcon.set(short, Date.now() + 10 * 60e3);
        throw new HttpErr(404, tr('players_server.m04'));
    }

    // ---- проверка блокировок через Steam Web API (нужен бесплатный ключ) ----
    async steamBans(id) {
        const key = this.db.getSetting('steam_api_key', '');
        if (!key) return { ok: true, nokey: true };
        const r = await fetch('https://api.steampowered.com/ISteamUser/GetPlayerBans/v1/?key=' + encodeURIComponent(key) + '&steamids=' + id, { signal: AbortSignal.timeout(8000), headers: { 'User-Agent': 'RustWebPanel' } });
        if (r.status === 401 || r.status === 403) { return { ok: true, badkey: true }; }
        if (!r.ok) throw new HttpErr(502, tr('players_server.steamErr', { code: r.status }));
        const j = await r.json(), p = j && j.players && j.players[0];
        if (!p) throw new HttpErr(404, tr('players_server.m05'));
        return { ok: true, bans: p };
    }
    // ---- баны на серверах через BattleMetrics (нужен бесплатный токен из battlemetrics.com/developers) ----
    async _bm(pathq, opt) {
        const tok = this.db.getSetting('bm_token', '');
        const r = await fetch('https://api.battlemetrics.com' + pathq, Object.assign({ signal: AbortSignal.timeout(10000), headers: { 'User-Agent': 'RustWebPanel', 'Authorization': 'Bearer ' + tok, 'Content-Type': 'application/json' } }, opt || {}));
        if (r.status === 401 || r.status === 403) { const e = new Error('badkey'); e.badkey = true; throw e; }
        if (r.status === 429) throw new HttpErr(429, tr('players_server.bmRate'));
        if (!r.ok) throw new HttpErr(502, tr('players_server.bmErr', { code: r.status }));
        return r.json();
    }
    async bmBans(id) {
        if (!this.db.getSetting('bm_token', '')) return { ok: true, nokey: true };
        try {
            const m = await this._bm('/players/match', { method: 'POST', body: JSON.stringify({ data: [{ type: 'identifier', attributes: { type: 'steamID', identifier: id } }] }) });
            const row = m && Array.isArray(m.data) && m.data.find(x => x && x.relationships && x.relationships.player && x.relationships.player.data);
            const pid = row && row.relationships.player.data.id;
            if (!pid) return { ok: true, found: false };
            const b = await this._bm('/bans?filter[player]=' + encodeURIComponent(pid) + '&include=server&sort=-timestamp&page[size]=50');
            const srv = {}; for (const x of (b.included || [])) if (x && x.type === 'server') srv[x.id] = x.attributes && x.attributes.name;
            const bans = (b.data || []).map(x => {
                const a = x.attributes || {}, sr = x.relationships && x.relationships.server && x.relationships.server.data;
                return { reason: String(a.reason || '').slice(0, 300), ts: a.timestamp || null, expires: a.expires || null, server: sr ? (srv[sr.id] || '') : '' };
            });
            return { ok: true, found: true, url: 'https://www.battlemetrics.com/players/' + pid, bans };
        } catch (e) { if (e && e.badkey) return { ok: true, badkey: true }; throw e; }
    }
    setBmToken(k) {
        k = String(k || '').trim();
        if (k && !/^[A-Za-z0-9._-]{20,3000}$/.test(k)) throw new HttpErr(400, tr('players_server.bmTokenFmt'));
        this.db.setSetting('bm_token', k);
        return { ok: true };
    }
    setSteamKey(k) {
        k = String(k || '').trim();
        if (k && !/^[0-9A-Fa-f]{32}$/.test(k)) throw new HttpErr(400, tr('players_server.m06'));
        this.db.setSetting('steam_api_key', k);
        return { ok: true };
    }

    // ---- запись событий из панели ----
    addEvent(b) {
        const steamid = String(b.steamid || '');
        if (!/^\d{17}$/.test(steamid)) throw new HttpErr(400, tr('players_server.m07'));
        if (!KINDS.includes(b.kind)) throw new HttpErr(400, tr('players_server.m08'));
        if (b.name) this._seen(steamid, String(b.name), null, Date.now());
        this._event(steamid, b.kind, b.detail);
        return { ok: true };
    }
    whitelist(b) {
        const steamid = String(b.steamid || '');
        if (!/^\d{17}$/.test(steamid)) throw new HttpErr(400, tr('players_server.m09'));
        let list = this.db.getSetting('players_whitelist', []);
        if (!Array.isArray(list)) list = [];
        if (b.op === 'add') { if (!list.some(x => x.steamid === steamid)) list.push({ steamid, name: String(b.name || '').slice(0, 100), added: Date.now() }); }
        else if (b.op === 'remove') list = list.filter(x => x.steamid !== steamid);
        else throw new HttpErr(400, tr('players_server.m10'));
        this.db.setSetting('players_whitelist', list);
        return { ok: true };
    }

    // ---- HTTP ----
    async handle(req, res) {
        setLang(req.headers['x-lang']);
        const json = (c, o) => { res.writeHead(c, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' }); res.end(JSON.stringify(o)); };
        try {
            const u = new URL(req.url, 'http://localhost');
            const op = u.pathname.slice('/api/players/'.length);
            const id = u.searchParams.get('steamid') || '';
            if (req.method === 'GET') {
                if (op === 'bmbans') { if (!/^\d{17}$/.test(id)) throw new HttpErr(400, tr('players_server.m07')); return json(200, await this.bmBans(id)); }
                if (op === 'lists') return json(200, Object.assign({ ok: true, violations: this.violationCounts() }, this.lists()));
                if (op === 'info' || op === 'violations') {
                    if (!/^\d{17}$/.test(id)) throw new HttpErr(400, tr('players_server.m07'));
                    return json(200, Object.assign({ ok: true }, op === 'info' ? this.info(id) : { items: this.violations(id), player: this.info(id).player }));
                }
                if (op === 'history') return json(200, Object.assign({ ok: true }, this.history()));
                if (op === 'history-events') return json(200, { ok: true, events: this.historyEvents(parseInt(u.searchParams.get('sid'), 10)) });
                if (op === 'geo') return json(200, { ok: true, geo: await this.geo((u.searchParams.get('ips') || '').split(',').filter(Boolean)) });
                if (op === 'geoip') return json(200, this.geoip.status());
                if (op === 'items') return json(200, { ok: true, items: this.items() });
                if (op === 'icon') return await this.icon(u.searchParams.get('s') || '', res);
                if (op === 'steambans') { if (!/^\d{17}$/.test(id)) throw new HttpErr(400, tr('players_server.m07')); return json(200, await this.steamBans(id)); }
                throw new HttpErr(404, tr('players_server.m10'));
            }
            if (req.method !== 'POST') throw new HttpErr(405, tr('players_server.m11'));
            if (req.headers['x-panel'] !== '1') throw new HttpErr(403, 'Forbidden');
            const body = await new Promise((resolve, reject) => {
                let n = 0; const ch = [];
                req.on('data', c => { n += c.length; if (n > 512 * 1024) { reject(new HttpErr(413, tr('players_server.m12'))); req.destroy(); } else ch.push(c); });
                req.on('end', () => { try { resolve(JSON.parse(Buffer.concat(ch).toString('utf8') || '{}')); } catch (e) { reject(new HttpErr(400, tr('players_server.m13'))); } });
                req.on('error', reject);
            });
            if (op === 'event') return json(200, this.addEvent(body));
            if (op === 'whitelist') return json(200, this.whitelist(body));
            if (op === 'items') return json(200, this.setItems(body.items));
            if (op === 'geoip-download') return json(200, await this.geoip.download());
            if (op === 'geoip-enable') return json(200, this.geoip.setEnabled(body.value));
            if (op === 'steamkey') return json(200, this.setSteamKey(body.key));
            if (op === 'bmtoken') return json(200, this.setBmToken(body.key));
            throw new HttpErr(404, tr('players_server.m10'));
        } catch (e) {
            if (res.headersSent) { res.destroy(); return; }
            const err = e instanceof HttpErr ? e : new HttpErr(500, tr('players_server.error', { msg: String(e && e.message) }));
            json(err.code, { ok: false, error: err.message });
        }
    }
}

module.exports = { Players };
