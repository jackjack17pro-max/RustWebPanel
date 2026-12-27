'use strict';
// Мини-отрисовщик Markdown для лицензионных текстов (заголовки, абзацы, списки, таблицы, **жирный**, *курсив*, `код`, <ссылки>)
// + окно «Лицензия» с полным текстом (файл LICENSE в папке панели). Требует common.js (esc).
const LICENSE_META = { '[GITHUB-URL]': () => tt('common.license.githubSoon', 'будет опубликован позже'), '[КОНТАКТ]': () => tt('common.license.contactSoon', 'будет указан позже') };   // заполните, когда появятся репозиторий и контакт

function mdInline(t) {
    return t.split('`').map((seg, i) => {
        if (i % 2) return '<code>' + esc(seg) + '</code>';
        return esc(seg)
            .replace(/&lt;(https?:\/\/[^\s&]+)&gt;/g, '<a href="$1" target="_blank" rel="noopener noreferrer">$1</a>')
            .replace(/\*\*([^*]+)\*\*/g, '<b>$1</b>')
            .replace(/(^|[\s(«"])\*([^*\s][^*]*?)\*(?=$|[\s.,;:!?)»"])/g, '$1<i>$2</i>');
    }).join('');
}

// opts.egg — HTML, который раскрывается галочкой в строке, начинающейся с «☐ » (шуточный пункт)
function mdRender(text, opts) {
    opts = opts || {};
    for (const k in LICENSE_META) text = text.split(k).join(LICENSE_META[k]());
    const L = String(text).replace(/\r/g, '').split('\n'), out = [];
    let para = [], list = [];
    const flush = () => {
        if (para.length) { out.push('<p>' + para.map((l, i) => mdInline(l.replace(/ {2,}$/, '')) + (i < para.length - 1 ? (/ {2,}$/.test(l) ? '<br>' : ' ') : '')).join('') + '</p>'); para = []; }
        if (list.length) { out.push('<ul>' + list.map(x => '<li>' + mdInline(x) + '</li>').join('') + '</ul>'); list = []; }
    };
    for (let i = 0; i < L.length; i++) {
        const l = L[i];
        if (!l.trim()) { flush(); continue; }
        let m;
        if ((m = /^(#{1,3})\s+(.*)$/.exec(l))) { flush(); out.push('<h' + m[1].length + '>' + mdInline(m[2]) + '</h' + m[1].length + '>'); continue; }
        if (/^-{3,}\s*$/.test(l)) { flush(); out.push('<hr>'); continue; }
        if (/^\|/.test(l)) {
            flush();
            const rows = []; while (i < L.length && /^\|/.test(L[i])) rows.push(L[i++]); i--;
            const cells = r => r.trim().replace(/^\||\|$/g, '').split('|').map(c => c.trim());
            const body = rows.filter(r => !/^\|[\s:|-]+\|?\s*$/.test(r));
            out.push('<div class="md-tw"><table>' + body.map((r, j) => '<tr>' + cells(r).map(c => (j ? '<td>' : '<th>') + mdInline(c) + (j ? '</td>' : '</th>')).join('') + '</tr>').join('') + '</table></div>');
            continue;
        }
        if ((m = /^- (.*)$/.exec(l))) { if (para.length) flush(); list.push(m[1]); continue; }
        if ((m = /^☐\s*(.*)$/.exec(l))) {
            flush();
            out.push('<label class="md-egg"><input type="checkbox" id="egg"><span class="md-eb"></span><span>' + mdInline(m[1]) + '</span></label>' + (opts.egg ? '<div class="md-egg-msg" id="egg-msg" hidden>' + opts.egg + '</div>' : ''));
            continue;
        }
        if (list.length) flush();
        para.push(l);
    }
    flush();
    return out.join('\n');
}

(function () {
    const st = document.createElement('style');
    st.textContent =
        '.md{line-height:1.6;font-size:13px;color:var(--text)}.md h1{font-size:17px;color:var(--strong);margin:0 0 12px}.md h2{font-size:15px;color:var(--strong);margin:20px 0 8px;padding-top:4px}.md h3{font-size:14px;color:var(--strong);margin:16px 0 6px}' +
        '.md p{margin:0 0 10px}.md ul{margin:0 0 10px;padding-left:22px}.md li{margin:3px 0}.md hr{border:0;border-top:1px solid var(--border);margin:16px 0}' +
        '.md code{font-family:Consolas,monospace;font-size:12px;background:var(--input-bg);border:1px solid var(--border);border-radius:4px;padding:0 4px}' +
        '.md a{color:var(--accent);word-break:break-all}.md b{color:var(--strong)}' +
        '.md-tw{overflow-x:auto;margin:0 0 12px}.md table{border-collapse:collapse;font-size:12px;width:100%}.md th,.md td{border:1px solid var(--border);padding:6px 8px;text-align:left;vertical-align:top}.md th{background:var(--card-bg);color:var(--strong)}' +
        '.md-egg{display:flex;align-items:center;gap:7px;margin:2px 0 10px;font-size:11px;color:var(--text-muted);opacity:.55;cursor:pointer;transition:opacity .15s}.md-egg:hover{opacity:.9}' +
        '.md-egg{position:relative}.md-egg input{position:absolute;left:0;top:0;width:1px;height:1px;opacity:0;pointer-events:none;margin:0}.md-eb{width:11px;height:11px;flex:none;border:1px solid var(--text-muted);border-radius:2px;display:inline-block;position:relative}' +
        '.md-egg input:checked+.md-eb{background:var(--accent);border-color:var(--accent)}.md-egg input:checked+.md-eb::after{content:"";position:absolute;left:3px;top:0;width:3px;height:7px;border:solid #fff;border-width:0 1.5px 1.5px 0;transform:rotate(45deg)}' +
        '.md-egg-msg{border:1px solid var(--accent);background:var(--card-bg);border-radius:8px;padding:12px 14px;margin:0 0 14px;animation:mdfade .5s ease}.md-egg-msg p:last-child{margin:0}.md-egg-msg[hidden]{display:none}@keyframes mdfade{from{opacity:0;transform:translateY(-4px)}to{opacity:1;transform:none}}' +
        '.lic-ov{position:fixed;inset:0;z-index:4000;background:var(--overlay);display:flex;align-items:center;justify-content:center;padding:16px}' +
        '.lic-m{width:min(900px,100%);max-height:90vh;display:flex;flex-direction:column;background:var(--panel-bg);border:1px solid var(--border);border-radius:8px;box-shadow:0 12px 40px var(--shadow)}' +
        '.lic-h{display:flex;align-items:center;justify-content:space-between;padding:12px 18px;border-bottom:1px solid var(--border);font-weight:bold;color:var(--strong)}' +
        '.lic-h button{background:none;border:none;color:var(--text);cursor:pointer;font-size:20px;line-height:1;padding:0 4px}.lic-b{padding:18px 22px;overflow:auto}';
    document.head.appendChild(st);
})();

// Окно с полным текстом лицензии (файл LICENSE)
async function showLicense() {
    const ov = document.createElement('div');
    ov.className = 'lic-ov';
    ov.innerHTML = '<div class="lic-m"><div class="lic-h"><span>' + tt('common.license.title', 'Лицензия и юридическая информация') + '</span><button type="button" title="' + tt('common.license.close', 'Закрыть') + '">×</button></div><div class="lic-b md" id="lic-body">' + tt('common.license.loading', 'Загрузка…') + '</div></div>';
    const close = () => { ov.remove(); document.removeEventListener('keydown', onKey); };
    const onKey = (e) => { if (e.key === 'Escape') close(); };
    ov.addEventListener('mousedown', (e) => { if (e.target === ov) close(); });
    ov.querySelector('button').onclick = close;
    document.addEventListener('keydown', onKey);
    document.body.appendChild(ov);
    const body = ov.querySelector('#lic-body');
    try {
        const r = await (await fetch('/api/settings/license', { cache: 'no-store' })).json();
        if (!r.ok) throw new Error(r.error || tt('common.license.error', 'Ошибка'));
        body.innerHTML = mdRender(r.text);
    } catch (e) { body.textContent = tt('common.license.loadFail', 'Не удалось загрузить текст лицензии: {msg}. Полный текст лежит в файле LICENSE в папке панели.', { msg: e.message }); }
}
