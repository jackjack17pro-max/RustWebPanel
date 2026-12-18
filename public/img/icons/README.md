# Иконки панели

Каждая иконка — файл `<имя>.svg` в этой папке. Страницы подключают её так: `ic('имя')` (см. js/common.js);
в проводнике файлов имена с префиксом `fm-` (например `fm-folder.svg`).
Иконка красится цветом текста (CSS mask), поэтому файл должен быть ОДНОЦВЕТНЫМ (любой цвет: важна только форма — непрозрачные линии/заливка на прозрачном фоне)
и квадратным (рекомендуется viewBox 24x24). Чтобы заменить иконку — положите файл с тем же именем.
Для PNG: поменяйте расширение в js/common.js (функция ic), в js проводника (WebFiles.html, fmSvg) и в css/theme-кнопке (WebPanel.html).

Общие: RPIcon (значок вкладки браузера, PNG до 256 px), arc, globe, home, broom, cal, chart, check, check3, clip, crown, dice, dl, dleft, down, dright, edit, eye, file, folder, gear, gift, hammer, inbox, left, map, metro, minus, moon, play, plug, plus, power, refresh, right, rocket, save, shield, stop, sun, term, trash, ul, users, warn, wave, x

Проводник (fm-*): app, archive, check, check3, chevr, clock, copy, cut, download, eye, eyeoff, file, filecode, filetext, folder, hash, image, info, lib, lock, newfile, newfolder, openf, paste, refresh, rename, search, server, sortdn, sortup, terminal, trash, unzip, upload, uploaddir, versions, x
