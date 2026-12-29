@echo off
chcp 65001 >nul
setlocal
cd /d "%~dp0RustWebPanelEngine"

rem Checks translation files (public\locales\*.json) against RU.json and lists missing keys.
rem Usage: double-click, then type a language code (BE, EN, FR...) or just press Enter to check all languages.
rem Also works from a console:  Check-Locales.bat BE

set "NODE=%~dp0RustWebPanelEngine\node\node.exe"
if exist "%NODE%" goto run
where node >nul 2>nul
if errorlevel 1 goto nonode
set "NODE=node"

:run
set "LANGCODE=%~1"
if not "%LANGCODE%"=="" goto check
set /p "LANGCODE=Language code (BE, EN, FR, IT, PT...) or Enter for all: "

:check
echo.
"%NODE%" tools\check-locales.js %LANGCODE%
echo.
pause
exit /b 0

:nonode
echo Node.js was not found. Start the panel once with Start-Panel.bat (it downloads a portable Node.js), then run this file again.
pause
exit /b 1
