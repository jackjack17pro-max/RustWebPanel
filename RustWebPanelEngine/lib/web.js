'use strict';
// HTTP: раздаёт файлы из public/ и проверяет, что к панели обращается именно эта страница, а не чужой сайт.
// Пока в панели нет входа по паролю, проверка Host/Origin — единственная защита от того,
// что открытая в браузере посторонняя страница начнёт слать команды на localhost.
const fs = require('fs');
const path = require('path');
const { tr } = require('./i18n');

const MIME = {
    '.html': 'text/html; charset=utf-8',
    '.js': 'application/javascript; charset=utf-8',
    '.css': 'text/css; charset=utf-8',
    '.json': 'application/json; charset=utf-8',
    '.png': 'image/png',
    '.jpg': 'image/jpeg',
    '.svg': 'image/svg+xml',
    '.ico': 'image/x-icon'
};

const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]', '::1']);

function hostName(h) {
    h = String(h || '').toLowerCase();
    if (h.startsWith('[')) return h.slice(0, h.indexOf(']') + 1);
    return h.split(':')[0];
}

// getInfo() — что отвечать на /api/ping: по этому ответу launcher.js понимает, что на порту работает именно панель
function createWeb(publicDir, getHttpCfg, getInfo, files, sched, backups, updater, settings, worldmap, wizard, players, addons) {
    // Запрос допустим, если Host — локальный адрес, а Origin (если он есть) совпадает с Host
    function allowed(req) {
        const cfg = getHttpCfg();
        const host = req.headers.host || '';
        if (!cfg.allowAnyHost && !LOCAL_HOSTS.has(hostName(host))) return false;
        const origin = req.headers.origin;
        if (origin && origin !== 'null') {
            let o;
            try { o = new URL(origin); } catch (e) { return false; }
            if (o.host.toLowerCase() !== host.toLowerCase()) return false;
        } else if (origin === 'null') {
            return false;
        }
        return true;
    }

    function handler(req, res) {
        if (!allowed(req)) { res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8' }); res.end('Forbidden'); return; }
        if (files && req.url.startsWith('/api/files/')) { files.handle(req, res); return; }
        if (sched && req.url.startsWith('/api/sched/')) { sched.handle(req, res); return; }
        if (backups && req.url.startsWith('/api/backups/')) { backups.handle(req, res); return; }
        if (updater && req.url.startsWith('/api/update/')) { updater.handle(req, res); return; }
        if (worldmap && (req.url.startsWith('/api/worldmap/') || req.url.startsWith('/api/lang/'))) { worldmap.handle(req, res); return; }
        if (players && req.url.startsWith('/api/players/')) { players.handle(req, res); return; }
        if (addons && req.url.startsWith('/api/addons/')) { addons.handle(req, res); return; }
        if (req.url === '/api/locales') { res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' }); res.end(JSON.stringify({ list: require('./i18n').list() })); return; }
        if (wizard && req.url.startsWith('/api/wizard/')) { wizard.handle(req, res); return; }
        if (settings && req.url.startsWith('/api/settings/')) { settings.handle(req, res); return; }
        if (req.method !== 'GET' && req.method !== 'HEAD') { res.writeHead(405); res.end(); return; }
        if (req.url === '/favicon.ico') {   // значок вкладки: public/img/icons/RPIcon.png; если файла нет — пустой ответ, чтобы браузер не получал 404
            try { const b = fs.readFileSync(path.join(publicDir, 'img', 'icons', 'RPIcon.png')); res.writeHead(200, { 'Content-Type': 'image/png', 'Cache-Control': 'public, max-age=3600' }); res.end(b); }
            catch { res.writeHead(204); res.end(); }
            return;
        }
        if (req.url === '/api/ping') {
            res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
            res.end(req.method === 'HEAD' ? undefined : JSON.stringify(getInfo ? getInfo() : { panel: 'rust-webpanel' }));
            return;
        }

        let rel;
        try { rel = decodeURIComponent(req.url.split('?')[0]); } catch (e) { res.writeHead(400); res.end(); return; }
        if (rel === '/' || rel === '') {
            // первый запуск: открываем мастер установки вместо панели
            if (wizard && !wizard.isDone() && req.url.split('?')[0] === '/') { res.writeHead(302, { Location: '/WebMaster.html', 'Cache-Control': 'no-store' }); res.end(); return; }
            rel = '/WebPanel.html';
        }
        const file = path.normalize(path.join(publicDir, rel));
        if (!file.startsWith(publicDir + path.sep)) { res.writeHead(403); res.end(); return; }

        fs.readFile(file, (err, data) => {
            if (err) { res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' }); res.end(tr('core_server.web.notFound', { path: rel })); return; }
            res.writeHead(200, {
                'Content-Type': MIME[path.extname(file).toLowerCase()] || 'application/octet-stream',
                'Cache-Control': 'no-store'
            });
            res.end(req.method === 'HEAD' ? undefined : data);
        });
    }

    return { handler, allowed };
}

module.exports = { createWeb };
