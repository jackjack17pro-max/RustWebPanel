'use strict';
// Локальная база «IP → страна» (без запросов к внешним сервисам при каждом игроке).
// Источник: проект ip-location-db, набор geo-whois-asn-country (общественное достояние, CC0): CSV вида «начало,конец,КОД_СТРАНЫ».
// Скачивается один раз с jsDelivr (запасной источник — GitHub) в data/geoip/ и обновляется раз в месяц. Названия стран — из Intl на языке панели.
const fs = require('fs');
const path = require('path');
const { tr, getLang } = require('./i18n');

const PKG = 'geo-whois-asn-country';
const SOURCES = (f) => [
    'https://cdn.jsdelivr.net/npm/@ip-location-db/' + PKG + '/' + f,
    'https://raw.githubusercontent.com/sapics/ip-location-db/main/' + PKG + '/' + f
];
const FILES = { v4: PKG + '-ipv4.csv', v6: PKG + '-ipv6.csv' };
const MAX_AGE = 30 * 86400e3, RETRY = 6 * 3600e3, MAX_BYTES = 80 * 1024 * 1024;

function ip4num(s) {
    const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(s); if (!m) return null;
    const a = m.slice(1).map(Number); if (a.some(x => x > 255)) return null;
    return ((a[0] * 256 + a[1]) * 256 + a[2]) * 256 + a[3];
}
function ip6big(s) {
    s = String(s).trim().toLowerCase(); const pct = s.indexOf('%'); if (pct >= 0) s = s.slice(0, pct);
    let tail4 = null; const m4 = /^(.*:)(\d{1,3}(?:\.\d{1,3}){3})$/.exec(s);
    if (m4) { const n = ip4num(m4[2]); if (n === null) return null; s = m4[1] + ((n >>> 16).toString(16)) + ':' + ((n & 0xffff).toString(16)); }
    const parts = s.split('::'); if (parts.length > 2) return null;
    const head = parts[0] ? parts[0].split(':') : [], rest = parts.length === 2 && parts[1] ? parts[1].split(':') : [];
    let groups;
    if (parts.length === 2) { const fill = 8 - head.length - rest.length; if (fill < 1) return null; groups = head.concat(Array(fill).fill('0'), rest); } else groups = head;
    if (groups.length !== 8) return null;
    let v = 0n;
    for (const g of groups) { if (!/^[0-9a-f]{1,4}$/.test(g)) return null; v = (v << 16n) | BigInt('0x' + g); }
    return v;
}

class GeoIP {
    constructor(dataDir, db) {
        this.dir = path.join(dataDir, 'geoip'); this.db = db;
        this.v4 = null; this.v6 = null; this.meta = null;
        this.busy = false; this.lastTry = 0; this.lastError = '';
        this.names = {};
        this._load();
    }
    get ready() { return !!(this.v4 && this.v4.n > 0); }
    get enabled() { return this.db.getSetting('geoip_auto', true) !== false; }
    setEnabled(on) { this.db.setSetting('geoip_auto', !!on); return { ok: true }; }

