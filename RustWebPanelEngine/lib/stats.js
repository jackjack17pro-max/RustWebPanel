'use strict';
// Нагрузка процесса сервера: CPU (в % от всех ядер, как в диспетчере задач), память (закрытый рабочий набор, как в диспетчере), чтение/запись.
//  - Windows: постоянно работающий PowerShell раз в 2 секунды печатает счётчики процесса.
//    Чтение/запись берутся из Win32_Process (ReadTransferCount/WriteTransferCount) — это файловый ввод-вывод
//    процесса (включая вывод в консоль), а не чистая нагрузка на диск.
//  - Linux: /proc (нужен для проверки панели вне Windows).
// Сеть процесса в Windows просто так не получить — её панель берёт из RCON (serverinfo).
const fs = require('fs');
const os = require('os');
const cp = require('child_process');
const readline = require('readline');
const EventEmitter = require('events');
const { isWin, log } = require('./util');
const { tr } = require('./i18n');

const INTERVAL_MS = 2000;
const NCPU = Math.max(1, os.cpus().length);

const PS_SCRIPT = (pid) => `
$ErrorActionPreference = 'Stop'
$id = ${pid | 0}
while ($true) {
  try {
    $p = [System.Diagnostics.Process]::GetProcessById($id)
    $w = Get-CimInstance Win32_Process -Filter "ProcessId=$id" -Property ReadTransferCount,WriteTransferCount
    # память, как в диспетчере задач (столбец «Память»): закрытый рабочий набор; если счётчик недоступен — обычный рабочий набор
    $mem = $p.WorkingSet64
    try {
      $pm = Get-CimInstance Win32_PerfFormattedData_PerfProc_Process -Filter "IDProcess=$id" -Property WorkingSetPrivate
      if ($pm -and $pm.WorkingSetPrivate) { $mem = [int64]$pm.WorkingSetPrivate }
    } catch { }
    $o = @{ t = [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds(); cpu = $p.TotalProcessorTime.TotalSeconds; mem = $mem; r = [int64]$w.ReadTransferCount; w = [int64]$w.WriteTransferCount }
    $p.Dispose()
    [Console]::Out.WriteLine(($o | ConvertTo-Json -Compress))
    [Console]::Out.Flush()
  } catch { exit 0 }
  Start-Sleep -Milliseconds ${INTERVAL_MS}
}
`;

class Sampler extends EventEmitter {
    constructor() {
        super();
        this.pid = null;
        this.prev = null;
        this.timer = null;
        this.ps = null;
    }

    attach(pid) {
        this.detach(true);
        this.pid = pid;
        this.prev = null;
        if (isWin) this._startPs(pid);
        else { this._linux(); this.timer = setInterval(() => this._linux(), INTERVAL_MS); }
    }

    detach(silent) {
        clearInterval(this.timer);
        this.timer = null;
        if (this.ps) { try { this.ps.kill(); } catch (e) {} this.ps = null; }
        const had = this.pid;
        this.pid = null;
        this.prev = null;
        if (had && !silent) this.emit('stats', null);
    }

    _push(s) {
        const p = this.prev;
        this.prev = s;
        const out = { mem: s.mem, diskRTotal: s.r, diskWTotal: s.w, cpu: null, diskR: null, diskW: null };
        if (p) {
            const dt = (s.t - p.t) / 1000;
            if (dt > 0) {
                out.cpu = Math.min(100, Math.max(0, (s.cpu - p.cpu) / dt / NCPU * 100));
                out.diskR = Math.max(0, (s.r - p.r) / dt);
                out.diskW = Math.max(0, (s.w - p.w) / dt);
            }
        }
        this.emit('stats', out);
    }

    _startPs(pid) {
        const enc = Buffer.from(PS_SCRIPT(pid), 'utf16le').toString('base64');
        let ps;
        try {
            ps = cp.spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', enc],
                { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
        } catch (e) { log(tr('core_server.stats.psStart', { msg: e.message })); return; }
        this.ps = ps;
        ps.on('error', (e) => log(tr('core_server.stats.psMissing', { msg: e.message })));
        readline.createInterface({ input: ps.stdout }).on('line', (line) => {
            try {
                const o = JSON.parse(line);
                this._push({ t: o.t, cpu: o.cpu, mem: o.mem, r: o.r, w: o.w });
            } catch (e) { /* не JSON — пропускаем */ }
        });
        let err = '';
        ps.stderr.on('data', (d) => { if (err.length < 2000) err += d; });
        ps.on('close', (code) => {
            if (this.ps === ps) this.ps = null;
            if (err.trim()) log(tr('core_server.stats.psErr', { msg: err.trim().slice(0, 500) }));
        });
    }

    _linux() {
        const pid = this.pid;
        if (!pid) return;
        try {
            const st = fs.readFileSync('/proc/' + pid + '/stat', 'utf8');
            const f = st.slice(st.lastIndexOf(')') + 2).split(' ');
            const cpu = (parseInt(f[11], 10) + parseInt(f[12], 10)) / 100; // utime + stime, 100 тиков в секунду
            const mem = parseInt(fs.readFileSync('/proc/' + pid + '/statm', 'utf8').split(' ')[1], 10) * 4096;
            let r = 0, w = 0;
            try {
                const io = fs.readFileSync('/proc/' + pid + '/io', 'utf8');
                r = parseInt(/read_bytes:\s*(\d+)/.exec(io)[1], 10);
                w = parseInt(/^write_bytes:\s*(\d+)/m.exec(io)[1], 10);
            } catch (e) { /* нет прав на io */ }
            this._push({ t: Date.now(), cpu, mem, r, w });
        } catch (e) { /* процесс уже завершился */ }
    }
}

module.exports = { Sampler };
