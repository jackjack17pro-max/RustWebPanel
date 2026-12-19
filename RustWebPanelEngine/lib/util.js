'use strict';
// Мелкие системные помощники: проверка процесса, завершение дерева процессов
const fs = require('fs');
const cp = require('child_process');

const isWin = process.platform === 'win32';

function isAlive(pid) {
    if (!pid) return false;
    try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; }
}

// Имя процесса (нижний регистр) — чтобы убедиться, что PID в pid-файле до сих пор принадлежит серверу
function procName(pid) {
    try {
        if (isWin) {
            const out = cp.execFileSync('tasklist', ['/FI', 'PID eq ' + pid, '/FO', 'CSV', '/NH'], { encoding: 'utf8', windowsHide: true, timeout: 5000 });
            const m = /^"([^"]+)"/.exec(out.trim());
            return m ? m[1].toLowerCase() : '';
        }
        return fs.readFileSync('/proc/' + pid + '/cmdline', 'utf8').toLowerCase();
    } catch (e) { return ''; }
}

// Завершает процесс вместе с дочерними (Windows: taskkill /T /F)
function killTree(pid) {
    if (!pid) return;
    try {
        if (isWin) cp.execFile('taskkill', ['/PID', String(pid), '/T', '/F'], { windowsHide: true }, () => {});
        else process.kill(pid, 'SIGKILL');
    } catch (e) { /* уже завершён */ }
}

function killTreeSync(pid) {
    if (!pid) return;
    try {
        if (isWin) cp.execFileSync('taskkill', ['/PID', String(pid), '/T', '/F'], { windowsHide: true, timeout: 8000, stdio: 'ignore' });
        else process.kill(pid, 'SIGKILL');
    } catch (e) { /* уже завершён */ }
}

const ts = () => new Date().toLocaleTimeString('ru-RU', { hour12: false });
const log = (...a) => console.log('[' + ts() + ']', ...a);

module.exports = { isWin, isAlive, procName, killTree, killTreeSync, log };
