/* Общие помощники для параметров запуска сервера Rust: каталог описаний (data/rust-params.json), случайный сид, генератор пароля,
   редактор «дополнительных параметров». Используется мастером установки; позже его же возьмёт конструктор строки запуска в Настройках. */
(function () {
    let catalog = null, loading = null;
    function load() {
        if (catalog) return Promise.resolve(catalog);
        if (!loading) loading = fetch('/data/rust-params.json').then(r => r.json()).then(async (j) => {
            // перевод описаний: data/rust-params.<КОД>.json (например rust-params.EN.json) с теми же ключами; нет файла — остаётся русский
            const lang = (window.I18n && I18n.lang) || 'ru';
            if (lang !== 'ru') {
                try {
                    const r = await fetch('/data/rust-params.' + lang.toUpperCase() + '.json');
                    if (r.ok) { const o = await r.json(); for (const k of Object.keys(o)) j[k] = Object.assign({}, j[k] || {}, o[k]); }
                } catch (e) { /* нет перевода — русские описания */ }
            }
            catalog = j; return j;
        }).catch(() => { catalog = {}; return catalog; });
        return loading;
    }
    // Сид карты Rust — целое от 1 до 2147483647
    function randomSeed() { const a = new Uint32Array(1); crypto.getRandomValues(a); return String(1 + (a[0] % 2147483646)); }
    // Пароль без похожих символов (0/O, 1/l/I), чтобы его можно было прочитать глазами
    function genPassword(n) {
        n = n || 16;
        const ab = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnpqrstuvwxyz23456789', a = new Uint32Array(n);
        crypto.getRandomValues(a);
        let s = ''; for (let i = 0; i < n; i++) s += ab[a[i] % ab.length];
        return s;
    }
    function info(key) {
        const c = (catalog || {})[key] || {};
        const pretty = key.split(/[._]/).filter(Boolean).map((p, i) => i === 0 ? p : p.charAt(0).toUpperCase() + p.slice(1)).join(' · ');
        return { label: c.label || pretty || tt('params.newParam', 'Новый параметр'), desc: c.desc || tt('params.newParamDesc', 'Дополнительный параметр Rust. Его точное назначение зависит от версии сервера.'), accepted: c.accepted || '', def: c.default === undefined ? '' : c.default, known: !!c.label || !!c.desc };
    }
    function keys() { return Object.keys(catalog || {}).sort(); }

    // Редактор списка {key, value}. box — контейнер; state.list — массив (меняется на месте); hidden(key) — ключи, которые редактируются в другом месте.
    function editor(box, state, hidden) {
        hidden = hidden || (() => false);
        const dl = 'pdl-' + Math.random().toString(36).slice(2);
        function render() {
            const rows = state.list.map((p, i) => hidden(p.key) ? '' :
                '<div class="pe-row" data-i="' + i + '"><div class="pe-k"><input type="text" class="pk" value="' + esc(p.key) + '" list="' + dl + '" spellcheck="false" placeholder="' + tt('params.keyPh', 'имя параметра') + '"></div>' +
                '<div class="pe-v"><input type="text" class="pv" value="' + esc(p.value) + '" spellcheck="false" placeholder="' + tt('params.valuePh', 'значение') + '"></div>' +
                '<button type="button" class="btn ghost pd" title="' + tt('params.remove', 'Убрать параметр') + '">' + ic('x') + '</button>' +
                '<div class="pe-d hint">' + describe(p.key) + '</div></div>').join('');
            box.innerHTML = '<datalist id="' + dl + '">' + keys().map(k => '<option value="' + esc(k) + '">' + esc(info(k).label) + '</option>').join('') + '</datalist>' +
                '<div class="pe-list">' + (rows || '<div class="hint">' + tt('params.none', 'Дополнительных параметров нет.') + '</div>') + '</div>' +
                '<div class="pe-add"><input type="text" id="pa-k" list="' + dl + '" spellcheck="false" placeholder="' + tt('params.addPh', 'Добавить параметр, например server.saveinterval') + '"><button type="button" class="btn ghost" id="pa-b">' + ic('plus') + tt('params.add', 'Добавить') + '</button></div>';
        }
        function describe(key) {
            const f = info(key);
            return '<b>' + esc(f.label) + '.</b> ' + esc(f.desc) + (f.accepted ? ' <i>' + esc(tt('params.allowed', 'Допустимо: {v}', { v: f.accepted })) + (f.def !== '' ? '; ' + esc(tt('params.default', 'по умолчанию: {v}', { v: f.def })) : '') + '.</i>' : '');
        }
        box.addEventListener('input', (e) => {
            const row = e.target.closest('.pe-row'); if (!row) return;
            const p = state.list[+row.dataset.i];
            if (e.target.classList.contains('pk')) { p.key = e.target.value.trim().replace(/^\+/, ''); row.querySelector('.pe-d').innerHTML = describe(p.key); }
            else if (e.target.classList.contains('pv')) p.value = e.target.value;
        });
        box.addEventListener('change', (e) => {   // выбрали из подсказки — подставляем значение по умолчанию
            if (e.target.classList.contains('pk')) { const p = state.list[+e.target.closest('.pe-row').dataset.i]; const f = info(p.key); if (f.known && !p.value && f.def !== '') { p.value = String(f.def).toLowerCase() === 'true' ? 'true' : String(f.def).toLowerCase() === 'false' ? 'false' : String(f.def); render(); } }
        });
        box.addEventListener('click', (e) => {
            const d = e.target.closest('.pd');
            if (d) { state.list.splice(+d.closest('.pe-row').dataset.i, 1); render(); return; }
            if (e.target.closest('#pa-b')) add();
        });
        box.addEventListener('keydown', (e) => { if (e.key === 'Enter' && e.target.id === 'pa-k') { e.preventDefault(); add(); } });
        function add() {
            const el = box.querySelector('#pa-k'); const k = el.value.trim().replace(/^\+/, '');
            if (!k) return;
            if (!/^[A-Za-z0-9_.-]+$/.test(k)) { toast(tt('params.badName', 'Имя параметра — латиница, цифры, точка, дефис и подчёркивание.')); return; }
            if (state.list.some(p => p.key.toLowerCase() === k.toLowerCase())) { toast(tt('params.exists', 'Параметр «{k}» уже есть.', { k })); return; }
            const f = info(k);
            state.list.push({ key: k, value: f.known && f.def !== '' ? String(f.def).replace(/^TRUE$/, 'true').replace(/^FALSE$/, 'false') : '' });
            render();
        }
        load().then(render);
        return { render };
    }

    // ---------- конструктор строки запуска ----------
    // model = { exe, core: {ключ: значение}, extras: { list: [{key,value}] }, flags: 'текст флагов' }. Основные поля показаны отдельно, остальное — редактором дополнительных параметров.
    const CORE = ['server.hostname', 'server.identity', 'server.seed', 'server.worldsize', 'server.maxplayers', 'server.port', 'server.queryport', 'rcon.port', 'rcon.password'];
    const isCore = (k) => CORE.includes(String(k).toLowerCase()) || String(k).toLowerCase() === 'rcon.web';
    const fieldList = () => [
        ['server.hostname', tt('params.b.hostname.l', 'Название сервера'), tt('params.b.hostname.h', 'Так сервер виден в списке игры.')], ['server.identity', tt('params.b.identity.l', 'Папка данных (identity)'), tt('params.b.identity.h', 'Имя папки с миром и данными игроков.')],
        ['server.seed', tt('params.b.seed.l', 'Сид карты'), tt('params.b.seed.h', 'Число, по которому генерируется карта. Кнопка справа — случайный.')], ['server.worldsize', tt('params.b.worldsize.l', 'Размер карты'), tt('params.b.worldsize.h', '1000–6000.')],
        ['server.maxplayers', tt('params.b.maxplayers.l', 'Слотов игроков'), ''], ['server.port', tt('params.b.port.l', 'Игровой порт'), tt('params.b.port.h', 'UDP.')], ['server.queryport', tt('params.b.queryport.l', 'Порт запросов'), tt('params.b.queryport.h', 'UDP.')], ['rcon.port', tt('params.b.rconport.l', 'Порт RCON'), tt('params.b.rconport.h', 'TCP. Через него панель управляет сервером.')]
    ];
    function defaultModel() {
        return { exe: '', flags: '', core: { 'server.hostname': 'My Rust Server', 'server.identity': 'rust_server', 'server.seed': randomSeed(), 'server.worldsize': '3000', 'server.maxplayers': '10', 'server.port': '28015', 'server.queryport': '28016', 'rcon.port': '28017', 'rcon.password': genPassword() }, extras: { list: [{ key: 'server.level', value: 'Procedural Map' }] } };
    }
    // из разобранной строки: params [{key,value}], flags [{name,value}]
    function fromParsed(model, params, flags) {
        const low = {}; for (const p of params) low[p.key.toLowerCase()] = p.value;
        const core = {}; for (const k of CORE) core[k] = low[k] !== undefined ? low[k] : '';
        model.core = core;
        model.extras = { list: params.filter(p => !isCore(p.key)).map(p => ({ key: p.key, value: p.value })) };
        model.flags = (flags || []).filter(f => !['-batchmode', '-nographics'].includes(f.name.toLowerCase())).map(f => f.name + (f.value !== '' ? ' ' + (/\s/.test(f.value) ? '"' + f.value + '"' : f.value) : '')).join(' ');
        return model;
    }
    function flagsFromText(text) {
        const t = String(text || '').match(/"[^"]*"|\S+/g) || [], out = [];
        for (let i = 0; i < t.length; i++) {
            if (!t[i].startsWith('-')) continue;
            const f = { name: t[i], value: '' };
            const nx = t[i + 1];
            if (nx !== undefined && !nx.startsWith('-') && !nx.startsWith('+')) { f.value = nx.replace(/^"|"$/g, ''); i++; }
            out.push(f);
        }
        return out;
    }
    function collect(model) {
        const out = [];
        for (const k of CORE) { const v = String(model.core[k] === undefined ? '' : model.core[k]).trim(); if (v !== '') out.push({ key: k, value: v }); }
        for (const p of model.extras.list) if (p.key && !isCore(p.key)) out.push({ key: p.key, value: p.value });
        return out;
    }
    function builder(box, model, onChange) {
        onChange = onChange || function () {};
        let showPw = false;
        box.style.cssText = 'display:flex;flex-direction:column;gap:16px';
        const c = model.core;
        const inp = (k) => '<input type="text" data-k="' + k + '" value="' + esc(c[k] || '') + '" spellcheck="false" placeholder="' + tt('params.b.unset', 'не задан') + '">';
        const fld = (k, label, hint, extra) => '<div class="fld"><label>' + label + '</label>' + (extra || inp(k)) + (hint ? '<div class="hint">' + hint + '</div>' : '') + '</div>';
        box.innerHTML = '<div class="grid3">' + fieldList().map(f => fld(f[0], f[1], f[2], f[0] === 'server.seed' ? '<div class="inrow">' + inp('server.seed') + '<button class="btn ghost" id="b-dice" type="button" title="' + tt('params.b.randSeed', 'Случайный сид') + '">' + ic('dice') + '</button></div>' : '')).join('') + '</div>' +
            '<div class="fld" style="max-width:520px"><label>' + tt('params.b.rconPw', 'Пароль RCON') + '</label><div class="inrow"><input type="' + (showPw ? 'text' : 'password') + '" data-k="rcon.password" value="' + esc(c['rcon.password'] || '') + '" spellcheck="false" autocomplete="new-password" placeholder="' + tt('params.b.unset', 'не задан') + '"><button class="btn ghost" id="b-pwgen" type="button" title="' + tt('params.b.genPw', 'Сгенерировать пароль') + '">' + ic('dice') + '</button><button class="btn ghost" id="b-pwshow" type="button" title="' + tt('params.b.showHide', 'Показать / скрыть') + '">' + ic('eye') + '</button></div></div>' +
            '<div class="fld"><label>' + tt('params.b.flags', 'Флаги запуска') + '</label><input type="text" id="b-flags" value="' + esc(model.flags || '') + '" spellcheck="false" placeholder="' + tt('params.b.flagsPh', 'например: -logfile log.txt') + '"><div class="hint">' + tt('params.b.flagsHint', 'Флаги с дефисом. <b>-batchmode</b>, <b>-nographics</b> и <b>+rcon.web 1</b> добавляются всегда.') + '</div></div>' +
            '<div class="lbl" style="margin:4px 0 0">' + tt('params.b.extra', 'Дополнительные параметры') + '</div><div id="b-ex"></div>';
        box.querySelectorAll('[data-k]').forEach(i => i.oninput = () => { c[i.dataset.k] = i.value; onChange(); });
        box.querySelector('#b-flags').oninput = (e) => { model.flags = e.target.value; onChange(); };
        box.querySelector('#b-dice').onclick = () => { c['server.seed'] = randomSeed(); box.querySelector('[data-k="server.seed"]').value = c['server.seed']; onChange(); };
        box.querySelector('#b-pwgen').onclick = () => { c['rcon.password'] = genPassword(); const i = box.querySelector('[data-k="rcon.password"]'); i.value = c['rcon.password']; i.type = 'text'; showPw = true; onChange(); };
        box.querySelector('#b-pwshow').onclick = () => { showPw = !showPw; box.querySelector('[data-k="rcon.password"]').type = showPw ? 'text' : 'password'; };
        const ed = editor(box.querySelector('#b-ex'), model.extras, isCore);
        box.querySelector('#b-ex').addEventListener('input', onChange);
        box.querySelector('#b-ex').addEventListener('click', () => setTimeout(onChange, 0));
        return ed;
    }
    window.RustParams = { load, info, keys, randomSeed, genPassword, editor, builder, defaultModel, fromParsed, flagsFromText, collect };
})();
