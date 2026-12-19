'use strict';
// Разбор текста Start.bat: достаёт из него строку запуска RustDedicated (exe + аргументы).
// Всё остальное (echo, title, set, метки, goto-циклы перезапуска, SteamCMD) игнорируется: этим управляет панель.

function tokenize(s) {
    const out = [];
    let cur = '', inq = false, has = false;
    for (const ch of s) {
        if (ch === '"') { inq = !inq; has = true; continue; }
        if (!inq && /\s/.test(ch)) {
            if (has || cur) { out.push(cur); cur = ''; has = false; }
            continue;
        }
        cur += ch; has = true;
    }
    if (has || cur) out.push(cur);
    return out;
}

function parse(text) {
    const res = { exe: null, args: [], warnings: [], ignored: [] };
    const vars = {};
    const raw = String(text || '').replace(/\r/g, '').split('\n');

    // склеиваем строки, оканчивающиеся на ^
    const lines = [];
    let acc = '';
    for (const l of raw) {
        if (/\^\s*$/.test(l)) { acc += l.replace(/\^\s*$/, ' '); continue; }
        lines.push(acc + l);
        acc = '';
    }
    if (acc) lines.push(acc);

    let seenGoto = false, steam = false, cwdRel = '';
    for (let line of lines) {
        line = line.trim().replace(/^@/, '');
        if (!line) continue;
        const low = line.toLowerCase();
        if (/^(rem\b|::)/.test(low)) continue;
        if (/^(echo|title|cls|pause|color|mode|chcp|setlocal|endlocal|timeout|exit)\b/.test(low)) continue;
        if (/^goto\b/.test(low)) { seenGoto = true; continue; }
        if (/^:[^:]/.test(line)) continue; // метка
        if (/^(cd|pushd)\b/.test(low)) {
            // cd /d "%~dp0подпапка" — так пишет панель; относительные пути ниже считаются от этой подпапки
            const cm = /^(?:cd|pushd)\s+(?:\/d\s+)?"?%~dp0([^"]*?)"?\s*$/i.exec(line);
            if (cm) { cwdRel = cm[1].replace(/[\\/]+$/, ''); continue; }
            res.ignored.push(line); continue;
        }

        const sm = /^set\s+"?([^=\s][^=]*)=(.*?)"?\s*$/i.exec(line);
        if (sm) { vars[sm[1].trim().toLowerCase()] = sm[2]; continue; }

        line = line.replace(/%~dp0/gi, '\u0001').replace(/%([^%]+)%/g, (x, n) => { const v = vars[n.toLowerCase()]; return v === undefined ? x : v; }).replace(/%%/g, '%');

        if (/steamcmd/i.test(line)) { steam = true; res.ignored.push(line); continue; }
        if (!/rustdedicated/i.test(line)) continue;
        if (res.exe) { res.warnings.push('Найдено несколько строк запуска RustDedicated — используется первая'); continue; }

        let toks = tokenize(line);
        const i = toks.findIndex(t => /rustdedicated/i.test(t));
        if (i > 0) {
            if (/^start$/i.test(toks[0])) res.warnings.push('Команда start в строке запуска убрана: процессом управляет панель');
            toks = toks.slice(i);
        }
        // перенаправления вывода (> файл, 2>&1) отбрасываем
        const cut = toks.findIndex((t, idx) => idx > 0 && /^\d?>{1,2}/.test(t));
        if (cut > 0) { res.warnings.push('Перенаправление вывода (>) в строке запуска проигнорировано'); toks = toks.slice(0, cut); }

        res.exe = toks[0].replace(/^\u0001[\\/]?/, '');
        if (cwdRel && !/^([A-Za-z]:|[\\/])/.test(res.exe)) res.exe = cwdRel + (process.platform === 'win32' ? '\\' : '/') + res.exe;
        res.args = toks.slice(1).map(a => a.replace(/\u0001/g, ''));
    }

    if (seenGoto) res.warnings.push('Метки и goto (цикл перезапуска) игнорируются — перезапуском управляет панель (см. «Автозапуск в случае падения»)');
    if (steam) res.warnings.push('Строки SteamCMD игнорируются — обновление сервера будет отдельной функцией панели');
    if (!res.exe) res.warnings.push('Строка запуска RustDedicated не найдена');
    return res;
}

// Значение после ключа: argValue(args, '+rcon.port') -> '28017'
function argValue(args, key) {
    const k = key.toLowerCase();
    for (let i = 0; i < args.length - 1; i++) if (String(args[i]).toLowerCase() === k) return args[i + 1];
    return null;
}

// Для показа в браузере: пароль RCON не отдаём
function maskArgs(args) {
    const out = args.slice();
    for (let i = 0; i < out.length - 1; i++) if (String(out[i]).toLowerCase() === '+rcon.password') out[i + 1] = '••••••';
    return out;
}

module.exports = { parse, argValue, maskArgs, tokenize };
