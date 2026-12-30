'use strict';
// Обязательные дополнения панели (папка Addons/Mandatory рядом с панелью): плагины (WebMap.cs, PanelTools.cs) и моды.
// Панель сама копирует плагины в <папка установки>/oxide/plugins (у Carbon — carbon/plugins): после установки Oxide/Carbon, при старте панели и перед каждым запуском сервера.
// Заменяется только более старая версия: версия берётся из [Info("Имя", "Автор", "1.2.3")]. Чтобы обновить плагин на сервере,
// достаточно положить новый файл в plugins/ панели.
const fs = require('fs');
const { tr } = require('./i18n');
const path = require('path');

const libDir = (root, group, kind) => path.join(root, 'Addons', group, kind);
const mandatoryNames = (root) => { try { return fs.readdirSync(libDir(root, 'Mandatory', 'Plugins')).filter(f => /\.cs$/i.test(f)); } catch (e) { return []; } };

function version(text) {
    const m = /\[Info\(\s*"[^"]*"\s*,\s*"[^"]*"\s*,\s*"([\d.]+)"\s*\)\]/.exec(String(text));
    return m ? m[1] : null;
}
function cmp(a, b) {
    const x = String(a || '0').split('.').map(n => parseInt(n, 10) || 0), y = String(b || '0').split('.').map(n => parseInt(n, 10) || 0);
    for (let i = 0; i < Math.max(x.length, y.length); i++) { const d = (x[i] || 0) - (y[i] || 0); if (d) return d < 0 ? -1 : 1; }
    return 0;
}
const readText = (f) => { try { return fs.readFileSync(f, 'utf8'); } catch (e) { return null; } };

// Папка, куда плагин кладётся на сервере
const pluginDir = (installDir, fw) => path.join(installDir, fw === 'carbon' ? 'carbon' : 'oxide', 'plugins');

// Состояние плагина карты на сервере
function status(root, installDir, fw) {
    const bundled = readText(path.join(libDir(root, 'Mandatory', 'Plugins'), 'WebMap.cs'));
    const target = installDir ? readText(path.join(pluginDir(installDir, fw), 'WebMap.cs')) : null;
    return { bundled: !!bundled, bundledVersion: bundled ? version(bundled) : null, installed: target !== null, installedVersion: target !== null ? version(target) : null };
}

// o: { root, installDir, oxideExists (стоит Oxide или Carbon), fw: 'oxide'|'carbon', log }. Возвращает список { name, action: 'установлен'|'обновлён', from, to }
function sync(o) {
    const out = [];
    if (!o.installDir || !o.oxideExists) return out;
    for (const name of mandatoryNames(o.root)) {
        const src = readText(path.join(libDir(o.root, 'Mandatory', 'Plugins'), name));
        if (src === null) continue;
        const dstDir = pluginDir(o.installDir, o.fw), dst = path.join(dstDir, name);
        const cur = readText(dst);
        const vNew = version(src), vCur = cur === null ? null : version(cur);
        if (cur !== null && cur === src) continue;
        if (cur !== null && vNew && vCur && cmp(vCur, vNew) >= 0) continue;     // на сервере такая же или более новая версия — не трогаем
        fs.mkdirSync(dstDir, { recursive: true });
        const tmp = dst + '.panel-tmp';
        fs.writeFileSync(tmp, src);
        fs.renameSync(tmp, dst);
        const r = { name, action: cur === null ? 'installed' : 'updated', from: vCur, to: vNew };
        out.push(r);
        if (o.log) o.log(tr(r.action === 'installed' ? 'settings_server.pl1' : 'settings_server.pl2', { name, ver: vCur ? vCur + ' → ' + vNew : vNew, dst }));
    }
    return out;
}

// Обязательные моды: папка Addons/Mandatory/Mods -> <папка установки>/HarmonyMods. Файл заменяется, только если отличается от встроенного.
function copyTree(src, dst, log, out) {
    const st = fs.statSync(src);
    if (st.isDirectory()) { for (const n of fs.readdirSync(src)) copyTree(path.join(src, n), path.join(dst, n), log, out); return; }
    if (/^(README\.txt|info\.json)$/i.test(path.basename(src))) return;
    const a = fs.readFileSync(src);
    let same = false; try { same = fs.statSync(dst).size === a.length && a.equals(fs.readFileSync(dst)); } catch (e) { /* файла нет */ }
    if (same) return;
    fs.mkdirSync(path.dirname(dst), { recursive: true });
    const tmp = dst + '.panel-tmp'; fs.writeFileSync(tmp, a); fs.renameSync(tmp, dst);
    out.push(path.basename(dst)); if (log) log(tr('settings_server.pl3', { name: path.basename(dst), dst }));
}
function syncMods(o) {
    const out = [];
    if (!o.installDir || !fs.existsSync(o.installDir)) return out;
    const src = libDir(o.root, 'Mandatory', 'Mods');
    if (!fs.existsSync(src)) return out;
    try { copyTree(src, path.join(o.installDir, 'HarmonyMods'), o.log, out); } catch (e) { if (o.log) o.log(tr('settings_server.pl4', { msg: e.message })); }
    return out;
}

module.exports = { sync, syncMods, status, version, cmp, pluginDir, libDir, mandatoryNames };
