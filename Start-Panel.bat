@echo off
setlocal
chcp 65001 >nul
title Rust WebPanel
cd /d "%~dp0"

rem Start-Panel.bat only LAUNCHES the panel: it finds Node.js (downloads a portable copy if there is none),
rem starts the panel in the background without a window, opens the panel page in the browser and closes itself.
rem The panel and the Rust server keep running after this window is gone.
rem To stop the panel use the shutdown button inside the panel. Panel log: data\panel.log

rem Administrator rights are needed to open the public map port in Windows Firewall (and for the autostart task).
rem Start-Panel.bat asks for them itself (UAC prompt). To start WITHOUT administrator rights run:  Start-Panel.bat --no-admin
set "ARGS=%*"
echo "%ARGS%" | find /i "--no-admin" >nul && goto adminok
fltmc >nul 2>&1
if not errorlevel 1 goto adminok
echo Requesting administrator rights...
set "SELF=%~f0"
set "SELF=%SELF:'=''%"
if defined ARGS set "ARGS=%ARGS:'=''%"
if "%ARGS%"=="" goto elev0
powershell -NoProfile -ExecutionPolicy Bypass -Command "Start-Process -FilePath '%SELF%' -ArgumentList '%ARGS%' -Verb RunAs" >nul 2>nul
if errorlevel 1 goto adminfail
exit /b 0
:elev0
powershell -NoProfile -ExecutionPolicy Bypass -Command "Start-Process -FilePath '%SELF%' -Verb RunAs" >nul 2>nul
if errorlevel 1 goto adminfail
exit /b 0
:adminfail
echo Administrator rights were not granted - starting without them.
echo The panel works, but cannot open the public map port in Windows Firewall by itself.
:adminok

rem Portable Node.js lives in the "RustWebPanelEngine\node" folder (no installation needed).
set "NODE=%~dp0RustWebPanelEngine\node\node.exe"
if exist "%NODE%" goto launch

rem No portable copy: use Node.js installed in the system, but only if it is version 22.13 or newer (the built-in SQLite module is needed).
where node >nul 2>nul
if errorlevel 1 goto download
node -e "var v=process.versions.node.split('.').map(Number);process.exit(v[0]>22||(v[0]===22&&v[1]>=13)?0:1)" >nul 2>nul
if errorlevel 1 goto download
set "NODE=node"
goto launch

:download
echo Node.js was not found. Downloading a portable copy from nodejs.org - no installation, about 30 MB...
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0RustWebPanelEngine\tools\get-node.ps1"
if errorlevel 1 goto nonode
if not exist "%~dp0RustWebPanelEngine\node\node.exe" goto nonode
set "NODE=%~dp0RustWebPanelEngine\node\node.exe"
goto launch

:nonode
echo.
echo Could not get Node.js automatically.
echo Download the "Windows Binary (.zip)" from https://nodejs.org/en/download
echo Unpack the folder from inside the archive so that this file exists:
echo     %~dp0RustWebPanelEngine\node\node.exe
echo Then run Start-Panel.bat again.
pause
exit /b 1

:launch
echo Starting Rust WebPanel...
"%NODE%" "%~dp0RustWebPanelEngine\launcher.js" %*
if errorlevel 1 goto failed
exit /b 0

:failed
echo.
echo The panel did not start. Details are above; the full log is in data\panel.log
pause
exit /b 1
