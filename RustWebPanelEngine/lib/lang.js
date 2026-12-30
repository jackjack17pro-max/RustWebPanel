'use strict';
// Языковой файл карты: public/map/<КОД>.json с разделами "Меню" (меню «Показать метки» и названия существ по ключу),
// "Существа" (названия существ/техники по правилам) и "Места" (названия радтаунов).
// Файлы public/map/<КОД>.json входят в поставку панели и обновляются вместе с ней.
const fs = require('fs');
const path = require('path');
const { tr } = require('./i18n');

// Словари лежат в public/map (поставляются с панелью и обновляются вместе с ней); data/ при обновлении не трогается
const MAP_DIR = path.join(__dirname, '..', 'public', 'map');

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

function load(dataDir, code) {
    code = /^[A-Za-z]{2,8}$/.test(code || '') ? code.toUpperCase() : 'RU';
    const dir = MAP_DIR, name = code + '.json', file = path.join(dir, name);
    const res = { ok: true, code, dir: 'public/map', files: [name], errors: [], menu: null, npc: null, places: null };
    const build = (f) => { const root = readJson(f); const o = {}; for (const sec of SECTIONS) { if (!(sec.key in root)) throw new Error(tr('lang_server.noSection', { key: sec.key })); try { o[sec.id] = sec.conv(root[sec.key], sec.key); } catch (e) { throw new Error(tr('lang_server.section', { key: sec.key, msg: e.message })); } } return o; };
    let parsed = null;
    try { if (!fs.existsSync(file)) throw new Error(tr('lang_server.noDict', { code })); parsed = build(file); }
    catch (e) { res.errors.push(tr('lang_server.fileErr', { name, msg: e.message })); }
    if (parsed) Object.assign(res, parsed);
    else { res.ok = false; if (!res.errors.length) res.errors.push(tr('lang_server.noDict', { code })); }
    return res;
}

module.exports = { load, toMenu, toRules, stripComments };
