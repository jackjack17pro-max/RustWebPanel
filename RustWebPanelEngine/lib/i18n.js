'use strict';
// Переводы на стороне бэкенда (сообщения об ошибках и т.п.). Те же файлы public/locales/<КОД>.json, что и у страниц.
// tr('блок.раздел.ключ', { параметр }) — текст на текущем языке; нет ключа — русский (эталон), нет и там — сам ключ.
// Язык запроса задаёт setLang(): страницы присылают его в заголовке X-Lang.
const fs = require('fs');
const path = require('path');
const DIR = path.join(__dirname, '..', 'public', 'locales');
const REF = 'ru';
const cache = {};
let cur = REF;

function load(code) {
    code = String(code || REF).toLowerCase();
    if (!/^[a-z]{2,8}(-[a-z0-9]{2,8})?$/.test(code)) code = REF;
    if (cache[code] === undefined) {
        try { cache[code] = JSON.parse(fs.readFileSync(path.join(DIR, code.toUpperCase() + '.json'), 'utf8')); } catch (e) { cache[code] = null; }
    }
    return cache[code];
}
const look = (d, key) => { let v = d; for (const p of key.split('.')) { if (v == null || typeof v !== 'object') return undefined; v = v[p]; } return v; };

// Запрос без заголовка X-Lang (например, служебный) язык не меняет: фоновые сообщения остаются на языке, выбранном в панели.
function setLang(code) { if (!code) return; cur = load(code) && /^[a-z]{2,8}(-[a-z0-9]{2,8})?$/i.test(String(code)) ? String(code).toLowerCase() : REF; }
function tr(key, params, lang) {
    const code = lang || cur;
    let v = look(load(code) || {}, key);
    if (v === undefined) v = look(load(REF) || {}, key);
    if (v === undefined) return key;
    if (Array.isArray(v)) v = v.join('\n');
    if (v && typeof v === 'object') {
        let cat = 'other'; try { cat = new Intl.PluralRules(code).select(params && params.n != null ? +params.n : 0); } catch (e) { /* other */ }
        v = v[cat] !== undefined ? v[cat] : v.other !== undefined ? v.other : key;
    }
    return String(v).replace(/\{(\w+)\}/g, (m, k) => params && params[k] !== undefined ? String(params[k]) : m);
}
// список доступных языков по файлам в папке locales
function list() {
    const out = [];
    try {
        for (const f of fs.readdirSync(DIR)) {
            const m = /^([A-Za-z]{2,8})\.json$/.exec(f); if (!m) continue;
            const d = load(m[1]); if (d) out.push({ code: m[1].toLowerCase(), name: d.language_name || m[1] });
        }
    } catch (e) { /* папки нет */ }
    return out;
}
const getLang = () => cur;
module.exports = { tr, setLang, getLang, list, REF };
