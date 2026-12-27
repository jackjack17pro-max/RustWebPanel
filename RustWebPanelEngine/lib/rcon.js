'use strict';
// Единственное подключение панели к RCON сервера Rust.
// Браузеры (панель и карта) подключаются к этому узлу по /rcon и общаются обычными сообщениями WebRCON
// ({Identifier, Message, Name}); пароль RCON остаётся здесь и в браузер не попадает.
//
// Чтобы запросы разных вкладок не путались, каждому запросу выдаётся свой номер Identifier;
// ответ возвращается тому, кто спрашивал, с его прежним номером. Сообщения без известного номера
// (строки консоли сервера) рассылаются всем.
const WebSocket = require('./vendor/ws');
const EventEmitter = require('events');
const { log } = require('./util');
const { tr } = require('./i18n');

const RETRY_MS = 3000;
const PENDING_TTL_MS = 5 * 60 * 1000;

class RconHub extends EventEmitter {
    // getCreds() -> {host, port, password} или null, если данных для подключения пока нет
    constructor(getCreds) {
        super();
        this.getCreds = getCreds;
        this.up = null;
        this.opened = false;
        this.clients = new Set();
        this.pending = new Map();
        this.nextId = 1000000;
        this.timer = null;
        this.configured = false;
        setInterval(() => this._sweep(), 60000).unref();
    }

    get isOpen() { return !!this.up && this.up.readyState === WebSocket.OPEN; }

    start() { this._connect(); }

    // после смены настроек подключения
    reconnect() {
        clearTimeout(this.timer);
        if (this.up) this.up.terminate();
        else this._connect();
    }

    _retry(ms) {
        clearTimeout(this.timer);
        this.timer = setTimeout(() => this._connect(), ms || RETRY_MS);
    }

    _connect() {
        const c = this.getCreds();
        this.configured = !!c;
        if (!c) { this._retry(); return; }

        const url = `ws://${c.host}:${c.port}/${encodeURIComponent(c.password)}`;
        let ws;
        try { ws = new WebSocket(url, { handshakeTimeout: 5000, maxPayload: 256 * 1024 * 1024 }); }
        catch (e) { this._retry(); return; }
        this.up = ws;
        let opened = false;

        ws.on('open', () => {
            opened = true;
            this.opened = true;
            log(tr('core_server.rcon.connected', { host: c.host, port: c.port }));
            this.emit('up');
        });
        ws.on('message', (data) => this._onUp(data.toString()));
        ws.on('error', () => { /* за ошибкой всегда следует close */ });
        ws.on('close', () => {
            if (this.up === ws) this.up = null;
            if (opened) {
                this.opened = false;
                log(tr('core_server.rcon.disconnected'));
                for (const cl of this.clients) { try { cl.close(1013, 'rcon down'); } catch (e) {} }
                this.clients.clear();
                for (const [id, p] of this.pending) {
                    if (p.cb) { clearTimeout(p.timer); p.cb(new Error(tr('core_server.rcon.disconnected'))); }
                    this.pending.delete(id);
                }
                this.emit('down');
            }
            this._retry();
        });
    }

    // ---- клиенты (браузеры) ----
    attach(ws) {
        if (!this.isOpen) { ws.close(1013, 'rcon down'); return; }
        this.clients.add(ws);
        ws.on('message', (d) => this._onClient(ws, d.toString()));
        ws.on('close', () => this.clients.delete(ws));
        ws.on('error', () => {});
    }

    _onClient(ws, text) {
        let m;
        try { m = JSON.parse(text); } catch (e) { return; }
        if (!m || typeof m.Message !== 'string' || !this.isOpen) return;
        const uid = this.nextId++;
        this.pending.set(uid, { client: ws, orig: m.Identifier, t: Date.now() });
        m.Identifier = uid;
        this.up.send(JSON.stringify(m));
    }

    _onUp(text) {
        let m;
        try { m = JSON.parse(text); } catch (e) { this._broadcast(text); return; }
        const p = m && this.pending.get(m.Identifier);
        if (p) {
            if (p.cb) {                       // внутренний запрос панели
                this.pending.delete(m.Identifier);
                clearTimeout(p.timer);
                p.cb(null, m);
                return;
            }
            if (p.client.readyState === WebSocket.OPEN) {
                m.Identifier = p.orig;
                p.client.send(JSON.stringify(m));
            }
            return;
        }
        this._broadcast(text);
    }

    _broadcast(text) {
        for (const c of this.clients) if (c.readyState === WebSocket.OPEN) c.send(text);
    }

    // Команда от самой панели: Promise с ответом сервера (или ошибка по таймауту)
    command(cmd, timeoutMs) {
        return new Promise((resolve, reject) => {
            if (!this.isOpen) { reject(new Error(tr('core_server.rcon.notConnected'))); return; }
            const id = this.nextId++;
            const timer = setTimeout(() => { this.pending.delete(id); reject(new Error(tr('core_server.rcon.timeout'))); }, timeoutMs || 10000);
            this.pending.set(id, { cb: (err, m) => (err ? reject(err) : resolve(m)), timer, t: Date.now() });
            this.up.send(JSON.stringify({ Identifier: id, Message: cmd, Name: 'WebPanel' }));
        });
    }

    _sweep() {
        const now = Date.now();
        for (const [id, p] of this.pending) if (!p.cb && now - p.t > PENDING_TTL_MS) this.pending.delete(id);
    }
}

module.exports = { RconHub };
