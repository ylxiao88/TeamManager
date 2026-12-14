param(
    [switch]$InitializePublisher,
    [switch]$PublishExisting,
    [switch]$Ubuntu,
    [string]$PublishDirectory = (Join-Path ([Environment]::GetFolderPath('LocalApplicationData')) 'TeamManager/ota-publish')
)
$ErrorActionPreference = 'Stop'
$PublishDirectory = $ExecutionContext.SessionState.Path.GetUnresolvedProviderPathFromPSPath($PublishDirectory)
$repo = Split-Path -Parent $PSScriptRoot

function Publish-SignedPackage($Package) {
    cargo run --offline --quiet -p tm-desktop --example ota_release -- publish $Package $PublishDirectory
    if ($LASTEXITCODE -ne 0) {
        throw "无法将已签名的 $Package 放入 $PublishDirectory。排除问题后使用 -PublishExisting 重试。"
    }
}

Push-Location $repo
try {
    if ($InitializePublisher) {
        cargo run --offline --quiet -p tm-desktop --example ota_release -- init-publisher
        if ($LASTEXITCODE -ne 0) { throw '初始化发布密钥失败' }
    }
    $publisher = cargo run --offline --quiet -p tm-desktop --example ota_release -- public-key
    if ($LASTEXITCODE -ne 0 -or $publisher -notmatch '^[A-Z2-7]{52}$') { throw '未读取到发布公钥' }
    $originalPin = $env:TM_OTA_PUBLIC_KEY
    $originalTargetDirectory = $env:CARGO_TARGET_DIR
    $originalBuildTarget = $env:CARGO_BUILD_TARGET
    $env:TM_OTA_PUBLIC_KEY = $publisher
    $env:CARGO_TARGET_DIR = Join-Path $repo 'target'
    try {
        $hostInfo = rustc -vV
        if ($LASTEXITCODE -ne 0) { throw '无法读取 Rust 构建目标' }
        $hostTriple = ($hostInfo | Where-Object { $_ -like 'host: *' }).Substring(6)
        if ($hostTriple -notmatch '^(x86_64|aarch64|i686)-pc-windows-msvc$') { throw '请使用 Windows MSVC 原生目标构建 OTA' }
        $env:CARGO_BUILD_TARGET = $null
        $target = switch ($Matches[1]) { 'x86_64' { 'x64' } 'aarch64' { 'arm64' } 'i686' { 'x86' } }
        $config = Get-Content -Raw -Encoding UTF8 apps/desktop/src-tauri/tauri.conf.json | ConvertFrom-Json
        $version = $config.version
        if ($Ubuntu) {
            $releaseDir = Join-Path $repo "target/ota/$version-linux-amd64"
            $package = Join-Path $releaseDir 'release.tmupdate'
            if ($PublishExisting) {
                if (-not (Test-Path -LiteralPath $package -PathType Leaf)) { throw "未找到 Ubuntu 签名包：$package" }
                Publish-SignedPackage $package
                return
            }
            if (Test-Path -LiteralPath $package) { throw '该 Ubuntu 版本已签名，请为下一次发布提高版本号。' }
            $installer = Join-Path $repo "target/ubuntu/TeamManager_${version}_amd64.deb"
            if (-not (Test-Path -LiteralPath $installer -PathType Leaf)) { throw "未找到 Ubuntu 安装包：$installer" }
            [void](New-Item -ItemType Directory -Force -Path $releaseDir)
            cargo run --offline --quiet -p tm-desktop --example ota_release -- sign $installer $package
            if ($LASTEXITCODE -ne 0) { throw 'Ubuntu 安装包签名失败' }
            Write-Output $installer
            return
        }
        $releaseDir = Join-Path $repo "target/ota/$version-$target"
        $package = Join-Path $releaseDir 'release.tmupdate'
        if ($PublishExisting) {
            if (-not (Test-Path -LiteralPath $package -PathType Leaf)) { throw "未找到已签名的发布包：$package" }
            Publish-SignedPackage $package
            return
        }
        if (Test-Path -LiteralPath $package) { throw '该版本已签名。请为下一次发布提高版本号。' }
        npm.cmd --prefix apps/desktop run build
        if ($LASTEXITCODE -ne 0) { throw '前端构建失败' }
        $build = cargo build --offline --release -p tm-desktop --features custom-protocol --bin tm-desktop --message-format=json-render-diagnostics
        if ($LASTEXITCODE -ne 0) { throw '正式客户端构建失败' }
        $artifact = $build | ForEach-Object { $_ | ConvertFrom-Json } |
            Where-Object { $_.reason -eq 'compiler-artifact' -and $_.target.name -eq 'tm-desktop' -and $_.executable } |
            Select-Object -Last 1
        $nativeExe = Join-Path $repo 'target/release/tm-desktop.exe'
        if (-not $artifact -or [IO.Path]::GetFullPath($artifact.executable) -ne [IO.Path]::GetFullPath($nativeExe)) {
            throw 'OTA 发布需要使用本机默认构建目标，请移除 Cargo 的跨平台目标设置'
        }
        $bundleStarted = [DateTime]::UtcNow
        Push-Location (Join-Path $repo 'apps/desktop')
        try {
            npm.cmd run tauri -- bundle --bundles nsis --no-binary-patching --ci
            if ($LASTEXITCODE -ne 0) { throw 'NSIS 打包失败' }
        } finally { Pop-Location }
        $installer = Join-Path (Split-Path -Parent $artifact.executable) "bundle/nsis/$($config.productName)_${version}_${target}-setup.exe"
        if ((Get-Item -LiteralPath $installer).LastWriteTimeUtc -lt $bundleStarted) { throw '安装程序不是本次构建产物' }
        [void](New-Item -ItemType Directory -Force -Path $releaseDir)
        cargo run --offline --quiet -p tm-desktop --example ota_release -- sign $installer $package
        if ($LASTEXITCODE -ne 0) { throw '签名失败。每个正式版本只发布一次，请为下一次发布提高版本号。' }
        Write-Output $installer
    } finally {
        $env:TM_OTA_PUBLIC_KEY = $originalPin
        $env:CARGO_TARGET_DIR = $originalTargetDirectory
        $env:CARGO_BUILD_TARGET = $originalBuildTarget
    }
} finally { Pop-Location }
