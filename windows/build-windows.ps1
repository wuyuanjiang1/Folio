# Run from a Windows x64 Developer PowerShell with MSVC, Windows SDK, Go, Rust and NSIS.
[CmdletBinding()]
param([switch] $Offline, [switch] $WithoutWinFsp)
$ErrorActionPreference = 'Stop'
if ($env:OS -ne 'Windows_NT' -or -not [Environment]::Is64BitProcess) {
    throw 'Use a 64-bit Windows developer shell.'
}
$projectRoot = $PSScriptRoot
$version = (Get-Content -Raw -LiteralPath (Join-Path $projectRoot 'host\tauri.conf.json') | ConvertFrom-Json).version
if ($version -notmatch '^\d+\.\d+\.\d+$') { throw "Invalid release version: $version" }
$installer = "Folio-Setup-$version-x64.exe"
$goOptions = @()
$cargoOptions = @()
$nsisOptions = @()
$payload = Join-Path $projectRoot 'payload'
if ($WithoutWinFsp) {
    $payload = Join-Path $projectRoot 'build\without-winfsp\payload'
    $installer = "Folio-Setup-$version-x64-NoWinFsp.exe"
    $goOptions = @('-tags=without_winfsp')
    $cargoOptions = @('--features','without-winfsp')
    $nsisOptions = @('/DWITHOUT_WINFSP')
}
$settings = 'GOOS','GOARCH','CGO_ENABLED','GOFLAGS','GOPROXY','CARGO_NET_OFFLINE','CARGO_TARGET_DIR','CARGO_ENCODED_RUSTFLAGS'
$initial = @{}
foreach ($var in $settings) {
    $initial[$var] = [Environment]::GetEnvironmentVariable($var, 'Process')
}
function Invoke-IsletBuildTool {
    param([string] $Tool, [string[]] $Parameters)
    & $Tool @Parameters
    if ($LASTEXITCODE -ne 0) { throw "$Tool failed with exit code $LASTEXITCODE" }
}
foreach ($tool in @('go','cargo','makensis')) {
    Get-Command $tool -CommandType Application -ErrorAction Stop | Out-Null
}
Push-Location -LiteralPath $projectRoot
try {
    $env:GOOS = 'windows'
    $env:GOARCH = 'amd64'
    $env:CGO_ENABLED = '0'
    $env:GOFLAGS = '-mod=readonly'
    if ($Offline) {
        $env:GOPROXY = 'off'
        $env:CARGO_NET_OFFLINE = 'true'
    }
    if (-not $env:CARGO_TARGET_DIR) {
        $env:CARGO_TARGET_DIR = Join-Path $projectRoot 'build\target'
    } else {
        $env:CARGO_TARGET_DIR = [IO.Path]::GetFullPath($env:CARGO_TARGET_DIR)
    }
    if (-not $env:CARGO_ENCODED_RUSTFLAGS) {
        $remaps = @()
        if ($env:USERPROFILE) { $remaps += "--remap-path-prefix=$env:USERPROFILE=/home/builder" }
        if ($env:CARGO_HOME) { $remaps += "--remap-path-prefix=$env:CARGO_HOME=/build/cargo" }
        $remaps += "--remap-path-prefix=$projectRoot=/build/islet-pc"
        $env:CARGO_ENCODED_RUSTFLAGS = $remaps -join [char]31
    }
    New-Item -ItemType Directory -Path (Join-Path $payload 'licenses') -Force | Out-Null
    Copy-Item -LiteralPath 'LICENSE' -Destination (Join-Path $payload 'licenses\LICENSE.txt') -Force
    Copy-Item -LiteralPath 'NOTICE.md' -Destination (Join-Path $payload 'licenses\NOTICE.md') -Force
    Copy-Item -LiteralPath 'THIRD_PARTY_NOTICES.txt' -Destination (Join-Path $payload 'licenses\THIRD_PARTY_NOTICES.txt') -Force

    Set-Location -LiteralPath (Join-Path $projectRoot 'storage')
    Invoke-IsletBuildTool 'go' (@('vet') + $goOptions + @('./...'))
    Invoke-IsletBuildTool 'go' (@('test','-count=1') + $goOptions + @('./...'))
    $worker = Join-Path $payload 'islet-storage.exe'
    Invoke-IsletBuildTool 'go' (@('build') + $goOptions + @('-mod=readonly','-buildvcs=false','-trimpath','-ldflags','-s -w -H=windowsgui','-o',$worker,'./cmd/islet-storage'))
    if ($WithoutWinFsp) {
        $metadata = & go version -m $worker
        if ($LASTEXITCODE -ne 0 -or -not ($metadata -match 'without_winfsp') -or ($metadata -match 'github\.com/winfsp/')) {
            throw 'Unexpected dependencies in the build without WinFsp.'
        }
    }

    Set-Location -LiteralPath (Join-Path $projectRoot 'host')
    Invoke-IsletBuildTool 'cargo' (@('test','--locked','--release') + $cargoOptions)
    Invoke-IsletBuildTool 'cargo' (@('build','--locked','--release') + $cargoOptions)
    $desktopExe = Join-Path $payload 'islet-desktop.exe'
    Copy-Item -LiteralPath (Join-Path $env:CARGO_TARGET_DIR 'release\islet-desktop.exe') -Destination $desktopExe -Force

    # Verify Windows version resources on the host executable before packaging.
    # Tauri writes FileVersion string as 1.5.0 while NSIS writes 1.5.0.0.
    $versionInfo = (Get-Item -LiteralPath $desktopExe).VersionInfo
    if ($versionInfo.ProductName -ne 'Folio 书匣' -or $versionInfo.ProductVersion -ne $version -or ($versionInfo.FileVersion -ne $version -and $versionInfo.FileVersion -ne "$version.0")) {
        throw "Host version resources do not match Folio 书匣 $version : $($versionInfo | Out-String)"
    }

    Set-Location -LiteralPath $projectRoot
    Invoke-IsletBuildTool 'makensis' (@('/V2','/WX') + $nsisOptions + @('installer.nsi'))
    $installerInfo = (Get-Item -LiteralPath $installer).VersionInfo
    if ($installerInfo.ProductName -ne 'Folio 书匣' -or $installerInfo.ProductVersion -ne $version -or $installerInfo.FileVersion -ne "$version.0" -or $installerInfo.LegalCopyright -ne 'IsletDrive contributors') {
        throw "Installer version resources do not match Folio 书匣 $version : $($installerInfo | Out-String)"
    }
    Get-FileHash -Algorithm SHA256 -LiteralPath $installer
} finally {
    Pop-Location
    foreach ($var in $settings) {
        [Environment]::SetEnvironmentVariable($var, $initial[$var], 'Process')
    }
}
