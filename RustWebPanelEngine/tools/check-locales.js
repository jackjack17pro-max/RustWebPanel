'use strict';
// Проверка файлов переводов: сравнивает public/locales/<КОД>.json с эталоном RU.json.
// Запуск:  node tools/check-locales.js            (все языки)   или   node tools/check-locales.js EN
// Показывает: ключи, которых нет в переводе; лишние ключи; несовпадение {параметров} и HTML-тегов.
const fs = require('fs');
const path = require('path');
const dir = path.join(__dirname, '..', 'public', 'locales');
const flat = (o, pre, out) => { for (const k in o) { if (k[0] === '_') continue; const v = o[k], key = pre ? pre + '.' + k : k; if (v && typeof v === 'object' && !Array.isArray(v) && !('other' in v)) flat(v, key, out); else out[key] = v; } return out; };
const text = v => Array.isArray(v) ? v.join('\n') : typeof v === 'object' ? Object.values(v).join('|') : String(v);
const ph = v => (text(v).match(/\{\w+\}/g) || []).sort().join(',');
const tags = v => (text(v).match(/<\/?\w+[^>]*>/g) || []).map(x => x.replace(/\s.*>/, '>')).sort().join(',');
const ref = flat(JSON.parse(fs.readFileSync(path.join(dir, 'RU.json'), 'utf8')), '', {});
const only = (process.argv[2] || '').toUpperCase();
let bad = 0;
for (const f of fs.readdirSync(dir).filter(f => /^[A-Za-z]+\.json$/.test(f) && f !== 'RU.json')) {
    const code = f.replace('.json', '').toUpperCase(); if (only && only !== code) continue;
    let d; try { d = flat(JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8')), '', {}); } catch (e) { console.log(code + ': ошибка JSON — ' + e.message); bad++; continue; }
    const miss = Object.keys(ref).filter(k => !(k in d)), extra = Object.keys(d).filter(k => !(k in ref));
    const diff = Object.keys(ref).filter(k => k in d && (ph(ref[k]) !== ph(d[k]) || tags(ref[k]) !== tags(d[k])));
    console.log(code + ': ключей ' + Object.keys(d).length + ' из ' + Object.keys(ref).length + (miss.length || extra.length || diff.length ? '' : ' — всё в порядке'));
    if (miss.length) { console.log('  нет перевода (' + miss.length + '):'); miss.slice(0, 50).forEach(k => console.log('    ' + k)); if (miss.length > 50) console.log('    …'); }
    if (extra.length) { console.log('  лишние ключи:'); extra.forEach(k => console.log('    ' + k)); }
    if (diff.length) { console.log('  не совпадают {параметры} или теги:'); diff.forEach(k => console.log('    ' + k)); }
    bad += miss.length + extra.length + diff.length;
}
if (!bad) console.log('Проверка пройдена.');
