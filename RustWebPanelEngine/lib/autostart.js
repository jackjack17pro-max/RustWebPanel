'use strict';
// Запуск панели вместе с системой. Игровой сервер этот модуль не трогает: он запускается самой панелью (настройка «Запускать сервер при запуске панели»).
// Windows: если панель запущена от администратора — задача планировщика «RustWebPanel» с наивысшими правами (запуск при входе без окна UAC);
// иначе значение в HKCU\...\Run (тогда при входе Start-Panel.bat сам запросит права администратора). Linux: ярлык в ~/.config/autostart. macOS пока не поддерживается.
// При автозапуске панель стартует с ключом --no-browser: страница в браузере не открывается.
const fs = require('fs');
const os = require('os');
const path = require('path');
const cp = require('child_process');

const NAME = 'RustWebPanel';
const TASK = 'RustWebPanel';
const { isAdmin } = require('./admin');
const RUN_KEY = 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Run';

const reg = (args) => new Promise((resolve) => {
    cp.execFile('reg', args, { windowsHide: true, timeout: 15000 }, (err, stdout, stderr) => resolve({ ok: !err, out: String(stdout || '') + String(stderr || '') }));
});
const schtasks = (args) => new Promise((resolve) => {
    cp.execFile('schtasks', args, { windowsHide: true, timeout: 20000 }, (err, stdout, stderr) => resolve({ ok: !err, out: String(stdout || '') + String(stderr || '') }));
});
const desktopFile = () => path.join(process.env.XDG_CONFIG_HOME || path.join(os.homedir(), '.config'), 'autostart', 'rust-webpanel.desktop');

// строка, которую система выполнит при входе
const batPath = (root) => path.resolve(root, '..', 'Start-Panel.bat');   // батник лежит на уровень выше папки движка
function winCommand(root) { return '"' + batPath(root) + '" --no-browser'; }
function desktopText(root) {
    const q = (s) => '"' + String(s).replace(/(["`$\\])/g, '\\$1') + '"';
    return '[Desktop Entry]\nType=Application\nName=Rust WebPanel\nComment=Панель управления сервером Rust\nExec=' + q(process.execPath) + ' ' + q(path.join(root, 'launcher.js')) + ' --no-browser\nPath=' + root + '\nTerminal=false\nX-GNOME-Autostart-enabled=true\n';
}

async function status(root) {
    if (process.platform === 'win32') {
        const t = await schtasks(['/Query', '/TN', TASK]);
        if (t.ok) return { supported: true, enabled: true, method: 'планировщик задач Windows (с правами администратора)' };
        const r = await reg(['query', RUN_KEY, '/v', NAME]);
        return { supported: true, enabled: r.ok && r.out.includes(NAME), method: 'реестр Windows (HKCU\\...\\Run)' };
    }
    if (process.platform === 'linux') return { supported: true, enabled: fs.existsSync(desktopFile()), method: '~/.config/autostart' };
    return { supported: false, enabled: false, method: '', note: 'На этой системе автозапуск пока не поддерживается.' };
}

async function set(root, on) {
    if (process.platform === 'win32') {
        if (on) {
            if (!fs.existsSync(batPath(root))) throw new Error('Не найден Start-Panel.bat: ' + batPath(root));
            if (isAdmin()) {
                const t = await schtasks(['/Create', '/TN', TASK, '/TR', winCommand(root), '/SC', 'ONLOGON', '/RL', 'HIGHEST', '/F']);
                if (t.ok) { await reg(['delete', RUN_KEY, '/v', NAME, '/f']); return; }   // запись в реестре больше не нужна
            }
            const r = await reg(['add', RUN_KEY, '/v', NAME, '/t', 'REG_SZ', '/d', winCommand(root), '/f']);
            if (!r.ok) throw new Error('не удалось записать в реестр: ' + r.out.trim());
        } else {
            const st = await status(root);
            if (!st.enabled) return;
            const err = [];
            const t = await schtasks(['/Query', '/TN', TASK]);
            if (t.ok) { const d = await schtasks(['/Delete', '/TN', TASK, '/F']); if (!d.ok) err.push('не удалось удалить задачу планировщика (нужны права администратора): ' + d.out.trim()); }
            const q = await reg(['query', RUN_KEY, '/v', NAME]);
            if (q.ok) { const r = await reg(['delete', RUN_KEY, '/v', NAME, '/f']); if (!r.ok) err.push('не удалось удалить запись из реестра: ' + r.out.trim()); }
            if (err.length) throw new Error(err.join('; '));
        }
        return;
    }
    if (process.platform === 'linux') {
        const f = desktopFile();
        if (on) { fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, desktopText(root)); }
        else fs.rmSync(f, { force: true });
        return;
    }
    throw new Error('На этой системе автозапуск пока не поддерживается.');
}

module.exports = { status, set, winCommand, desktopText };
