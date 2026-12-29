'use strict';
/* Переводы интерфейса. Файлы: /locales/<КОД>.json (RU.json — эталон), строки сгруппированы по блокам:
   { "language_name": "Русский", "common": {...}, "wizard": {...}, ... }.
   t('блок.раздел.ключ', { параметр: значение })   — обычный текст (для toast, Dlg, textContent); параметры подставляются как есть
   tH('блок.раздел.ключ', { параметр })           — текст с HTML-разметкой (innerHTML): параметры экранируются
   Подстановки: {имя}. Множественное число: значение-объект { one, few, many, other } + параметр n.
   Нет ключа в выбранном языке — берётся русский, нет и там — выводится сам ключ.
   Разметка в HTML: data-i18n (текст), data-i18n-html, data-i18n-title, data-i18n-ph (placeholder).
   Язык хранится в localStorage (panelLang) — его видят все вкладки; до выбора языка — en (если файла EN.json нет — ru).
   Использование: await I18n.load(); затем I18n.apply(document). */
(function () {
    const KEY = 'panelLang', REF = 'ru', DEF = 'en';   // REF — эталон и запасной язык; DEF — язык до первого выбора (нет файла EN.json — откроется русский)
    let cur = REF, dict = {}, ref = {}, ready = false;
    const get = () => { try { return (localStorage.getItem(KEY) || DEF).toLowerCase(); } catch (e) { return DEF; } };
    const look = (d, key) => { let v = d; for (const p of key.split('.')) { if (v == null || typeof v !== 'object') return undefined; v = v[p]; } return v; };
    const esc1 = (s) => String(s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
    const warned = {};
    function fmt(key, params, html) {
        let v = look(dict, key);
        if (v === undefined) v = look(ref, key);
        if (v === undefined) { if (!warned[key]) { warned[key] = 1; try { console.warn('[i18n] нет ключа', key); } catch (e) { /* без консоли */ } } return key; }
        if (Array.isArray(v)) v = v.join('\n');
        if (v && typeof v === 'object') {
            const n = params && params.n != null ? +params.n : 0;
            let cat = 'other'; try { cat = new Intl.PluralRules(cur).select(n); } catch (e) { /* остаётся other */ }
            v = v[cat] !== undefined ? v[cat] : v.other !== undefined ? v.other : key;
        }
        return String(v).replace(/\{(\w+)\}/g, (m, k) => params && params[k] !== undefined ? (html ? esc1(params[k]) : String(params[k])) : m);
    }
    async function fetchJson(code) {
        const r = await fetch('/locales/' + code.toUpperCase() + '.json', { cache: 'no-cache' });
        if (!r.ok) throw new Error('HTTP ' + r.status);
        return r.json();
    }
    window.I18n = {
        get lang() { return cur; },
        get,
        get ready() { return ready; },
        set(code) { try { localStorage.setItem(KEY, String(code).toLowerCase()); } catch (e) { /* только для этой страницы */ } },
        async load() {
            cur = get();
            try { ref = await fetchJson(REF); } catch (e) { ref = {}; }
            if (cur === REF) dict = ref;
            else { try { dict = await fetchJson(cur); } catch (e) { cur = REF; dict = ref; } }
            document.documentElement.lang = cur;
            ready = true;
        },
        // список доступных языков: [{ code, name }] — по файлам из папки locales (список отдаёт бэкенд)
        async available() {
            try { const r = await fetch('/api/locales'); return (await r.json()).list || []; } catch (e) { return []; }
        },
        apply(root) {
            root = root || document;
            root.querySelectorAll('[data-i18n]').forEach(e => { e.textContent = fmt(e.dataset.i18n); });
            root.querySelectorAll('[data-i18n-html]').forEach(e => { e.innerHTML = fmt(e.dataset.i18nHtml, null, true); });
            root.querySelectorAll('[data-i18n-title]').forEach(e => { e.title = fmt(e.dataset.i18nTitle); });
            root.querySelectorAll('[data-i18n-ph]').forEach(e => { e.placeholder = fmt(e.dataset.i18nPh); });
        }
    };
    // Первичная загрузка синхронная (маленькие локальные файлы): страницы могут сразу пользоваться t() без await.
    function syncJson(code) {
        try { const x = new XMLHttpRequest(); x.open('GET', '/locales/' + code.toUpperCase() + '.json', false); x.send(); if (x.status === 200) return JSON.parse(x.responseText); } catch (e) { /* нет файла */ }
        return null;
    }
    (function init() {
        cur = get(); ref = syncJson(REF) || {};
        dict = cur === REF ? ref : (syncJson(cur) || (cur = REF, ref));
        document.documentElement.lang = cur; ready = true;
        document.addEventListener('DOMContentLoaded', () => window.I18n.apply(document));
    })();
    window.t = (key, params) => fmt(key, params, false);
    window.tH = (key, params) => fmt(key, params, true);
})();
