'use strict';
// Публичная карта для игроков. Саму карту по HTTP отдаёт плагин WebMap.cs (отдельный порт на сервере Rust), а панель:
//  - хранит настройки (включено, порт, какие метки видят посетители) и кладёт их в <сервер>/oxide/data/WebMap/public.json;
//  - копирует в <сервер>/oxide/data/WebMap/www страницу карты (public/WebMap.html как index.html) и её ресурсы + словарь названий (lang.json);
//  - открывает порт в брандмауэре Windows, пока сервер запущен и карта включена, и закрывает его в остальное время.
// Админская карта в панели ходит к плагину через RCON, этот порт для неё не нужен.
const fs = require('fs');
const path = require('path');
const cp = require('child_process');

const isWin = process.platform === 'win32';
const RULE = 'RUST WebPanel Map';
const DEF_PORT = 28018;

const dataDirOf = (installDir) => path.join(installDir, 'oxide', 'data', 'WebMap');

function writeIfChanged(file, data) {
    const buf = Buffer.isBuffer(data) ? data : Buffer.from(String(data), 'utf8');
    try { const cur = fs.readFileSync(file); if (cur.length === buf.length && cur.equals(buf)) return false; } catch (e) { /* файла нет */ }
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const tmp = file + '.panel-tmp';
    fs.writeFileSync(tmp, buf);
    fs.renameSync(tmp, file);
    return true;
}

// Приведение присланных браузером настроек к безопасному виду. Бросает Error с понятным текстом.
function clean(b) {
    b = b || {};
    const port = parseInt(b.port, 10);
    if (!(port >= 1024 && port <= 65535)) throw new Error('Порт карты должен быть числом от 1024 до 65535.');
    const str = (v, n) => typeof v === 'string' && v.length > 0 && v.length <= n;
    const allow = [...new Set((Array.isArray(b.allow) ? b.allow : []).filter(k => str(k, 80)))].slice(0, 2000);
    const cls = {};
    if (b.cls && typeof b.cls === 'object') {
        let total = 0;
        for (const [t, rules] of Object.entries(b.cls)) {
            if (!/^[a-z0-9_]{1,20}$/i.test(t) || !Array.isArray(rules)) continue;
            cls[t] = [];
            for (const r of rules) {
                if (!Array.isArray(r) || !str(r[0], 300) || !str(r[1], 80)) continue;
                try { new RegExp(r[0]); } catch (e) { continue; }
                if (++total > 1000) break;
                cls[t].push([r[0], r[1]]);
            }
        }
    }
    const clo = {};
    if (b.clo && typeof b.clo === 'object') for (const [t, k] of Object.entries(b.clo)) if (/^[a-z0-9_]{1,20}$/i.test(t) && str(k, 80)) clo[t] = k;
    const keyn = [...new Set((Array.isArray(b.keyn) ? b.keyn : []).filter(k => str(k, 120)).map(k => k.toLowerCase()))].slice(0, 2000);
    return { enabled: !!b.enabled, port, allow, cls, clo, keyn };
}

function writeConfig(installDir, pm) {
    return writeIfChanged(path.join(dataDirOf(installDir), 'public.json'), JSON.stringify({ enabled: !!pm.enabled, port: pm.port || DEF_PORT, allow: pm.allow || [], cls: pm.cls || {}, clo: pm.clo || {}, keyn: pm.keyn || [] }));
}

