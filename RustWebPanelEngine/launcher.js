'use strict';
// Rust WebPanel — запуск панели. Автор: Jack Nova
//
// Вызывается из Start-Panel.bat. Поднимает панель в фоне (без окна), дожидается, пока она начнёт отвечать,
// открывает страницу в браузере и сразу завершается — после этого окно Start-Panel.bat закрывается само.
// Панель и сервер Rust продолжают работать без него. Если панель уже запущена, только открывает страницу.
// Вывод панели (то, что раньше было в чёрном окне) пишется в data/panel.log.
// Выключить панель: кнопка выключения в самой панели.
const fs = require('fs');
const path = require('path');
const http = require('http');
const cp = require('child_process');

const root = __dirname;
const dataDir = process.env.PANEL_DATA_DIR || path.join(root, 'data');
const logFile = path.join(dataDir, 'panel.log');
const WAIT_MS = 30000;               // сколько ждём, пока панель начнёт отвечать (первый запуск node.exe бывает медленным из-за антивируса)
const LOG_MAX = 2 * 1024 * 1024;     // если лог больше, старый откладывается в panel.log.old

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function fail(text) {
    console.error('');
    console.error(text);
    process.exit(1);
}

// Порт панели из базы данных (по умолчанию 8787, как и в самой панели). Если база ещё не создана, пробуем старый config.json
function httpPort() {
    try { const p = require('./lib/db').readPortSync(dataDir); if (p) return p; } catch (e) { /* базы ещё нет */ }
    try {
        const p = parseInt(JSON.parse(fs.readFileSync(path.join(dataDir, 'config.json'), 'utf8')).http.port, 10);
        if (p > 0 && p < 65536) return p;
    } catch (e) { /* файла настроек ещё нет или в нём нет порта */ }
    return 8787;
}

// Отвечает ли на этом порту именно панель (а не какая-то другая программа)
function ping(port) {
    return new Promise((resolve) => {
        const req = http.get({ host: '127.0.0.1', port, path: '/api/ping', timeout: 1500 }, (res) => {
            let body = '';
            res.setEncoding('utf8');
            res.on('data', (d) => { if (body.length < 2000) body += d; });
            res.on('end', () => {
                try { resolve(res.statusCode === 200 && JSON.parse(body).panel === 'rust-webpanel'); }
                catch (e) { resolve(false); }
            });
        });
        req.on('timeout', () => { req.destroy(); resolve(false); });
        req.on('error', () => resolve(false));
    });
}

function logTail(n) {
    try { return fs.readFileSync(logFile, 'utf8').split(/\r?\n/).filter(Boolean).slice(-n).join('\n'); }
    catch (e) { return ''; }
}

function openBrowser(url) {
    let c;
    try {
        if (process.platform === 'win32') {
            // cmd /c start "" <адрес> — открывает страницу в браузере по умолчанию; кавычки нужны, чтобы start не принял адрес за заголовок окна
            // Панель запущена от администратора: через explorer.exe страница открывается в браузере обычного пользователя (а не от имени администратора)
            if (require('./lib/admin').isAdmin()) c = cp.spawn('explorer.exe', [url], { detached: true, stdio: 'ignore' });
            else c = cp.spawn('cmd.exe', ['/c', 'start', '""', url], { detached: true, stdio: 'ignore', windowsHide: true, windowsVerbatimArguments: true });
        } else {
            c = cp.spawn(process.platform === 'darwin' ? 'open' : 'xdg-open', [url], { detached: true, stdio: 'ignore' });
        }
    } catch (e) { console.log('Откройте страницу в браузере: ' + url); return; }
    c.on('error', () => console.log('Откройте страницу в браузере: ' + url));
    c.unref();
}

const NO_BROWSER = process.argv.includes('--no-browser');   // автозапуск вместе с системой: страницу не открываем

function done(url, note) {
    console.log(note + url);
    if (!NO_BROWSER) openBrowser(url);
    setTimeout(() => process.exit(0), 500);   // даём системе время запустить браузер
}

async function main() {
    { const v = process.versions.node.split('.').map(Number); if (v[0] < 22 || (v[0] === 22 && v[1] < 13)) fail('Нужен Node.js 22.13 или новее (сейчас ' + process.versions.node + ').'); }

    const port = httpPort();
    const url = 'http://localhost:' + port + '/';

    // Панель уже работает (например, повторный запуск Start-Panel.bat) — просто открываем страницу
    if (await ping(port)) return done(url, 'Панель уже работает: ');

    fs.mkdirSync(dataDir, { recursive: true });
    try { if (fs.statSync(logFile).size > LOG_MAX) fs.renameSync(logFile, logFile + '.old'); } catch (e) { /* лога ещё нет или он занят */ }
    const fd = fs.openSync(logFile, 'a');
    fs.writeSync(fd, '\n===== ' + new Date().toLocaleString('ru-RU') + ' — запуск панели =====\n');

    let exited = false, spawnErr = null;
    // detached: панель не привязана к окну Start-Panel.bat и переживёт его закрытие; windowsHide: окна у неё нет
    const child = cp.spawn(process.execPath, [path.join(root, 'server.js')], {
        cwd: root,
        detached: true,
        windowsHide: true,
        stdio: ['ignore', fd, fd],
        env: Object.assign({}, process.env, { PANEL_BACKGROUND: '1' })
    });
    child.on('error', (e) => { exited = true; spawnErr = e; });
    child.on('exit', () => { exited = true; });
    fs.closeSync(fd);
    child.unref();

    console.log('Запускаю панель...');
    const t0 = Date.now();
    while (Date.now() - t0 < WAIT_MS) {
        await sleep(250);
        if (await ping(port)) return done(url, 'Панель запущена: ');
        if (exited) break;
    }

    // Панель не ответила. Возможно, одновременно запустилась другая копия и заняла порт
    if (await ping(port)) return done(url, 'Панель уже работает: ');

    if (!exited) { try { child.kill(); } catch (e) { /* уже завершилась */ } }
    let msg = exited ? 'Панель завершилась сразу после запуска.' : 'Панель не ответила за ' + WAIT_MS / 1000 + ' с.';
    if (spawnErr) msg += ' ' + spawnErr.message;
    const tail = logTail(15);
    if (tail) msg += '\n\nПоследние строки лога (' + logFile + '):\n' + tail;
    msg += '\n\nЕсли порт ' + port + ' занят, возможно, ещё работает старая версия панели в чёрном окне. Закройте то окно и запустите снова.';
    fail(msg);
}

main().catch((e) => fail('Ошибка запуска: ' + (e && e.message || e)));
