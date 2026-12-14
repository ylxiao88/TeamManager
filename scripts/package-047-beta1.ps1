$ErrorActionPreference='Stop'
$root=(Resolve-Path (Join-Path $PSScriptRoot '..')).Path
$dir=Join-Path $root 'target/preview/TeamManager-0.2.47.beta1'
New-Item -ItemType Directory -Force -Path $dir | Out-Null
$exe=Join-Path $dir 'TeamManagerPreview.exe'
$src=Join-Path $root 'target/debug/tm-desktop.exe'
if(-not [Text.Encoding]::ASCII.GetString([IO.File]::ReadAllBytes($src)).Contains('0.2.47.beta1')){throw 'Test build label missing'}
Copy-Item -LiteralPath $src -Destination $exe
$files=@($exe)
foreach($role in @('Admin','Member')){
    $slot=if($role -eq 'Admin'){'A'}else{'B'}
    $file=Join-Path $dir "Start-$role.cmd"
    @"
@echo off
setlocal
set "TM_ACCEPTANCE_DIR=%~dp0profiles\$role"
set "TM_ACCEPTANCE_SLOT=$slot"
set "TM_ACCEPTANCE_STORAGE_PROFILE="
set "TM_ACCEPTANCE_NETWORK_PROFILE="
set "WEBVIEW2_USER_DATA_FOLDER=%TM_ACCEPTANCE_DIR%\webview"
set "WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS="
if not exist "%TM_ACCEPTANCE_DIR%" mkdir "%TM_ACCEPTANCE_DIR%"
start "" "%~dp0TeamManagerPreview.exe" --acceptance
"@ | Set-Content -LiteralPath $file -Encoding ascii
    $files+=$file
}
$guide=Join-Path $dir 'README.txt'
@"
TeamManager 0.2.47.beta1 · Windows x64 隔离测试版
解压到可写目录，打开 Start-Admin.cmd 创建测试工作组，再用 Start-Member.cmd 加入同机测试。
两个测试身份固定，使用本机回环地址和各自的 profiles 目录。请勿输入正式工作组邀请、密码或真实业务资料。
测试版初次打开为空白。草稿保存在各自的本机 WebView 配置中，清除配置前请先核对草稿。
双击编辑。长文本用 Ctrl+Enter 提交，Esc 取消，右键查看单元格历史。
此包没有正式 NAS 地址、发布签名或正式数据库，无法通过 OTA 安装。
"@ | Set-Content -LiteralPath $guide -Encoding utf8BOM
$files+=$guide
$zip="$dir-windows-x64.zip"
Compress-Archive -LiteralPath $files -DestinationPath $zip -Force
$archive=[IO.Compression.ZipFile]::OpenRead($zip)
try{
    if($archive.Entries.Count -ne 4){throw 'Wrong file count'}
    $stream=$archive.GetEntry('TeamManagerPreview.exe').Open()
    try{if((Get-FileHash -InputStream $stream).Hash -ne (Get-FileHash $src).Hash){throw 'Hash mismatch'}}finally{$stream.Dispose()}
}finally{$archive.Dispose()}
Get-FileHash -LiteralPath $exe,$zip | Format-List Path,Hash