// Страница карты и её ресурсы -> www. Флаг публичного режима вставляется вместо <!--PUBFLAG-->
function syncWww(o) {
    const www = path.join(dataDirOf(o.installDir), 'www');
    let n = 0;
    const pub = o.publicDir;
    const html = fs.readFileSync(path.join(pub, 'WebMap.html'), 'utf8').replace('<!--PUBFLAG-->', '<script>window.PUB=1</script>');
    if (writeIfChanged(path.join(www, 'index.html'), html)) n++;
    for (const f of ['css/theme.css', 'css/icons.css', 'js/common.js']) if (writeIfChanged(path.join(www, f), fs.readFileSync(path.join(pub, f)))) n++;
    const icons = path.join(pub, 'img', 'icons');
    for (const f of fs.readdirSync(icons)) {
        if (!/\.(svg|png)$/i.test(f)) continue;
        if (writeIfChanged(path.join(www, 'img', 'icons', f), fs.readFileSync(path.join(icons, f)))) n++;
    }
    // словарь названий: только то, что нужно странице (без путей и текстов ошибок)
    const r = require('./lang').load(o.dataDir, 'RU');
    if (writeIfChanged(path.join(www, 'lang.json'), JSON.stringify({ ok: r.ok, menu: r.menu, npc: r.npc, places: r.places }))) n++;
    return n;
}

// ---------- брандмауэр Windows ----------
function netsh(args) {
    return new Promise((resolve) => {
        cp.execFile('netsh', args, { windowsHide: true, timeout: 15000 }, (err, stdout, stderr) => resolve({ code: err ? (typeof err.code === 'number' ? err.code : 1) : 0, out: String(stdout || '') + String(stderr || '') }));
    });
}
const addCmd = (port) => 'netsh advfirewall firewall add rule name="' + RULE + '" dir=in action=allow protocol=TCP localport=' + port;
const delCmd = () => 'netsh advfirewall firewall delete rule name="' + RULE + '"';

const fw = {
    supported: isWin,
    async exists() { if (!isWin) return false; return (await netsh(['advfirewall', 'firewall', 'show', 'rule', 'name=' + RULE])).code === 0; },
    // Привести правило в нужное состояние. Возвращает { supported, open, error, cmd }
    async apply(want, port) {
        if (!isWin) return { supported: false, open: false, error: '', cmd: '' };
        const has = await fw.exists();
        if (want) {
            if (has && fw.port === port) return { supported: true, open: true, error: '', cmd: '' };
            if (has) await netsh(['advfirewall', 'firewall', 'delete', 'rule', 'name=' + RULE]);
            const r = await netsh(['advfirewall', 'firewall', 'add', 'rule', 'name=' + RULE, 'dir=in', 'action=allow', 'protocol=TCP', 'localport=' + port]);
            if (r.code === 0) { fw.port = port; return { supported: true, open: true, error: '', cmd: '' }; }
            return { supported: true, open: false, error: 'Не удалось открыть порт ' + port + ' в брандмауэре Windows (нужны права администратора). Запустите панель через Start-Panel.bat без ключа --no-admin и подтвердите запрос Windows или выполните команду вручную.', cmd: addCmd(port) };
        }
        if (!has) { fw.port = 0; return { supported: true, open: false, error: '', cmd: '' }; }
        const r = await netsh(['advfirewall', 'firewall', 'delete', 'rule', 'name=' + RULE]);
        if (r.code === 0) { fw.port = 0; return { supported: true, open: false, error: '', cmd: '' }; }
        return { supported: true, open: true, error: 'Не удалось закрыть порт в брандмауэре Windows (нужны права администратора). Выполните команду вручную.', cmd: delCmd() };
    },
    port: 0
};

// Порты, которые уже заняты самим сервером Rust (из строки запуска) и стандартные
function usedPorts(args, argValue) {
    const get = (k) => parseInt(argValue(args, k), 10);
    const list = [
        { port: get('+server.port') || 28015, what: 'игровой порт сервера' },
        { port: get('+server.queryport'), what: 'query-порт сервера' },
        { port: get('+rcon.port'), what: 'порт RCON' },
        { port: get('+app.port') || 28082, what: 'порт Rust+ (app.port)' }
    ];
    return list.filter(x => x.port > 0);
}

module.exports = { clean, writeConfig, syncWww, fw, usedPorts, dataDirOf, DEF_PORT, RULE };
