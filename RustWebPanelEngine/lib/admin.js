'use strict';
// Есть ли у процесса права администратора (Windows). Нужны для открытия порта публичной карты в брандмауэре и задачи автозапуска с повышенными правами.
const cp = require('child_process');
let cached = null;
function isAdmin() {
    if (process.platform !== 'win32') return typeof process.getuid === 'function' && process.getuid() === 0;
    if (cached === null) {
        try { cached = cp.spawnSync('fltmc', [], { windowsHide: true, timeout: 5000 }).status === 0; } catch (e) { cached = false; }
    }
    return cached;
}
module.exports = { isAdmin };
