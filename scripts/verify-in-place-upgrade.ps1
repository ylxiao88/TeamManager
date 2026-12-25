param(
    [ValidateSet('debug', 'release')][string]$Profile = 'release',
    [string]$PreviousBinary = ''
)
$ErrorActionPreference = 'Stop'
$repo = Split-Path -Parent $PSScriptRoot
$generated = Join-Path $repo "target/$Profile/nsis/x64"
$oldBinary = if ($PreviousBinary) { (Resolve-Path -LiteralPath $PreviousBinary).Path } else { Join-Path $repo 'docs/verification/runs/in-place-upgrade/previous-release.exe' }
$newBinary = Join-Path $repo "target/$Profile/tm-desktop.exe"
$config = Get-Content -Raw -Encoding UTF8 (Join-Path $repo 'apps/desktop/src-tauri/tauri.conf.json') | ConvertFrom-Json
$version = [Version]$config.version
$futureVersion = "$($version.Major).$($version.Minor).$($version.Build + 1)"
$compiler = Join-Path $env:LOCALAPPDATA 'tauri/NSIS/makensis.exe'
$id = [Guid]::NewGuid().ToString('N')
$identity = "TeamManager-UpgradeTest-$id"
$product = "$($config.productName) $id"
$base = Join-Path $repo "docs/verification/runs/in-place-upgrade/$id"
$chinesePath = -join ([char[]](0x4E2D, 0x6587, 0x20, 0x5B89, 0x88C5, 0x76EE, 0x5F55))
$conflictPathName = -join ([char[]](0x53E6, 0x4E00, 0x5904, 0x5B89, 0x88C5))
$installDir = Join-Path $base $chinesePath
$otherDir = Join-Path $base 'Wrong Client'
$fixture = Join-Path $base 'fixture.exe'
$reg = [Microsoft.Win32.RegistryKey]::OpenBaseKey('CurrentUser', 'Registry64')
$productKey = "Software\team\$identity"
$uninstallKey = "Software\Microsoft\Windows\CurrentVersion\Uninstall\$identity"
$results = [System.Collections.Generic.List[string]]::new()

function Require($condition, [string]$description) {
    if (-not $condition) { throw $description }
}
function Compile($script) {
    & $compiler /V2 $script
    if ($LASTEXITCODE -ne 0) { throw "NSIS fixture compilation failed: $script" }
}
function Install([string]$options) {
    $process = Start-Process -FilePath $fixture -ArgumentList $options -WindowStyle Hidden -PassThru
    try {
        if (-not $process.WaitForExit(45000)) { $process.Kill(); throw 'Fixture setup timed out' }
        return $process.ExitCode
    } finally { $process.Dispose() }
}
function Value($key, $name) {
    $handle = $reg.OpenSubKey($key)
    try { if ($handle) { return $handle.GetValue($name) } }
    finally { if ($handle) { $handle.Dispose() } }
}
function SetRegistration([string]$name, [string]$value) {
    $handle = $reg.OpenSubKey($uninstallKey, $true)
    try { $handle.SetValue($name, $value) }
    finally { $handle.Dispose() }
}
function Hash($file) { (Get-FileHash -LiteralPath $file -Algorithm SHA256).Hash }

