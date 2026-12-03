param(
    [Parameter(Mandatory = $true)][string]$OutputDirectory
)

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

function Get-Sha256([string]$Path) {
    $algorithm = [Security.Cryptography.SHA256]::Create()
    $stream = [IO.File]::OpenRead($Path)
    try {
        return [BitConverter]::ToString($algorithm.ComputeHash($stream)).Replace('-', '').ToLowerInvariant()
    } finally {
        $stream.Dispose()
        $algorithm.Dispose()
    }
}

$root = Split-Path -Parent $PSScriptRoot
$manifest = Get-Content -LiteralPath (Join-Path $root 'package.json') -Raw | ConvertFrom-Json
$nodeRelease = 'node-v24.15.0-win-x64'
$nodeArchiveSha = 'cc5149eabd53779ce1e7bdc5401643622d0c7e6800ade18928a767e940bb0e62'
$releaseName = "ygopro-duel-mcp-$($manifest.version)-win-x64"
$output = [IO.Path]::GetFullPath($OutputDirectory)
$stage = Join-Path $output $releaseName
$zip = "$stage.zip"
$nodeArchive = Join-Path $output "$nodeRelease.zip"
if ((Test-Path -LiteralPath $stage) -or (Test-Path -LiteralPath $zip)) {
    throw 'Choose an output directory without an existing build of this version.'
}

New-Item -ItemType Directory -Path $stage -Force | Out-Null
if (!(Test-Path -LiteralPath $nodeArchive)) {
    curl.exe --fail --location --silent --show-error --max-time 180 --output $nodeArchive "https://nodejs.org/dist/v24.15.0/$nodeRelease.zip"
    if ($LASTEXITCODE) { throw 'Node.js download failed.' }
}
if ((Get-Sha256 $nodeArchive) -ne $nodeArchiveSha) {
    throw "Node.js archive hash did not match. Check $nodeArchive before building again."
}

Add-Type -AssemblyName System.IO.Compression.FileSystem
$nodeZip = [IO.Compression.ZipFile]::OpenRead($nodeArchive)
try {
    [IO.Compression.ZipFileExtensions]::ExtractToFile($nodeZip.GetEntry("$nodeRelease/node.exe"), (Join-Path $stage 'node.exe'))
    [IO.Compression.ZipFileExtensions]::ExtractToFile($nodeZip.GetEntry("$nodeRelease/LICENSE"), (Join-Path $stage 'LICENSE-Node.js.txt'))
} finally {
    $nodeZip.Dispose()
}

Push-Location -LiteralPath $root
try {
    npm.cmd run build
    if ($LASTEXITCODE) { throw 'Build failed. Run npm ci first.' }
    foreach ($entry in @('package.json', 'package-lock.json', 'README.md', 'LICENSE', 'data')) {
        Copy-Item -LiteralPath (Join-Path $root $entry) -Destination $stage -Recurse
    }
    New-Item -ItemType Directory -Path (Join-Path $stage 'dist'), (Join-Path $stage 'docs') | Out-Null
    Copy-Item -LiteralPath (Join-Path $root 'dist/src') -Destination (Join-Path $stage 'dist') -Recurse
    foreach ($entry in @('compatibility.md', 'observation.md')) {
        Copy-Item -LiteralPath (Join-Path $root "docs/$entry") -Destination (Join-Path $stage 'docs')
    }
    foreach ($entry in @('mcp-config.mjs', 'generate-mcp-config.cmd')) {
        Copy-Item -LiteralPath (Join-Path $PSScriptRoot "windows/$entry") -Destination $stage
    }
    npm.cmd ci --prefix $stage --omit=dev --ignore-scripts --no-audit --no-fund
    if ($LASTEXITCODE) { throw 'Production dependency install failed.' }
} finally {
    Pop-Location
}

[IO.Compression.ZipFile]::CreateFromDirectory($stage, $zip, [IO.Compression.CompressionLevel]::Optimal, $true)
Write-Output ((Get-Sha256 $zip) + '  ' + $zip)
