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

rem ---- Check the panel files on GitHub (first install, repair, update). Skip with --no-update. ----
set "SELF=%~f0"
echo "%ARGS%" | find /i "--no-update" >nul && goto syncdone
if exist "%~dp0.git" goto syncdone
powershell -NoProfile -ExecutionPolicy Bypass -Command "$s=[IO.File]::ReadAllText($env:SELF);Invoke-Expression $s.Substring($s.IndexOf('#PS'+'-BEGIN'))"
if errorlevel 2 goto syncfail
:syncdone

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
if exist "%~dp0Start-Panel.bat.new" goto selfswap
exit /b 0

:selfswap
rem A newer Start-Panel.bat was downloaded: replace this file after the batch context is released.
(goto) 2>nul & move /y "%~dp0Start-Panel.bat.new" "%~f0" >nul & exit /b 0

:syncfail
echo.
echo Could not download the panel files from GitHub and some of them are missing.
echo Check the internet connection and run Start-Panel.bat again.
echo Or download the whole archive: https://github.com/jackjack17pro-max/RustWebPanel
pause
exit /b 1

:failed
echo.
echo The panel did not start. Details are above; the full log is in data\panel.log
pause
exit /b 1

#PS-BEGIN
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
[Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12
$Repo = 'jackjack17pro-max/RustWebPanel'
$Branch = 'main'
$UA = 'rust-webpanel-updater'
$Root = Split-Path -Parent $env:SELF
$Core = @('RustWebPanelEngine\server.js', 'RustWebPanelEngine\launcher.js', 'RustWebPanelEngine\lib\db.js', 'RustWebPanelEngine\tools\get-node.ps1')

function Test-Core { foreach ($f in $Core) { if (-not (Test-Path -LiteralPath (Join-Path $Root $f))) { return $false } }; return $true }
function Fail-Or-Go($msg) {
    Write-Host $msg
    if (Test-Core) { exit 0 } else { exit 2 }
}
# git blob hash: sha1("blob <size>\0" + content) - the same value GitHub reports for every file
function Get-GitHash([byte[]]$b) {
    $h = [Text.Encoding]::ASCII.GetBytes('blob ' + $b.Length + [char]0)
    $all = New-Object byte[] ($h.Length + $b.Length)
    [Array]::Copy($h, 0, $all, 0, $h.Length)
    [Array]::Copy($b, 0, $all, $h.Length, $b.Length)
    $sha = [Security.Cryptography.SHA1]::Create()
    return ([BitConverter]::ToString($sha.ComputeHash($all))).Replace('-', '').ToLower()
}
function To-Crlf([byte[]]$b) {
    if ($b -contains 13) { return $b }
    $t = [Text.Encoding]::UTF8.GetString($b).Replace("`n", "`r`n")
    return ,([Text.Encoding]::UTF8.GetBytes($t))
}
function To-Lf([byte[]]$b) {
    $t = [Text.Encoding]::UTF8.GetString($b).Replace("`r`n", "`n")
    return ,([Text.Encoding]::UTF8.GetBytes($t))
}

# 1. list of files in the repository (one request)
$tree = $null
try {
    $r = Invoke-RestMethod -UseBasicParsing -UserAgent $UA -TimeoutSec 20 -Uri ('https://api.github.com/repos/' + $Repo + '/git/trees/' + $Branch + '?recursive=1')
    $tree = $r.tree
} catch { }

if (-not $tree) {
    if (Test-Core) { Write-Host 'GitHub is not reachable - starting without the update check.'; exit 0 }
    # fallback for the very first install: one archive instead of many requests
    try {
        Write-Host 'Downloading the panel from GitHub (archive) ...'
        $zip = Join-Path $env:TEMP 'rwp-main.zip'
        $ex = Join-Path $env:TEMP ('rwp-zip-' + [guid]::NewGuid().ToString('N'))
        Invoke-WebRequest -UseBasicParsing -UserAgent $UA -Uri ('https://codeload.github.com/' + $Repo + '/zip/refs/heads/' + $Branch) -OutFile $zip
        Expand-Archive -LiteralPath $zip -DestinationPath $ex -Force
        $inner = Get-ChildItem -LiteralPath $ex -Directory | Select-Object -First 1
        foreach ($f in Get-ChildItem -LiteralPath $inner.FullName -Recurse -File) {
            $rel = $f.FullName.Substring($inner.FullName.Length + 1)
            if (-not $rel.StartsWith('RustWebPanelEngine\')) { continue }
            $dst = Join-Path $Root $rel
            if (Test-Path -LiteralPath $dst) { continue }
            New-Item -ItemType Directory -Force -Path (Split-Path -Parent $dst) | Out-Null
            Copy-Item -LiteralPath $f.FullName -Destination $dst
        }
        Remove-Item -LiteralPath $zip, $ex -Recurse -Force -ErrorAction SilentlyContinue
    } catch { Write-Host ('Download failed: ' + $_.Exception.Message) }
    if (Test-Core) { exit 0 } else { exit 2 }
}

# 2. what has to be downloaded: missing files and files that differ from GitHub
#    data\ and backups\ are the user's own: only MISSING files are downloaded there (first install), never replaced.
#    Exception: data\icons\ holds no user data - it is updated like the program files.
$plan = New-Object System.Collections.ArrayList
foreach ($e in $tree) {
    if ($e.type -ne 'blob') { continue }
    $p = [string]$e.path
    if ($p -like '*.bak') { continue }
    if (-not ($p -eq 'Start-Panel.bat' -or $p.StartsWith('RustWebPanelEngine/'))) { continue }
    $local = Join-Path $Root ($p.Replace('/', '\'))
    $own = ($p.StartsWith('RustWebPanelEngine/data/') -and -not $p.StartsWith('RustWebPanelEngine/data/icons/')) -or $p.StartsWith('RustWebPanelEngine/backups/')
    $exists = Test-Path -LiteralPath $local
    if ($exists) {
        if ($own) { continue }
        $b = [IO.File]::ReadAllBytes($local)
        if ((Get-GitHash $b) -eq $e.sha) { continue }
        if ($p -eq 'Start-Panel.bat' -and (Get-GitHash (To-Lf $b)) -eq $e.sha) { continue }   # same file with Windows line endings
    }
    [void]$plan.Add([pscustomobject]@{ Path = $p; Local = $local; Exists = $exists })
}
if ($plan.Count -eq 0) { exit 0 }

# 3. download everything into a temporary folder first; the panel files are touched only if ALL downloads succeeded
$first = -not (Test-Core)
if ($first) { Write-Host ('First start: downloading the panel from GitHub (' + $plan.Count + ' files) ...') }
else { Write-Host ('Updating the panel from GitHub (' + $plan.Count + ' files) ...') }
$stage = Join-Path $env:TEMP ('rwp-upd-' + [guid]::NewGuid().ToString('N'))
New-Item -ItemType Directory -Force -Path $stage | Out-Null
$wc = New-Object Net.WebClient
$wc.Headers.Add('User-Agent', $UA)
$base = 'https://raw.githubusercontent.com/' + $Repo + '/' + $Branch + '/'
$i = 0
foreach ($it in $plan) {
    $i++
    $tmp = Join-Path $stage ([string]$i)
    $ok = $false
    for ($try = 1; $try -le 3 -and -not $ok; $try++) {
        try { $wc.DownloadFile($base + (($it.Path -split '/' | ForEach-Object { [Uri]::EscapeDataString($_) }) -join '/'), $tmp); $ok = $true }
        catch { Start-Sleep -Milliseconds (300 * $try) }
    }
    if (-not $ok) {
        Remove-Item -LiteralPath $stage -Recurse -Force -ErrorAction SilentlyContinue
        Fail-Or-Go ('Could not download ' + $it.Path + ' - nothing was changed.')
    }
    if ($i % 25 -eq 0 -or $i -eq $plan.Count) { Write-Host ('  ' + $i + ' / ' + $plan.Count) }
}

# 4. replace: old versions of changed files are saved to data\update-backup\<time>\ (the last 5 sets are kept)
try {
    $bk = Join-Path $Root ('RustWebPanelEngine\data\update-backup\' + (Get-Date -Format 'yyyyMMdd-HHmmss'))
    $i = 0
    foreach ($it in $plan) {
        $i++
        $tmp = Join-Path $stage ([string]$i)
        if ($it.Path -eq 'Start-Panel.bat') {
            [IO.File]::WriteAllBytes((Join-Path $Root 'Start-Panel.bat.new'), (To-Crlf ([IO.File]::ReadAllBytes($tmp))))
            continue
        }
        if ($it.Exists) {
            $b = Join-Path $bk ($it.Path.Replace('/', '\'))
            New-Item -ItemType Directory -Force -Path (Split-Path -Parent $b) | Out-Null
            Copy-Item -LiteralPath $it.Local -Destination $b -Force
        }
        New-Item -ItemType Directory -Force -Path (Split-Path -Parent $it.Local) | Out-Null
        Move-Item -LiteralPath $tmp -Destination $it.Local -Force
    }
    $sets = Get-ChildItem -LiteralPath (Join-Path $Root 'RustWebPanelEngine\data\update-backup') -Directory -ErrorAction SilentlyContinue | Sort-Object Name -Descending
    if ($sets.Count -gt 5) { $sets | Select-Object -Skip 5 | ForEach-Object { Remove-Item -LiteralPath $_.FullName -Recurse -Force -ErrorAction SilentlyContinue } }
} catch {
    Remove-Item -LiteralPath $stage -Recurse -Force -ErrorAction SilentlyContinue
    Fail-Or-Go ('Could not write the downloaded files: ' + $_.Exception.Message)
}
Remove-Item -LiteralPath $stage -Recurse -Force -ErrorAction SilentlyContinue
Write-Host 'Panel files are up to date.'
exit 0
