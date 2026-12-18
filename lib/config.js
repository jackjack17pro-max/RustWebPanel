'use strict';
// Настройки панели: хранятся в базе данных (data/panel.db, таблица settings)

const DEFAULTS = {
    http: {
        host: '127.0.0.1',     // слушаем только этот компьютер; пока нет аккаунтов, наружу открывать нельзя
        port: 8787,
        allowAnyHost: false    // true — не проверять заголовок Host (нужно, только если панель открывают по сети)
    },
    server: {
        dir: '',               // папка сервера (где лежит RustDedicated.exe)
        startBat: '',          // текст из Start.bat — из него берётся строка запуска
        autoStart: false,      // запускать сервер Rust сразу при запуске панели
        autoRestart: false,    // перезапускать сервер, если он остановился не кнопкой панели
        stopTimeoutSec: 60,    // сколько ждать мягкой остановки, потом принудительно
        logMode: 'auto',       // pipe — вывод процесса, file — файл из -logfile, auto — pipe, а если пусто, то файл
        logFile: ''            // если пусто — берётся из -logfile в строке запуска
    },
    rcon: {
        host: '127.0.0.1',
        port: null,            // null — взять +rcon.port из строки запуска
        password: null,        // null — взять +rcon.password из строки запуска
        login: ''              // в стандартном WebRCON логина нет; поле про запас для будущих аккаунтов
    },
    pubmap: {                  // публичная карта для игроков (отдаёт плагин WebMap.cs на своём порту)
        enabled: false,
        port: 28018,
        allow: [],             // ключи меток, которые видят посетители (как пункты меню «Показать метки»)
        cls: {}, clo: {}, keyn: []   // правила распознавания существ — их присылает страница карты, плагин использует их при фильтрации
    },
    panel: {
        syncPlugins: true,     // сама копировать плагины панели (WebMap.cs) в oxide/plugins сервера и обновлять их
        exitWhenClosed: true   // закрыли последнюю вкладку панели, а сервер Rust не запущен и ничего не выполняется — панель выключается сама
    }
};

function merge(base, extra) {
    const out = Array.isArray(base) ? base.slice() : Object.assign({}, base);
    for (const k of Object.keys(extra || {})) {
        if (extra[k] && typeof extra[k] === 'object' && !Array.isArray(extra[k]) && base[k] && typeof base[k] === 'object') out[k] = merge(base[k], extra[k]);
        else out[k] = extra[k];
    }
    return out;
}

class Config {
    // db — PanelDb: каждый раздел настроек (http, server, rcon) хранится в таблице settings отдельной строкой
    constructor(db) {
        this.db = db;
        const saved = {};
        for (const k of Object.keys(DEFAULTS)) { const v = db.getSetting(k, null); if (v && typeof v === 'object') saved[k] = v; }
        this.data = merge(DEFAULTS, saved);
        if (Object.keys(DEFAULTS).some(k => !saved[k])) this.save();
    }

    save() {
        this.db.tx(() => { for (const k of Object.keys(this.data)) this.db.setSetting(k, this.data[k]); });
    }

    update(fn) {
        fn(this.data);
        this.save();
    }
}

module.exports = { Config, DEFAULTS };
