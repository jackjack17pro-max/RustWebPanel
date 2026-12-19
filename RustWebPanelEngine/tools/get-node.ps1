# Downloads a portable Node.js (zip, no installer) into the "node" folder inside RustWebPanelEngine
# and verifies its SHA-256 against the checksum list published on nodejs.org.
# Messages are in English on purpose: Windows PowerShell 5.1 reads UTF-8 files without BOM as ANSI.
param(
    [string]$Major = '24',
    [string]$Dest = ''
)

$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'   # the progress bar makes Invoke-WebRequest very slow in Windows PowerShell 5.1
[Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12

if (-not $Dest) { $Dest = Join-Path (Split-Path -Parent $PSScriptRoot) 'node' }
$base = "https://nodejs.org/dist/latest-v$Major.x"

try {
    Write-Host "Looking up the latest Node.js $Major.x ..."
    $sums = (Invoke-WebRequest -UseBasicParsing "$base/SHASUMS256.txt").Content
    $line = $sums -split "`n" | Where-Object { $_ -match 'node-v[\d\.]+-win-x64\.zip\s*$' } | Select-Object -First 1
    if (-not $line) { throw 'win-x64 zip not found in SHASUMS256.txt' }
    $parts = $line.Trim() -split '\s+'
    $hash = $parts[0].ToUpper()
    $file = $parts[1]

    $tmp = Join-Path $env:TEMP $file
    Write-Host "Downloading $file (about 30 MB) ..."
    Invoke-WebRequest -UseBasicParsing "$base/$file" -OutFile $tmp

    if ((Get-FileHash -LiteralPath $tmp -Algorithm SHA256).Hash -ne $hash) {
        Remove-Item -LiteralPath $tmp -Force
        throw 'SHA-256 mismatch: the download is corrupted'
    }

    Write-Host 'Unpacking ...'
    $ext = Join-Path $env:TEMP ('node-unpack-' + [guid]::NewGuid().ToString('N'))
    Expand-Archive -LiteralPath $tmp -DestinationPath $ext -Force
    $inner = Get-ChildItem -LiteralPath $ext -Directory | Select-Object -First 1
    if (-not $inner) { throw 'unexpected archive layout' }

    if (Test-Path -LiteralPath $Dest) { Remove-Item -LiteralPath $Dest -Recurse -Force }
    Move-Item -LiteralPath $inner.FullName -Destination $Dest
    Remove-Item -LiteralPath $tmp -Force
    Remove-Item -LiteralPath $ext -Recurse -Force

    Write-Host "Node.js is ready: $Dest"
}
catch {
    Write-Host ('ERROR: ' + $_.Exception.Message)
    exit 1
}