Require ($id -match '^[0-9a-f]{32}$') 'Unsafe fixture identity'
Require ((Test-Path -LiteralPath $oldBinary) -and (Test-Path -LiteralPath $newBinary)) 'Missing exact previous or current binary'
Require ((Hash $oldBinary) -ne (Hash $newBinary)) 'The old and new executable must differ'
$oldInfo = [Diagnostics.FileVersionInfo]::GetVersionInfo($oldBinary)
$oldVersion = "$($oldInfo.FileMajorPart).$($oldInfo.FileMinorPart).$($oldInfo.FileBuildPart)"
Require (([Version]$oldVersion) -lt $version) 'Previous executable must be from an older release'
[void](New-Item -ItemType Directory -Path $base)
try {
    $source = Get-Content -LiteralPath (Join-Path $generated 'installer.nsi') -Raw -Encoding UTF8
    $fields = @{
        PRODUCTNAME = $product
        INSTALLIDENTITY = $identity
        BUNDLEID = "com.team.manager.upgradetest.$id"
        OUTFILE = $fixture
        INSTALLWEBVIEW2MODE = ''
    }
    foreach ($field in $fields.Keys) {
        $pattern = '(?m)^!define ' + $field + ' "[^"\r\n]*"\r?$'
        Require ([regex]::Matches($source, $pattern).Count -eq 1) "Template fixture identity must match exactly once: $field"
        $line = '!define ' + $field + ' "' + $fields[$field] + '"'
        $source = [regex]::Replace($source, $pattern, [System.Text.RegularExpressions.MatchEvaluator]{ param($m) $line })
    }
    Require ($source.Contains('Call ReplaceMainBinary') -and $source.Contains('Call UseExistingInstallation')) 'Unexpected rendered template'
    $fixtureScript = Join-Path $base 'fixture.nsi'
    [IO.File]::WriteAllText($fixtureScript, $source, [Text.UTF8Encoding]::new($true))
    foreach ($include in @('FileAssociation.nsh', 'utils.nsh')) { Copy-Item -LiteralPath (Join-Path $generated $include) -Destination (Join-Path $base $include) }
    Compile $fixtureScript

    Require ((Install "/S /NS /D=$installDir") -eq 0) 'Clean installation failed'
    $exe = Join-Path $installDir 'tm-desktop.exe'
    $oldUninstaller = Join-Path $installDir 'uninstall.exe'
    $marker = Join-Path $installDir 'unexpected-uninstall.txt'
    $data = Join-Path $installDir 'teammanager.db'
    Require ((Hash $exe) -eq (Hash $newBinary)) 'Clean installation copied a different file'
    Require ((Value $productKey '') -eq $installDir) 'Unexpected registered install directory'
    Require ((Value $uninstallKey 'DisplayName') -ceq $product) 'Clean installation lost the Unicode product name'
    $results.Add('Fresh install honors the selected folder and writes the uninstaller and version')

    # This environment uses only a uniquely named fixture installation. The previous executable is never launched.
    Copy-Item -LiteralPath $oldBinary -Destination $exe -Force
    SetRegistration 'DisplayVersion' $oldVersion
    SetRegistration 'DisplayName' 'TeamManager'
    [IO.File]::WriteAllText($data, 'isolated user data sentinel')
    $markerScript = @'
Unicode true
OutFile "@@OUTPUT@@"
RequestExecutionLevel user
SilentInstall silent
Section
  FileOpen $0 "@@MARKER@@" w
  FileWrite $0 "Old uninstaller was started"
  FileClose $0
  SetErrorLevel 73
SectionEnd
'@
    $markerSource = Join-Path $base 'uninstaller-sentinel.nsi'
    [IO.File]::WriteAllText($markerSource, $markerScript.Replace('@@OUTPUT@@', $oldUninstaller).Replace('@@MARKER@@', $marker), [Text.UTF8Encoding]::new($true))
    Compile $markerSource
    $previousUninstallerHash = Hash $oldUninstaller
    $dataHash = Hash $data

    $lock = [IO.File]::Open($exe, 'Open', 'Read', 'Read')
    try { Require ((Install '/S /NS') -ne 0) 'Installer unexpectedly replaced a locked file' }
    finally { $lock.Dispose() }
    Require ((Hash $exe) -eq (Hash $oldBinary)) 'Locked executable was corrupted or replaced'
    Require ((Value $uninstallKey 'DisplayVersion') -eq $oldVersion) 'Lock failure changed Windows registration'
    Require ((Value $uninstallKey 'DisplayName') -eq 'TeamManager') 'Lock failure changed the old display name'
    $results.Add('A file lock leaves the previous executable and registered version intact')

    Require ((Install "/S /NS /D=$otherDir") -eq 0) 'In-place upgrade failed'
    Require ((Hash $exe) -eq (Hash $newBinary)) 'Upgrade did not replace the executable in the registered directory'
    Require (-not (Test-Path -LiteralPath $otherDir)) 'Setup created a parallel installation'
    Require (-not (Test-Path -LiteralPath $marker)) 'Setup launched the old uninstaller'
    Require ((Hash $oldUninstaller) -eq $previousUninstallerHash) 'Upgrade replaced the existing uninstaller'
    Require ((Hash $data) -eq $dataHash) 'Upgrade modified the data sentinel'
    Require ((Value $uninstallKey 'DisplayVersion') -eq $config.version) 'Windows registration was not upgraded'
    Require ((Value $uninstallKey 'DisplayName') -ceq $product) 'Windows still displays the old brand after upgrading'
    $results.Add('Upgrade replaces the executable in place and leaves data, directory and the old uninstaller intact')

    foreach ($badVersion in @($futureVersion, 'unknown-version')) {
        SetRegistration 'DisplayVersion' $badVersion
        Require ((Install '/S /NS /UPDATE') -ne 0) "Allowed an unsafe upgrade from $badVersion"
        Require ((Hash $exe) -eq (Hash $newBinary)) 'Refused upgrade changed the executable'
        Require ((Value $uninstallKey 'DisplayVersion') -eq $badVersion) 'Refused upgrade changed the registration'
    }
    $results.Add('New installer rejects higher and malformed installed versions even in /UPDATE mode')

    $higher = Join-Path $base 'newer-file.nsi'
    $higherSource = @'
Unicode true
OutFile "@@OUTPUT@@"
RequestExecutionLevel user
VIProductVersion @@HIGH@@.0
VIAddVersionKey ProductName "TeamManager test payload"
VIAddVersionKey FileDescription "Never executed"
VIAddVersionKey FileVersion "@@HIGH@@"
Section
SectionEnd
'@
    [IO.File]::WriteAllText($higher, $higherSource.Replace('@@OUTPUT@@', $exe).Replace('@@HIGH@@', $futureVersion), [Text.UTF8Encoding]::new($true))
    Compile $higher
    SetRegistration 'DisplayVersion' $oldVersion
    $higherHash = Hash $exe
    Require ((Install '/S /NS') -ne 0) 'Older registration bypassed the installed executable version check'
    Require ((Hash $exe) -eq $higherHash) 'Refused downgrade modified the newer file'
    $results.Add('The version in the installed executable prevents rollback when the registration is stale')

    # Legacy registrations from older packages: missing MainBinaryName, unquoted
    # paths and no directory preference.
    Copy-Item -LiteralPath $newBinary -Destination $exe -Force
    $legacyHandle = $reg.OpenSubKey($uninstallKey, $true)
    try {
        [void]$legacyHandle.DeleteValue('MainBinaryName', $false)
        $legacyHandle.SetValue('InstallLocation', $installDir)
        $legacyHandle.SetValue('UninstallString', (Join-Path $installDir 'uninstall.exe'))
    } finally { $legacyHandle.Dispose() }
    $reg.DeleteSubKey($productKey, $false)
    Require ((Install '/S /NS') -eq 0) 'Legacy registration without MainBinaryName or quotes was rejected'
    Require ((Hash $exe) -eq (Hash $newBinary)) 'Legacy registration upgrade did not replace the executable'
    Require ((Value $uninstallKey 'InstallLocation') -ceq ('"' + $installDir + '"')) 'Legacy upgrade did not repair InstallLocation'
    Require ((Value $uninstallKey 'UninstallString') -ceq ('"' + (Join-Path $installDir 'uninstall.exe') + '"')) 'Legacy upgrade did not repair UninstallString'
    Require ((Value $uninstallKey 'MainBinaryName') -eq 'tm-desktop.exe') 'Legacy upgrade did not restore MainBinaryName'
    Require ((Value $productKey '') -eq $installDir) 'Legacy upgrade did not restore the product key'
    Require ((Value $uninstallKey 'DisplayName') -ceq $product) 'Legacy upgrade did not refresh DisplayName'
    $results.Add('Older registrations without MainBinaryName, quotes or directory preference upgrade and are repaired')

    # Same-version reinstall repairs the registration in place.
    Require ((Install '/S /NS') -eq 0) 'Same-version reinstall failed'
    Require ((Hash $exe) -eq (Hash $newBinary)) 'Same-version reinstall did not keep the executable'
    $results.Add('Same-version repair install succeeds in place')

    # Legacy product-name registration keys from older Tauri templates.
    $legacyUninstallKey = "Software\Microsoft\Windows\CurrentVersion\Uninstall\$product"
    $legacyProductKey = "Software\team\$product"
    $reg.DeleteSubKey($uninstallKey, $false)
    $reg.DeleteSubKey($productKey, $false)
    $lu = $reg.CreateSubKey($legacyUninstallKey)
    try {
        $lu.SetValue('DisplayName', $product)
        $lu.SetValue('DisplayVersion', $oldVersion)
        $lu.SetValue('InstallLocation', ('"' + $installDir + '"'))
        $lu.SetValue('UninstallString', ('"' + (Join-Path $installDir 'uninstall.exe') + '"'))
        $lu.SetValue('MainBinaryName', 'tm-desktop.exe')
    } finally { $lu.Dispose() }
    $lp = $reg.CreateSubKey($legacyProductKey)
    try { $lp.SetValue('', $installDir) } finally { $lp.Dispose() }
    Require ((Install '/S /NS') -eq 0) 'Legacy product-name registration was not migrated'
    Require ((Hash $exe) -eq (Hash $newBinary)) 'Legacy migration replaced the wrong executable'
    Require ((Value $uninstallKey 'DisplayVersion') -eq $config.version) 'Legacy migration did not write the current registration'
    Require ((Value $productKey '') -eq $installDir) 'Legacy migration did not write the current product key'
    Require (-not [bool]$reg.OpenSubKey($legacyUninstallKey)) 'Legacy uninstall key was not migrated'
    Require (-not [bool]$reg.OpenSubKey($legacyProductKey)) 'Legacy product key was not migrated'
    $results.Add('Legacy product-name registration keys are recognized and migrated')

    # Uninstaller missing while the registration is intact.
    SetRegistration 'DisplayVersion' $oldVersion
    Remove-Item -LiteralPath $oldUninstaller
    Require ((Install '/S /NS') -eq 0) 'Missing uninstaller blocked upgrade'
    Require ((Hash $exe) -eq (Hash $newBinary)) 'Missing-uninstaller upgrade did not replace the executable'
    Require (Test-Path -LiteralPath $oldUninstaller) 'Missing-uninstaller upgrade did not recreate the uninstaller'
    Require ((Value $uninstallKey 'DisplayVersion') -eq $config.version) 'Missing-uninstaller upgrade did not update the registration'
    $results.Add('A missing uninstaller is recreated after confirming the installation')

    # Partial uninstall: uninstall record removed but the program still in the
    # registered directory.
    Remove-Item -LiteralPath $oldUninstaller
    $reg.DeleteSubKey($uninstallKey, $false)
    Require ((Install '/S /NS') -eq 0) 'A partial uninstall blocked in-place upgrade'
    Require ((Hash $exe) -eq (Hash $newBinary)) 'Partial uninstall upgrade did not replace the executable'
    Require (Test-Path -LiteralPath $oldUninstaller) 'Partial uninstall upgrade did not recreate the uninstaller'
    Require ((Value $uninstallKey 'DisplayVersion') -eq $config.version) 'Partial uninstall upgrade did not restore registration'
    $results.Add('A leftover program upgrades and restores its registration without an uninstall record')

    # Conflicting valid registrations must fail without touching the program.
    $otherValid = Join-Path $base $conflictPathName
    [void](New-Item -ItemType Directory -Path $otherValid)
    Copy-Item -LiteralPath $newBinary -Destination (Join-Path $otherValid 'tm-desktop.exe') -Force
    $beforeConflict = Hash $exe
    SetRegistration 'InstallLocation' $otherValid
    Require ((Install '/S /NS') -ne 0) 'Conflicting valid install directories were not rejected'
    Require ((Hash $exe) -eq $beforeConflict) 'Conflict refusal modified the executable'
    SetRegistration 'InstallLocation' ('"' + $installDir + '"')
    $results.Add('Conflicting valid install directories are reported instead of overwritten')

    $reg.DeleteSubKey($uninstallKey, $false)
    Remove-Item -LiteralPath $exe, $oldUninstaller
    Require ((Install "/S /NS /D=$otherDir") -eq 0) 'A directory preference left after uninstall prevented reinstall'
    Require ((Hash (Join-Path $otherDir 'tm-desktop.exe')) -eq (Hash $newBinary)) 'Reinstall did not use the chosen destination'
    Require ((Hash $data) -eq $dataHash) 'Reinstall modified kept user data'
    $results.Add('A leftover directory preference does not block clean reinstall')

    $report = @{ profile=$Profile; passed=$true; groups=@($results.ToArray()); runner=$base; exactTemplate=(Hash (Join-Path $generated 'installer.nsi')); payload=(Hash $newBinary); productionInstallationTouched=$false }
    $report | ConvertTo-Json -Depth 4 | Set-Content -LiteralPath (Join-Path $base 'results.json') -Encoding utf8
    foreach ($group in $results) { Write-Output "PASS $group" }
    Write-Output "Evidence: $base"
} finally {
    # Delete only the GUID-suffixed current-user keys created by this fixture.
    $reg.DeleteSubKey($uninstallKey, $false)
    $reg.DeleteSubKey($productKey, $false)
    $reg.DeleteSubKey("Software\Microsoft\Windows\CurrentVersion\Uninstall\$product", $false)
    $reg.DeleteSubKey("Software\team\$product", $false)
    $reg.Dispose()
}
