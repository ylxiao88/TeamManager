param(
    [Parameter(Mandatory)][string]$PreviousBinary,
    [Parameter(Mandatory)][string]$PreviousTemplate,
    [Parameter(Mandatory)][string]$PreviousProfile,
    [Parameter(Mandatory)][ValidateSet('preferences','typed-data')][string]$Scenario
)
$ErrorActionPreference = 'Stop'
$repo = Split-Path -Parent $PSScriptRoot
$runs = (Resolve-Path -LiteralPath (Join-Path $repo 'docs/verification/runs')).Path
$baseline = (Resolve-Path -LiteralPath $PreviousProfile).Path
if (-not $baseline.StartsWith($runs + '\', [StringComparison]::OrdinalIgnoreCase) -or (Split-Path -Leaf $baseline) -ne 'A') {
    throw 'PreviousProfile must be a completed acceptance profile under docs/verification/runs'
}
$previous = (Resolve-Path -LiteralPath $PreviousBinary).Path
$previousTemplateRoot = (Resolve-Path -LiteralPath $PreviousTemplate).Path
$current = Join-Path $repo 'target/release/tm-desktop.exe'
$currentTemplateRoot = Join-Path $repo 'target/release/nsis/x64'
$compiler = Join-Path $env:LOCALAPPDATA 'tauri/NSIS/makensis.exe'
$id = [Guid]::NewGuid().ToString('N')
$identity = "TeamManager-WorkspaceUpgrade-$id"
$base = Join-Path $runs "workspace-upgrade-$Scenario-$id"
$profile = Join-Path $base 'A'
$install = Join-Path $profile 'install-fixture'
$destination = Join-Path $install 'data'
$oldLocalStorage = Join-Path $baseline 'webview/EBWebView/Default/Local Storage'
$newLocalStorage = Join-Path $profile 'webview/EBWebView/Default/Local Storage'
$productKey = "Software\team\$identity"
$uninstallKey = "Software\Microsoft\Windows\CurrentVersion\Uninstall\$identity"
$reg = [Microsoft.Win32.RegistryKey]::OpenBaseKey('CurrentUser', 'Registry64')

function Require($condition, [string]$description) { if (-not $condition) { throw $description } }
function Hash($file) { (Get-FileHash -LiteralPath $file -Algorithm SHA256).Hash }
function Value([string]$key, [string]$name) {
    $handle = $reg.OpenSubKey($key)
    try { if ($handle) { return $handle.GetValue($name) } }
    finally { if ($handle) { $handle.Dispose() } }
}
function StorageHashes([string]$directory) {
    return @(Get-ChildItem -LiteralPath $directory -File -Recurse | Sort-Object FullName | ForEach-Object {
        $_.FullName.Substring($directory.Length) + '=' + (Hash $_.FullName)
    })
}

function Build-Fixture([string]$template, [string]$exe, [string]$family) {
    $directory = Join-Path $base $family
    [void](New-Item -ItemType Directory -Path $directory)
    $script = Join-Path $directory 'fixture.nsi'
    $output = Join-Path $directory 'fixture.exe'
    $source = Get-Content -Raw -Encoding utf8 -LiteralPath (Join-Path $template 'installer.nsi')
    $fields = @{
        PRODUCTNAME = $identity
        INSTALLIDENTITY = $identity
        BUNDLEID = "com.team.manager.workspaceupgrade.$id"
        OUTFILE = $output
        MAINBINARYSRCPATH = $exe
        INSTALLWEBVIEW2MODE = ''
    }
    foreach ($field in $fields.Keys) {
        $pattern = '(?m)^!define ' + $field + ' "[^"\r\n]*"\r?$'
        Require ([regex]::Matches($source, $pattern).Count -eq 1) "Installer definition must match exactly once: $field"
        $line = '!define ' + $field + ' "' + $fields[$field] + '"'
        $source = [regex]::Replace($source, $pattern, [System.Text.RegularExpressions.MatchEvaluator]{param($m) $line})
    }
    Require ($source.Contains('Call ReplaceMainBinary') -and $source.Contains('Call UseExistingInstallation')) 'Unexpected upgrade template'
    [IO.File]::WriteAllText($script, $source, [Text.UTF8Encoding]::new($true))
    foreach ($include in @('FileAssociation.nsh', 'utils.nsh')) {
        Copy-Item -LiteralPath (Join-Path $template $include) -Destination (Join-Path $directory $include)
    }
    & $compiler /V2 $script *> (Join-Path $directory 'build.log')
    Require ($LASTEXITCODE -eq 0) "Isolated installer compilation failed: $directory"
    return $output
}

function Invoke-Fixture([string]$fixture, [string]$options) {
    $process = Start-Process -FilePath $fixture -ArgumentList $options -WindowStyle Hidden -PassThru
    try {
        if (-not $process.WaitForExit(45000)) { $process.Kill(); throw 'Isolated installer timed out' }
        Require ($process.ExitCode -eq 0) "Isolated installer failed with code $($process.ExitCode)"
    } finally { $process.Dispose() }
}

try {
    Require ($id -match '^[0-9a-f]{32}$') 'Unsafe fixture identity'
    Require ($null -eq (Value $productKey '') -and $null -eq (Value $uninstallKey 'DisplayVersion')) 'Fixture registry identity is already in use'
    Require ((Get-Item -LiteralPath $previous).VersionInfo.FileVersion -eq '0.2.30') 'Expected the 0.2.30 payload'
    $currentVersion = (Get-Item -LiteralPath $current).VersionInfo.FileVersion
    Require ([Version]$currentVersion -gt [Version]'0.2.30') 'A newer release payload is required'
    $wal = Join-Path $baseline 'teammanager.db-wal'
    Require (-not (Test-Path -LiteralPath $wal) -or (Get-Item -LiteralPath $wal).Length -eq 0) 'Baseline is not checkpointed'
    [void](New-Item -ItemType Directory -Path $profile -Force)
    $oldFixture = Build-Fixture $previousTemplateRoot $previous 'previous'
    $newFixture = Build-Fixture $currentTemplateRoot $current 'current'
    Invoke-Fixture $oldFixture "/S /NS /D=$install"
    $exe = Join-Path $install 'tm-desktop.exe'
    Require ((Hash $exe) -eq (Hash $previous)) 'Fresh fixture did not install the 0.2.30 payload'
    Require ((Value $uninstallKey 'DisplayVersion') -eq '0.2.30') 'The fixture is not registered as 0.2.30'

    [void](New-Item -ItemType Directory -Path $destination,(Split-Path -Parent $newLocalStorage) -Force)
    $database = Join-Path $destination 'teammanager.db'
    Copy-Item -LiteralPath (Join-Path $baseline 'teammanager.db') -Destination $database
    # A running installed client records this after successfully opening its install-directory database.
    $locationMarker = Join-Path $profile 'database-in-install-directory'
    [IO.File]::WriteAllText($locationMarker, 'active', [Text.UTF8Encoding]::new($false))
    Copy-Item -LiteralPath $oldLocalStorage -Destination $newLocalStorage -Recurse
    $testKeys = @(Get-ChildItem -LiteralPath $baseline -File -Filter 'test-only-invite-*' | Where-Object {
        $_.Name -match '^test-only-invite-[0-9a-f-]{36}$' -and $_.Length -eq 32
    })
    Require ($testKeys.Count -eq 1) 'Expected one isolated acceptance invite file'
    Copy-Item -LiteralPath $testKeys[0].FullName -Destination $profile
    $databaseHash = Hash $database
    Require ($databaseHash -eq (Hash (Join-Path $baseline 'teammanager.db'))) 'Database copy differs from its source'
    $storageBefore = StorageHashes $oldLocalStorage
    Require ($storageBefore.Count -gt 0 -and -not (Compare-Object $storageBefore (StorageHashes $newLocalStorage))) 'WebView profile copy differs from its source'
    $uninstaller = Hash (Join-Path $install 'uninstall.exe')

    $other = Join-Path $base 'Unexpected second installation'
    Invoke-Fixture $newFixture "/S /NS /D=$other"
    Require (-not (Test-Path -LiteralPath $other) -and (Value $productKey '') -eq $install) 'The old install directory was not reused'
    Require ((Value $uninstallKey 'DisplayVersion') -eq $currentVersion) 'The installed version did not advance'
    Require ((Hash $exe) -eq (Hash $current)) 'Installed executable differs from the release payload'
    Require ((Hash $database) -eq $databaseHash) 'The installer modified existing SQLite data'
    Require ([IO.File]::ReadAllText($locationMarker) -eq 'active') 'The installer modified the installed data location marker'
    Require ((Hash (Join-Path $install 'uninstall.exe')) -eq $uninstaller) 'The installer replaced the existing uninstaller'
    Require (-not (Compare-Object $storageBefore (StorageHashes $newLocalStorage))) 'The installer modified existing WebView settings'

    $result = [ordered]@{
        passed = $true; scenario = $Scenario; previousVersion = '0.2.30'; version = $currentVersion; profile = $profile
        database = $database; databaseSha256BeforeLaunch = $databaseHash; webviewFileCount = $storageBefore.Count
        previousPayloadSha256 = (Hash $previous); installedPayloadSha256 = (Hash $exe)
        previousTemplateSha256 = (Hash (Join-Path $previousTemplateRoot 'installer.nsi'))
        currentTemplateSha256 = (Hash (Join-Path $currentTemplateRoot 'installer.nsi'))
        productionInstallationTouched = $false
    }
    $report = Join-Path $base 'installation.json'
    $result | ConvertTo-Json -Depth 4 | Set-Content -LiteralPath $report -Encoding utf8
    Write-Output "PASS $Scenario actual old/new payloads, install directory, SQLite and WebView settings"
    Write-Output "Evidence: $report"
} finally {
    $reg.DeleteSubKey($uninstallKey, $false)
    $reg.DeleteSubKey($productKey, $false)
    $reg.Dispose()
}