    _parse(text, v6) {
        const starts = [], ends = [], cc = [];
        for (const line of String(text).split('\n')) {
            const p = line.trim().split(',');
            if (p.length < 3 || !/^[A-Za-z]{2}$/.test(p[2].trim())) continue;
            const a = v6 ? ip6big(p[0]) : ip4num(p[0].trim()), b = v6 ? ip6big(p[1]) : ip4num(p[1].trim());
            if (a === null || b === null) continue;
            starts.push(a); ends.push(b); cc.push(p[2].trim().toLowerCase());
        }
        let sorted = true; for (let i = 1; i < starts.length; i++) if (starts[i] < starts[i - 1]) { sorted = false; break; }
        if (!sorted) {   // в файле порядок обычно уже верный; на всякий случай сортируем по началу диапазона
            const idx = starts.map((_, i) => i).sort((x, y) => starts[x] < starts[y] ? -1 : starts[x] > starts[y] ? 1 : 0);
            const s2 = idx.map(i => starts[i]), e2 = idx.map(i => ends[i]), c2 = idx.map(i => cc[i]);
            for (let i = 0; i < idx.length; i++) { starts[i] = s2[i]; ends[i] = e2[i]; cc[i] = c2[i]; }
        }
        return { starts: v6 ? starts : Float64Array.from(starts), ends: v6 ? ends : Float64Array.from(ends), cc, n: cc.length };
    }
    _load() {
        try {
            const t4 = fs.readFileSync(path.join(this.dir, FILES.v4), 'utf8');
            const v4 = this._parse(t4, false);
            if (v4.n < 1000) throw new Error('too small');
            let v6 = null; try { v6 = this._parse(fs.readFileSync(path.join(this.dir, FILES.v6), 'utf8'), true); if (v6.n === 0) v6 = null; } catch (e) { /* IPv6 необязателен */ }
            this.v4 = v4; this.v6 = v6;
            try { this.meta = JSON.parse(fs.readFileSync(path.join(this.dir, 'meta.json'), 'utf8')); } catch (e) { this.meta = null; }
        } catch (e) { this.v4 = null; this.v6 = null; this.meta = null; }
    }
    _bsearch(t, x) {
        let lo = 0, hi = t.n - 1;
        while (lo <= hi) {
            const mid = (lo + hi) >> 1;
            if (x < t.starts[mid]) hi = mid - 1; else if (x > t.ends[mid]) lo = mid + 1; else return t.cc[mid];
        }
        return null;
    }
    // код страны (строчными) или null
    lookup(ip) {
        if (!this.ready) return null;
        const n = ip4num(ip);
        if (n !== null) return this._bsearch(this.v4, n);
        if (this.v6 && String(ip).includes(':')) { const b = ip6big(ip); if (b !== null) return this._bsearch(this.v6, b); }
        return null;
    }
    countryName(cc, lang) {
        lang = lang || getLang() || 'ru';
        const k = lang + '|' + cc;
        if (this.names[k] === undefined) {
            let nm = '';
            try { nm = new Intl.DisplayNames([lang], { type: 'region' }).of(cc.toUpperCase()) || ''; } catch (e) { try { nm = new Intl.DisplayNames(['en'], { type: 'region' }).of(cc.toUpperCase()) || ''; } catch (e2) { nm = ''; } }
            this.names[k] = nm || cc.toUpperCase();
        }
        return this.names[k];
    }
    status() {
        return { ok: true, ready: this.ready, entries: this.ready ? this.v4.n + (this.v6 ? this.v6.n : 0) : 0, ts: this.meta ? this.meta.ts : null, enabled: this.enabled, busy: this.busy, error: this.lastError, source: this.meta ? this.meta.source : '' };
    }
    // вызывается при запросах страны: если базы нет или она старая — тихо докачивает в фоне
    maybeUpdate() {
        if (!this.enabled || this.busy) return;
        const old = !this.ready || !this.meta || Date.now() - this.meta.ts > MAX_AGE;
        if (old && Date.now() - this.lastTry > RETRY) this.download().catch(() => {});
    }
    async _fetch(file) {
        let last = '';
        for (const url of SOURCES(file)) {
            try {
                const r = await fetch(url, { signal: AbortSignal.timeout(90000), headers: { 'User-Agent': 'RustWebPanel' } });
                if (!r.ok) { last = 'HTTP ' + r.status; continue; }
                const buf = Buffer.from(await r.arrayBuffer());
                if (buf.length > MAX_BYTES) { last = 'too big'; continue; }
                return { text: buf.toString('utf8'), source: new URL(url).host };
            } catch (e) { last = e.message; }
        }
        throw new Error(last || 'no source');
    }
    async download() {
        if (this.busy) return this.status();
        this.busy = true; this.lastTry = Date.now(); this.lastError = '';
        try {
            const a = await this._fetch(FILES.v4);
            const v4 = this._parse(a.text, false);
            if (v4.n < 1000) throw new Error(tr('players_server.geoBad'));
            let b = null; try { b = await this._fetch(FILES.v6); } catch (e) { /* IPv6 необязателен */ }
            fs.mkdirSync(this.dir, { recursive: true });
            const put = (name, text) => { const f = path.join(this.dir, name), tmp = f + '.tmp'; fs.writeFileSync(tmp, text); fs.renameSync(tmp, f); };
            put(FILES.v4, a.text); if (b) put(FILES.v6, b.text);
            put('meta.json', JSON.stringify({ ts: Date.now(), source: a.source }));
            this._load();
        } catch (e) { this.lastError = String(e && e.message || e).slice(0, 200); }
        finally { this.busy = false; }
        return this.status();
    }
}

module.exports = { GeoIP, ip4num, ip6big };
