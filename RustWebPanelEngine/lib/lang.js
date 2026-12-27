'use strict';
// Языковой файл карты: data/lang/<КОД>.json с разделами "Меню" (меню «Показать метки» и названия существ по ключу),
// "Существа" (названия существ/техники по правилам) и "Места" (названия радтаунов).
// Файл создаётся из встроенного образца при первом обращении и дальше принадлежит пользователю — обновления панели его не трогают.
const fs = require('fs');
const path = require('path');
const { tr } = require('./i18n');

const DEFAULT_DIR = path.join(__dirname, 'lang');

function stripComments(text) {
    return String(text).replace(/^﻿/, '').split(/\r?\n/).map(l => /^\s*\/\//.test(l) ? '' : l).join('\n');
}

// { "Название": "ключ" | {…} } -> [[название, ключ | массив]]; бросает Error с понятным текстом
function toMenu(obj, trail) {
    if (!obj || typeof obj !== 'object' || Array.isArray(obj)) throw new Error(tr('lang_server.rootObj', { where: trail || tr('lang_server.root') }));
    const out = [];
    for (const [name, v] of Object.entries(obj)) {
        const here = (trail ? trail + ' › ' : '') + name;
        if (!name.trim()) throw new Error(tr('lang_server.emptyName', { where: trail || tr('lang_server.rootIn') }));
        if (typeof v === 'string') {
            if (!v.trim()) throw new Error(tr('lang_server.emptyKey', { here }));
            out.push([name, v.trim()]);
        } else if (v && typeof v === 'object' && !Array.isArray(v)) out.push([name, toMenu(v, here)]);
        else throw new Error(tr('lang_server.keyOrNested', { here }));
    }
    return out;
}

// { "Название": "правило" } -> [[правило, название]]; правило проверяется как регулярное выражение
function toRules(obj) {
    if (!obj || typeof obj !== 'object' || Array.isArray(obj)) throw new Error(tr('lang_server.fileObj'));
    const out = [];
    for (const [name, v] of Object.entries(obj)) {
        if (!name.trim()) throw new Error(tr('lang_server.emptyName2'));
        if (typeof v !== 'string' || !v.trim()) throw new Error(tr('lang_server.needRule', { name }));
        try { new RegExp(v, 'i'); } catch (e) { throw new Error(tr('lang_server.badRule', { name, msg: e.message })); }
        out.push([v, name]);
    }
    return out;
}

function readJson(file) {
    const txt = stripComments(fs.readFileSync(file, 'utf8'));
    try { return JSON.parse(txt); }
    catch (e) {
        const m = /position (\d+)/.exec(e.message);
        throw new Error(e.message + (m ? ' ' + tr('lang_server.line', { n: txt.slice(0, +m[1]).split('\n').length }) : ''));
    }
}

const SECTIONS = [
    { id: 'menu', key: 'Меню', conv: toMenu },
    { id: 'npc', key: 'Существа', conv: toRules },
    { id: 'places', key: 'Места', conv: toRules }
];

// Старый формат (версии 0.9.4–0.9.5): RU.json — только меню, RU.npc.json и RU.places.json — отдельно.
// Собираем всё в один файл, старые файлы переименовываем в *.bak.
function migrate(dir, code, file, def) {
    const legacyMenu = JSON.parse(stripComments(fs.readFileSync(file, 'utf8')));
    if (legacyMenu && typeof legacyMenu === 'object' && SECTIONS.some(x => x.key in legacyMenu)) return false;   // уже новый формат
    const part = (suffix) => { const f = path.join(dir, code + suffix + '.json'); return fs.existsSync(f) ? JSON.parse(stripComments(fs.readFileSync(f, 'utf8'))) : null; };
    const dflt = JSON.parse(stripComments(fs.readFileSync(def, 'utf8')));
    const merged = { 'Меню': legacyMenu, 'Существа': part('.npc') || dflt['Существа'], 'Места': part('.places') || dflt['Места'] };
    fs.copyFileSync(file, file + '.bak');
    fs.writeFileSync(file, JSON.stringify(merged, null, 2) + '\n', 'utf8');
    for (const sfx of ['.npc', '.places']) { const f = path.join(dir, code + sfx + '.json'); if (fs.existsSync(f)) fs.renameSync(f, f + '.bak'); }
    return true;
}

function load(dataDir, code) {
    code = /^[A-Za-z]{2,8}$/.test(code || '') ? code.toUpperCase() : 'RU';
    const dir = path.join(dataDir, 'lang'), name = code + '.json', file = path.join(dir, name), def = path.join(DEFAULT_DIR, code + '.default.json');
    const res = { ok: true, code, dir, files: [name], errors: [], menu: null, npc: null, places: null };
    if (!fs.existsSync(file) && fs.existsSync(def)) {
        try { fs.mkdirSync(dir, { recursive: true }); fs.copyFileSync(def, file); }
        catch (e) { res.errors.push(tr('lang_server.createFail', { file, msg: e.message })); }
    }
    if (fs.existsSync(file) && fs.existsSync(def)) {
        try { if (migrate(dir, code, file, def)) res.migrated = true; }
        catch (e) { /* битый файл — ошибку покажет разбор ниже */ }
    }
    const build = (f) => { const root = readJson(f); const o = {}; for (const sec of SECTIONS) { if (!(sec.key in root)) throw new Error(tr('lang_server.noSection', { key: sec.key })); try { o[sec.id] = sec.conv(root[sec.key], sec.key); } catch (e) { throw new Error(tr('lang_server.section', { key: sec.key, msg: e.message })); } } return o; };
    let parsed = null;
    try { parsed = build(fs.existsSync(file) ? file : def); }
    catch (e) {
        res.errors.push(tr('lang_server.fileErr', { name, msg: e.message }));
        try { parsed = build(def); } catch (e2) { /* нет образца для этого языка */ }
    }
    if (parsed) Object.assign(res, parsed);
    else { res.ok = false; if (!res.errors.length) res.errors.push(tr('lang_server.noDict', { code })); }
    return res;
}

module.exports = { load, toMenu, toRules, stripComments };
