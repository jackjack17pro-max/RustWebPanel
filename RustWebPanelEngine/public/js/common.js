/* Общие помощники страниц панели: тема, иконки, $, esc, toast. Подключается в <head>. */
(function () {
    var KEY = 'panelTheme';
    function get() { try { return localStorage.getItem(KEY) === 'light' ? 'light' : 'dark'; } catch (e) { return 'dark'; } }
    function apply(t) { document.documentElement.setAttribute('data-theme', t); }
    apply(get());
    // тема, выбранная в другой странице/iframe, подхватывается сразу
    window.addEventListener('storage', function (e) { if (e.key === KEY) apply(get()); });
    window.PanelTheme = {
        get: get,
        set: function (t) { try { localStorage.setItem(KEY, t); } catch (e) { /* без хранилища — только для этой страницы */ } apply(t); },
        toggle: function () { var t = get() === 'light' ? 'dark' : 'light'; this.set(t); return t; }
    };
})();

// Перевод с запасным русским текстом: страницы, которые ещё не перешли на I18n (не вызвали I18n.load), показывают русский
const tt = (key, ru, params) => (window.I18n && I18n.ready ? window.t(key, params) : ru.replace(/\{(\w+)\}/g, (m, k) => params && params[k] !== undefined ? params[k] : m));
const $ = (s, r) => (r || document).querySelector(s);
const esc = t => String(t).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
// Иконка = файл /img/icons/<имя>.svg (одноцветный), красится цветом текста (currentColor).
const ic = (n, cls) => '<span class="i ' + (cls || '') + '" style="--ic:url(/img/icons/' + n + '.svg)"></span>';
function toast(t) { const e = $('#toast'); e.textContent = t; e.classList.add('show'); clearTimeout(toast.t); toast.t = setTimeout(() => e.classList.remove('show'), 4000); }

// ---------- Свои окна вместо alert / confirm / prompt браузера ----------
// await Dlg.alert('текст');  await Dlg.confirm('текст', { ok: 'Удалить', danger: true });  await Dlg.prompt('текст', 'значение по умолчанию');
// confirm -> true/false, prompt -> строка или null (Отмена). Окна показываются по очереди. Enter — подтвердить, Esc — отмена.
const Dlg = (() => {
    const CSS = '.pdlg-ov{position:fixed;inset:0;z-index:5000;background:var(--overlay);display:flex;align-items:center;justify-content:center;padding:16px}' +
        '.pdlg{width:min(460px,100%);background:var(--panel-bg);border:1px solid var(--border);border-radius:8px;box-shadow:0 12px 40px var(--shadow);color:var(--text);font-size:13px}' +
        '.pdlg-h{padding:14px 18px;border-bottom:1px solid var(--border);font-size:15px;font-weight:bold;color:var(--strong)}' +
        '.pdlg-b{padding:16px 18px;line-height:1.5;white-space:pre-wrap;word-break:break-word;max-height:50vh;overflow:auto}' +
        '.pdlg-in{display:block;width:100%;margin-top:12px;background:var(--input-bg);border:1px solid var(--border);color:var(--strong);padding:8px 10px;border-radius:4px;outline:none;font-size:13px;font-family:inherit}' +
        '.pdlg-in:focus{border-color:var(--accent)}' +
        '.pdlg-f{display:flex;justify-content:flex-end;gap:8px;padding:12px 18px;border-top:1px solid var(--border)}' +
        '.pdlg-f button{cursor:pointer;border:1px solid transparent;border-radius:4px;padding:7px 16px;font-size:12px;font-weight:bold;font-family:inherit;color:#fff;background:var(--accent)}' +
        '.pdlg-f button:hover{opacity:.9}.pdlg-f button.danger{background:#d23a3f}' +
        '.pdlg-f button.ghost{background:transparent;border-color:var(--border);color:var(--text);font-weight:normal}.pdlg-f button.ghost:hover{background:var(--hover-bg);opacity:1}';
    let chain = Promise.resolve();
    function open(o) {
        const run = () => new Promise((resolve) => {
            if (!document.getElementById('pdlg-css')) { const st = document.createElement('style'); st.id = 'pdlg-css'; st.textContent = CSS; document.head.appendChild(st); }
            const ov = document.createElement('div');
            ov.className = 'pdlg-ov';
            const box = document.createElement('div');
            box.className = 'pdlg'; box.setAttribute('role', 'dialog'); box.setAttribute('aria-modal', 'true');
            const h = document.createElement('div'); h.className = 'pdlg-h'; h.textContent = o.title;
            const b = document.createElement('div'); b.className = 'pdlg-b'; b.textContent = o.text;
            let inp = null;
            if (o.input) { inp = document.createElement('input'); inp.type = 'text'; inp.className = 'pdlg-in'; inp.value = o.value || ''; inp.autocomplete = 'off'; inp.spellcheck = false; b.appendChild(inp); }
            const f = document.createElement('div'); f.className = 'pdlg-f';
            const prev = document.activeElement;
            let done = false;
            const finish = (v) => { if (done) return; done = true; document.removeEventListener('keydown', key, true); ov.remove(); try { if (prev && prev.focus) prev.focus(); } catch (e) { /* элемента уже нет */ } resolve(v); };
            const okV = () => (o.input ? inp.value : true);
            const noV = o.input ? null : false;
            let cancel = null;
            if (o.cancel) { cancel = document.createElement('button'); cancel.type = 'button'; cancel.className = 'ghost'; cancel.textContent = o.cancel; cancel.onclick = () => finish(noV); f.appendChild(cancel); }
            const ok = document.createElement('button'); ok.type = 'button'; ok.textContent = o.ok; if (o.danger) ok.className = 'danger'; ok.onclick = () => finish(okV()); f.appendChild(ok);
            function key(e) {
                if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); finish(o.cancel ? noV : okV()); }
                else if (e.key === 'Enter' && (!(document.activeElement instanceof HTMLButtonElement) || document.activeElement === ok) && !e.isComposing) { e.preventDefault(); e.stopPropagation(); finish(okV()); }
                else if (e.key === 'Tab') {   // фокус не уходит из окна
                    const els = Array.from(box.querySelectorAll('input,button')), i = els.indexOf(document.activeElement);
                    e.preventDefault(); els[(i + (e.shiftKey ? els.length - 1 : 1)) % els.length].focus();
                }
            }
            document.addEventListener('keydown', key, true);
            ov.addEventListener('mousedown', (e) => { if (e.target === ov && o.cancel) finish(noV); });
            box.append(h, b, f); ov.appendChild(box); document.body.appendChild(ov);
            (inp || (o.danger && cancel) || ok).focus();
            if (inp) inp.select();
        });
        const p = chain.then(run);
        chain = p.catch(() => {});
        return p;
    }
    return {
        alert: (text, o) => open(Object.assign({ title: tt('common.dlgMessage', 'Сообщение'), text: String(text), ok: tt('common.ok', 'ОК') }, o)),
        confirm: (text, o) => open(Object.assign({ title: tt('common.dlgConfirm', 'Подтверждение'), text: String(text), ok: tt('common.ok', 'ОК'), cancel: tt('common.cancel', 'Отмена') }, o)),
        prompt: (text, value, o) => open(Object.assign({ title: tt('common.dlgInput', 'Ввод'), text: String(text), value: value == null ? '' : String(value), input: true, ok: tt('common.ok', 'ОК'), cancel: tt('common.cancel', 'Отмена') }, o))
    };
})();
