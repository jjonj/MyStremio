# Copies Stremio streaming-server runtime files next to the built shell executable.
param(
    [string]$OutputDir = (Join-Path $PSScriptRoot "..\target\x86_64-pc-windows-msvc\release"),
    [string]$SourceDir = ""
)

$ErrorActionPreference = "Stop"
$ProjectRoot = Resolve-Path (Join-Path $PSScriptRoot "..")
$OutputDir = [System.IO.Path]::GetFullPath($OutputDir)

$RuntimeFiles = @(
    "stremio-runtime.exe",
    "ffmpeg.exe",
    "ffprobe.exe",
    "avcodec-58.dll",
    "avdevice-58.dll",
    "avfilter-7.dll",
    "avformat-58.dll",
    "avutil-56.dll",
    "postproc-55.dll",
    "swresample-3.dll",
    "swscale-5.dll",
    "vcruntime140.dll",
    "vcruntime140_1.dll"
)

function Resolve-RuntimeSource {
    param([string]$Preferred)

    $Candidates = @()
    if ($Preferred) {
        $Candidates += $Preferred
    }

    $Candidates += @(
        (Join-Path $env:LOCALAPPDATA "Programs\Stremio")
    )

    foreach ($Candidate in $Candidates) {
        if (-not $Candidate) { continue }
        $RuntimeExe = Join-Path $Candidate "stremio-runtime.exe"
        if (Test-Path $RuntimeExe) {
            return (Resolve-Path $Candidate).Path
        }
    }

    throw @"
Runtime source not found.

Install Stremio Desktop once, or pass -SourceDir to a folder containing:
  stremio-runtime.exe, ffmpeg.exe, ffprobe.exe, and the ffmpeg DLLs.

Default search path:
  $env:LOCALAPPDATA\Programs\Stremio
"@
}

if (-not (Test-Path $OutputDir)) {
    New-Item -ItemType Directory -Path $OutputDir -Force | Out-Null
}

$Source = Resolve-RuntimeSource -Preferred $SourceDir
Write-Host "Runtime source: $Source"
Write-Host "Output dir:     $OutputDir"

foreach ($File in $RuntimeFiles) {
    $From = Join-Path $Source $File
    if (-not (Test-Path $From)) {
        throw "Missing runtime file in source: $From"
    }
    $To = Join-Path $OutputDir $File
    # Do not overwrite identical runtime binaries; the running dev shell can
    # legitimately hold them open while the web UI is rebuilt.
    if (Test-Path $To) {
        $SourceItem = Get-Item $From
        $TargetItem = Get-Item $To
        if ($SourceItem.Length -eq $TargetItem.Length -and
            $SourceItem.LastWriteTimeUtc -eq $TargetItem.LastWriteTimeUtc) {
            continue
        }
    }
    Copy-Item -Path $From -Destination $To -Force
}

# Patched server.js from this repo (localhost baseUrl fix).
$ServerJs = Join-Path $ProjectRoot "server.js"
if (-not (Test-Path $ServerJs)) {
    throw "Missing patched server.js in project root: $ServerJs"
}
Copy-Item -Path $ServerJs -Destination (Join-Path $OutputDir "server.js") -Force

$WebUiServerJs = Join-Path $ProjectRoot "webui-server.js"
if (Test-Path $WebUiServerJs) {
    Copy-Item -Path $WebUiServerJs -Destination (Join-Path $OutputDir "webui-server.js") -Force
    Copy-Item -Path (Join-Path $ProjectRoot "server-download.js") -Destination (Join-Path $OutputDir "server-download.js") -Force
    Copy-Item -Path (Join-Path $ProjectRoot "download-cli.js") -Destination (Join-Path $OutputDir "download-cli.js") -Force
}

$WebUiDir = Join-Path $ProjectRoot "webui"
if (Test-Path $WebUiDir) {
    $WebUiOut = Join-Path $OutputDir "webui"
    if (Test-Path $WebUiOut) {
        Remove-Item $WebUiOut -Recurse -Force
    }
    New-Item -ItemType Directory -Path $WebUiOut -Force | Out-Null
    Copy-Item -Path (Join-Path $WebUiDir "*") -Destination $WebUiOut -Recurse -Force
    Write-Host "Copied local web UI to $WebUiOut"
}

# libmpv DLL: build.rs extracts/copies it to project root during cargo build.
$LibMpvCandidates = @(
    (Join-Path $ProjectRoot "libmpv-2.dll"),
    (Join-Path $Source "libmpv-2.dll")
)
$LibMpvCopied = $false
foreach ($LibMpv in $LibMpvCandidates) {
    if (Test-Path $LibMpv) {
        $LibMpvTarget = Join-Path $OutputDir "libmpv-2.dll"
        $NeedsCopy = $true
        if (Test-Path $LibMpvTarget) {
            $CandidateInfo = Get-Item $LibMpv
            $ExistingInfo = Get-Item $LibMpvTarget
            $NeedsCopy = $CandidateInfo.Length -ne $ExistingInfo.Length -or
                $CandidateInfo.LastWriteTimeUtc -ne $ExistingInfo.LastWriteTimeUtc
        }
        if ($NeedsCopy) {
            Copy-Item -Path $LibMpv -Destination $LibMpvTarget -Force
            Write-Host "Copied libmpv-2.dll from $LibMpv"
        }
        $LibMpvCopied = $true
        break
    }
}
if (-not $LibMpvCopied) {
    throw "libmpv-2.dll not found. Run 'cargo build --release' first, or copy it next to the project / Stremio runtime."
}

Write-Host "Runtime files prepared in $OutputDir"

# Prefer an explicit packaging source, but allow normal developer builds from this checkout.
$AssetSourceRoot = $env:MYSTREMIO_ASSET_SOURCE_ROOT
if (-not $AssetSourceRoot) {
    $AssetSourceRoot = Join-Path $ProjectRoot "..\..\assets-bundle"
}
if (-not (Test-Path (Join-Path $AssetSourceRoot "plugins")) -or
    -not (Test-Path (Join-Path $AssetSourceRoot "themes"))) {
    throw "Missing MyStremio assets (plugins/themes) at $AssetSourceRoot"
}
& (Join-Path $PSScriptRoot "sync-custom-assets.ps1") -ReleaseDir $OutputDir -SourceRoot $AssetSourceRoot
