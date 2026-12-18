/* Связь страницы с бэкендом панели: /ctl (управление процессом, консоль, нагрузка) и /rcon (общее RCON-подключение).
   Каждая страница-вкладка подключается сама; бэкенд раздаёт данные всем подключённым. Пароль RCON в браузер не попадает.
   Использование: Link.on('событие', fn); Link.start({ rcon: true });
   События: state (что-то изменилось, в т.ч. S.busy — чем занята панель), hello(m), log(lines), stats(s), config(c), bye,
            rcon-open, rcon-close, rcon-msg(data, raw). Состояние — в Link.S. */
const Link = (() => {
    const RETRY_MS = 3000;
    const HAS_BACKEND = location.protocol === 'http:' || location.protocol === 'https:';
    const S = { ctlUp: false, bye: false, proc: 'stopped', rcon: { up: false, configured: false }, cfg: null, busy: { any: false, backup: null, update: null, tasks: [] } };
    const subs = {};
    let ctl = null, ctlTimer = null, ws = null, rconTimer = null, wantRcon = false;

    const on = (e, f) => { (subs[e] = subs[e] || []).push(f); };
    const emit = (e, a, b) => { (subs[e] || []).forEach(f => { try { f(a, b); } catch (err) { console.error(err); } }); };
    const wsUrl = p => (location.protocol === 'https:' ? 'wss://' : 'ws://') + location.host + p;
    const rconOpen = () => !!ws && ws.readyState === WebSocket.OPEN;

    function send(obj) {
        if (ctl && ctl.readyState === WebSocket.OPEN) { ctl.send(JSON.stringify(obj)); return true; }
        if (typeof toast === 'function') toast('Нет связи с бэкендом панели.');
        return false;
    }

    function rconSend(cmd, id) {
        if (!rconOpen()) return false;
        ws.send(JSON.stringify({ Identifier: id == null ? Math.floor(Math.random() * 1000000) : id, Message: cmd, Name: 'WebRcon' }));
        return true;
    }

    function scheduleRcon() {
        clearTimeout(rconTimer);
        rconTimer = setTimeout(() => { rconTimer = null; connectRcon(); }, RETRY_MS);
    }

    // Подключаемся, только когда бэкенд сообщил, что RCON сервера доступен (иначе он тут же закроет соединение)
    function connectRcon() {
        if (!HAS_BACKEND || !wantRcon || !S.rcon.up || (ws && (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING))) return;
        clearTimeout(rconTimer); rconTimer = null;
        let w;
        try { w = new WebSocket(wsUrl('/rcon')); } catch (e) { scheduleRcon(); return; }
        ws = w;
        w.onopen = () => { if (ws !== w) return; emit('rcon-open'); emit('state'); };
        w.onmessage = ev => {
            let data = null;
            try { data = JSON.parse(ev.data); } catch (e) { /* не JSON */ }
            emit('rcon-msg', data, ev.data);
        };
        w.onerror = () => {};
        w.onclose = () => {
            if (ws === w) ws = null;
            emit('rcon-close'); emit('state');
            if (S.rcon.up) scheduleRcon();
        };
    }

    function onCtl(m) {
        switch (m.t) {
            case 'hello':
                S.proc = m.state ? m.state.state : 'stopped'; S.ready = !!(m.state && m.state.ready);
                S.rcon = m.rcon || { up: false, configured: false };
                if (m.config) S.cfg = m.config;
                if (m.busy) S.busy = m.busy;
                emit('hello', m); emit('state');
                if (S.rcon.up) connectRcon();
                break;
            case 'state': S.proc = m.state.state; S.ready = !!m.state.ready; emit('state'); break;
            case 'logclear': emit('logclear'); break;
            case 'log': emit('log', m.lines || []); break;
            case 'stats': emit('stats', m.stats); break;
            case 'rcon':
                S.rcon = { up: !!m.up, configured: !!m.configured };
                emit('state');
                if (S.rcon.up) connectRcon();
                break;
            case 'busy': S.busy = m.busy; emit('state'); break;
            case 'config': S.cfg = m.config; emit('config', m.config); break;
            case 'bye': S.bye = true; emit('bye'); emit('state'); break;
            case 'result': if (!m.ok && typeof toast === 'function') toast(m.error || 'Не удалось выполнить действие'); break;
        }
    }

    function connectCtl() {
        if (!HAS_BACKEND || ctl || S.bye) return;
        let c;
        try { c = new WebSocket(wsUrl('/ctl')); } catch (e) { clearTimeout(ctlTimer); ctlTimer = setTimeout(connectCtl, RETRY_MS); return; }
        ctl = c;
        c.onopen = () => { S.ctlUp = true; emit('state'); };
        c.onmessage = ev => { let m; try { m = JSON.parse(ev.data); } catch (e) { return; } onCtl(m); };
        c.onerror = () => {};
        c.onclose = () => {
            if (ctl === c) ctl = null;
            S.ctlUp = false; S.proc = 'stopped'; S.rcon = { up: false, configured: false };
            clearTimeout(ctlTimer);
            if (!S.bye) ctlTimer = setTimeout(connectCtl, RETRY_MS);
            emit('state');
        };
    }

    function start(opts) {
        wantRcon = !!(opts && opts.rcon);
        if (!HAS_BACKEND) return false;
        connectCtl();
        return true;
    }

    return { S, HAS_BACKEND, on, send, rconSend, rconOpen, start };
})();
