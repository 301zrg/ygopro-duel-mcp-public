# Check a Windows 706 host before using it for MCP-created local rooms.
# Usage: .\scripts\probe-local-host.ps1 -HostPath C:\706\ygopro.exe
[CmdletBinding()]
param(
    [Parameter(Mandatory = $true)][string]$HostPath,
    [string]$ResourceDirectory,
    [string]$DeckPath
)

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

function Open-LoopbackListener([int]$Port) {
    $listener = [System.Net.Sockets.TcpListener]::new([System.Net.IPAddress]::Loopback, $Port)
    $listener.ExclusiveAddressUse = $true
    try {
        $listener.Start()
        return $listener
    } catch {
        $listener.Stop()
        throw
    }
}

function Assert-HostListener($Process, [int]$Port) {
    $rows = @(Get-NetTCPConnection -State Listen | Where-Object OwningProcess -eq $Process.Id)
    $endpoints = @($rows | ForEach-Object { '{0}:{1}' -f $_.LocalAddress, $_.LocalPort }) -join ', '
    Write-Host ('PID {0} reported {1}, listening on [{2}]' -f $Process.Id, $Port, $endpoints)
    if ($rows.Count -ne 1 -or $rows[0].LocalAddress -ne '127.0.0.1' -or $rows[0].LocalPort -ne $Port) {
        throw "Expected a single listener on 127.0.0.1:$Port for PID $($Process.Id)."
    }
}

$exe = Get-Item -LiteralPath $HostPath
if (!$ResourceDirectory) { $ResourceDirectory = $exe.DirectoryName }
$startInfo = [System.Diagnostics.ProcessStartInfo]::new()
$startInfo.FileName = $exe.FullName
$startInfo.WorkingDirectory = (Get-Item -LiteralPath $ResourceDirectory).FullName
# port 0, first banlist, OCG, match, MR2, deck checks, shuffle, LP, hand, draw, time, replay
$startInfo.Arguments = '0 0 0 1 2 F F 8000 5 1 600 0'
$startInfo.UseShellExecute = $false
$startInfo.CreateNoWindow = $true
$startInfo.RedirectStandardOutput = $true
Write-Host ('SHA256 ' + (Get-FileHash -LiteralPath $exe.FullName -Algorithm SHA256).Hash)

$guard = $null
$children = @()
$ports = @()
try {
    try {
        $guard = Open-LoopbackListener 7911
        Write-Host 'Probe is holding 127.0.0.1:7911.'
    } catch [System.Net.Sockets.SocketException] {
        $busy = @(Get-NetTCPConnection -State Listen | Where-Object {
            $_.LocalPort -eq 7911 -and $_.LocalAddress -in @('127.0.0.1', '0.0.0.0', '::')
        })
        if ($busy.Count -eq 0) { throw }
        Write-Host ('7911 already in use by PID ' + ($busy.OwningProcess -join ', '))
    }

    try {
        for ($i = 0; $i -lt 2; $i++) {
            $child = [System.Diagnostics.Process]::Start($startInfo)
            $children += $child
            $read = $child.StandardOutput.ReadLineAsync()
            if (!$read.Wait(10000)) { throw "PID $($child.Id) did not report a port in 10 seconds." }
            $port = 0
            if (![int]::TryParse($read.Result, [ref]$port) -or $port -lt 1 -or $port -gt 65535) {
                throw "Invalid startup port from PID $($child.Id): '$($read.Result)'."
            }
            if ($port -eq 7911 -or $port -in $ports) { throw "Expected a distinct dynamic port, got $port." }
            $ports += $port
            Assert-HostListener $child $port
        }
        # Recheck the first host while the second one is still listening.
        Assert-HostListener $children[0] $ports[0]
        if ($DeckPath) {
            $deck = (Get-Item -LiteralPath $DeckPath).FullName
            & node (Join-Path $PSScriptRoot 'probe-first-decision.mjs') $ports[0] $deck
            if ($LASTEXITCODE -ne 0) { throw 'First decision probe failed.' }
        }
    } finally {
        $cleanupErrors = @()
        foreach ($child in $children) {
            try {
                if (!$child.HasExited) { $child.Kill() }
                if (!$child.WaitForExit(5000)) { throw "PID $($child.Id) did not exit." }
                Write-Host ('Stopped test PID ' + $child.Id)
            } catch { $cleanupErrors += $_.Exception.Message }
            finally { $child.Dispose() }
        }
        foreach ($port in $ports) {
            try {
                $rebound = Open-LoopbackListener $port
                $rebound.Stop()
                Write-Host ('Released port ' + $port)
            } catch { $cleanupErrors += $_.Exception.Message }
        }
        if ($cleanupErrors.Count) { throw ($cleanupErrors -join [Environment]::NewLine) }
    }
} finally {
    if ($null -ne $guard) { $guard.Stop() }
}
Write-Host 'PASS: two simultaneous loopback-only hosts, dynamic ports, both released.'
