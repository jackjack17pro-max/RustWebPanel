'use strict';
// Охранник: отдельный крошечный процесс. Следит за панелью и сервером.
// Если панель исчезла (упала, снята через диспетчер задач, закрыто окно) — завершает сервер.
// Запуск: node guard.js <PID панели> <PID сервера>
const cp = require('child_process');

const parent = parseInt(process.argv[2], 10);
const child = parseInt(process.argv[3], 10);
if (!parent || !child) process.exit(1);

const alive = (pid) => { try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; } };

function killChild() {
    try {
        if (process.platform === 'win32') cp.execFile('taskkill', ['/PID', String(child), '/T', '/F'], { windowsHide: true }, () => {});
        else process.kill(child, 'SIGKILL');
    } catch (e) { /* уже завершён */ }
}

setInterval(() => {
    if (!alive(child)) process.exit(0);          // сервер завершился сам — охранник больше не нужен
    if (!alive(parent)) {                        // панели нет, а сервер ещё жив
        killChild();
        setTimeout(() => process.exit(0), 2000);
    }
}, 1000);
