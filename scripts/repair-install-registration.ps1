param(
    [string]$InstallDir = '',
    [string]$ProductName = '工业AI团队工作台',
    [string]$Identity = 'TeamManager',
    [string]$Manufacturer = 'team',
    [string]$MainBinaryName = 'tm-desktop.exe',
    [switch]$Apply
)

$ErrorActionPreference = 'Stop'
$reg = [Microsoft.Win32.RegistryKey]::OpenBaseKey('CurrentUser', 'Registry64')
$currentUninstall = "Software\Microsoft\Windows\CurrentVersion\Uninstall\$Identity"
$currentProduct = "Software\$Manufacturer\$Identity"
$legacyUninstall = "Software\Microsoft\Windows\CurrentVersion\Uninstall\$ProductName"
$legacyProduct = "Software\$Manufacturer\$ProductName"

function Read-RegistryValue([string]$keyPath, [string]$name) {
    $handle = $reg.OpenSubKey($keyPath)
    try {
        if ($null -eq $handle) { return $null }
        return $handle.GetValue($name)
    } finally {
        if ($null -ne $handle) { $handle.Dispose() }
    }
}

function Read-RegistryDefault([string]$keyPath) {
    return Read-RegistryValue $keyPath ''
}

function Normalize-Path([string]$path) {
    if ([string]::IsNullOrWhiteSpace($path)) { return '' }
    $value = $path.Trim()
    if ($value.Length -ge 2 -and $value.StartsWith('"') -and $value.EndsWith('"')) {
        $value = $value.Substring(1, $value.Length - 2)
    }
    while ($value.Length -gt 3 -and $value.EndsWith('\')) { $value = $value.Substring(0, $value.Length - 1) }
    try { return [IO.Path]::GetFullPath($value) } catch { return $value }
}

function Get-ParentDirectory([string]$path) {
    if ([string]::IsNullOrWhiteSpace($path)) { return '' }
    try { return Split-Path -Parent $path } catch { return '' }
}

function Get-CommandPath([string]$command) {
    if ([string]::IsNullOrWhiteSpace($command)) { return '' }
    $value = $command.Trim()
    if ($value.StartsWith('"')) {
        $end = $value.IndexOf('"', 1)
        if ($end -gt 1) { return $value.Substring(1, $end - 1) }
        return $value.Trim('"')
    }
    if (Test-Path -LiteralPath $value -PathType Leaf) { return $value }
    $space = $value.IndexOf(' ')
    if ($space -gt 0) { return $value.Substring(0, $space) }
    return $value
}

function Test-ProgramDirectory([string]$path) {
    $directory = Normalize-Path $path
    if ([string]::IsNullOrEmpty($directory)) { return $null }
    $executable = Join-Path $directory $MainBinaryName
    if (-not (Test-Path -LiteralPath $executable -PathType Leaf)) { return $null }
    $info = $null
    try { $info = [Diagnostics.FileVersionInfo]::GetVersionInfo($executable) } catch { return $null }
    if ($null -eq $info) { return $null }
    if ($info.ProductName -ne $ProductName -and $info.FileDescription -ne $ProductName) { return $null }
    return [pscustomobject]@{
        Directory = $directory
        Executable = $executable
        Version = if ($info.FileVersion) { $info.FileVersion.Trim() } else { '' }
    }
}

function Add-Candidate([System.Collections.Generic.List[object]]$list, [string]$path, [string]$source) {
    if ([string]::IsNullOrWhiteSpace($path)) { return }
    $found = Test-ProgramDirectory $path
    if ($null -eq $found) { return }
    if (-not ($list | Where-Object { $_.Directory -ieq $found.Directory })) {
        $list.Add([pscustomobject]@{ Directory = $found.Directory; Version = $found.Version; Source = $source })
    }
}

Write-Output '== TeamManager install registration check =='
Write-Output ("Current uninstall key : HKCU\{0}" -f $currentUninstall)
$values = @{}
foreach ($name in @('DisplayName', 'DisplayVersion', 'InstallLocation', 'UninstallString', 'MainBinaryName', 'Publisher')) {
    $value = Read-RegistryValue $currentUninstall $name
    $values[$name] = $value
    Write-Output ("  {0,-16}: {1}" -f $name, $(if ($null -eq $value) { '<missing>' } else { $value }))
}
Write-Output ("Current product key   : HKCU\{0} = {1}" -f $currentProduct, $(if ($null -eq (Read-RegistryDefault $currentProduct)) { '<missing>' } else { Read-RegistryDefault $currentProduct }))
Write-Output ("Legacy uninstall key  : HKCU\{0} = {1}" -f $legacyUninstall, $(if ($null -eq (Read-RegistryDefault $legacyUninstall)) { '<missing>' } else { 'present' }))
Write-Output ("Legacy product key    : HKCU\{0} = {1}" -f $legacyProduct, $(if ($null -eq (Read-RegistryDefault $legacyProduct)) { '<missing>' } else { Read-RegistryDefault $legacyProduct }))

$candidates = [System.Collections.Generic.List[object]]::new()
Add-Candidate $candidates (Read-RegistryDefault $currentProduct) 'product key'
Add-Candidate $candidates $values['InstallLocation'] 'InstallLocation'
Add-Candidate $candidates (Get-ParentDirectory (Get-CommandPath $values['UninstallString'])) 'UninstallString'
Add-Candidate $candidates (Read-RegistryDefault $legacyProduct) 'legacy product key'
Add-Candidate $candidates (Read-RegistryValue $legacyUninstall 'InstallLocation') 'legacy InstallLocation'
Add-Candidate $candidates (Get-ParentDirectory (Get-CommandPath (Read-RegistryValue $legacyUninstall 'UninstallString'))) 'legacy UninstallString'
if ($InstallDir) {
    $manual = Test-ProgramDirectory $InstallDir
    if ($null -eq $manual) { Write-Output ("Provided -InstallDir is not a valid installation: {0}" -f $InstallDir) }
    else { Add-Candidate $candidates $InstallDir 'manual' }
}

Write-Output '== Valid installation directories =='
if ($candidates.Count -eq 0) { Write-Output '  (none found)' }
foreach ($candidate in $candidates) {
    Write-Output ("  {0} (version {1}, source: {2})" -f $candidate.Directory, $candidate.Version, $candidate.Source)
}

if ($candidates.Count -eq 0) {
    Write-Output ''
    Write-Output 'No valid installation directory was found. Reinstall with the fixed installer or pass -InstallDir <path>.'
    $reg.Dispose()
    exit 1
}
if ($candidates.Count -gt 1) {
    Write-Output ''
    Write-Output 'Multiple different valid installation directories were found. Pass -InstallDir <path> to choose the correct one.'
    $reg.Dispose()
    exit 1
}

$target = $candidates[0].Directory
$executable = Join-Path $target $MainBinaryName
$uninstaller = Join-Path $target 'uninstall.exe'
$displayVersion = if ($values['DisplayVersion']) { $values['DisplayVersion'] } else { $candidates[0].Version }
$problems = [System.Collections.Generic.List[string]]::new()
if ((Normalize-Path $values['InstallLocation']) -ne $target) { $problems.Add('InstallLocation') }
if ((Get-ParentDirectory (Get-CommandPath $values['UninstallString'])) -ne $target) { $problems.Add('UninstallString') }
if ((Read-RegistryDefault $currentProduct) -ne $target) { $problems.Add('product key') }
if ($values['MainBinaryName'] -ne $MainBinaryName) { $problems.Add('MainBinaryName') }
if ($values['DisplayVersion'] -ne $displayVersion) { $problems.Add('DisplayVersion') }
if ($values['DisplayName'] -ne $ProductName) { $problems.Add('DisplayName') }
if (-not (Test-Path -LiteralPath $uninstaller -PathType Leaf)) { $problems.Add('uninstall.exe missing') }

Write-Output ''
Write-Output ("Target install directory : {0}" -f $target)
Write-Output ("Installed version        : {0}" -f $displayVersion)
Write-Output ("Executable               : {0}" -f $executable)
Write-Output ("Uninstaller              : {0}" -f $(if (Test-Path -LiteralPath $uninstaller -PathType Leaf) { $uninstaller } else { '<missing>' }))
if ($problems.Count -eq 0) {
    Write-Output 'Registration is consistent. No repair is needed.'
    $reg.Dispose()
    exit 0
}
Write-Output ("Problems found           : {0}" -f ($problems -join ', '))

if (-not $Apply) {
    Write-Output ''
    Write-Output 'Dry run only. Re-run with -Apply to repair the registration (a .reg backup is created first).'
    $reg.Dispose()
    exit 2
}

$backupDir = [Environment]::GetFolderPath('Desktop')
if (-not $backupDir) { $backupDir = $env:TEMP }
$backup = Join-Path $backupDir ("TeamManager-registry-backup-{0}.reg" -f (Get-Date -Format 'yyyyMMdd-HHmmss'))
$exported = $false
foreach ($keyPath in @($currentUninstall, $currentProduct, $legacyUninstall, $legacyProduct)) {
    if ($null -ne $reg.OpenSubKey($keyPath)) {
        & reg.exe export ("HKCU\{0}" -f $keyPath) $backup /y | Out-Null
        if ($LASTEXITCODE -ne 0) { throw ("Failed to back up HKCU\{0}" -f $keyPath) }
        $exported = $true
    }
}
if ($exported) { Write-Output ("Backup written to         : {0}" -f $backup) }

$productHandle = $reg.CreateSubKey($currentProduct)
try { $productHandle.SetValue('', $target) } finally { $productHandle.Dispose() }

$uninstallHandle = $reg.CreateSubKey($currentUninstall)
try {
    $uninstallHandle.SetValue('DisplayName', $ProductName)
    $uninstallHandle.SetValue('DisplayIcon', ('"' + $executable + '"'))
    $uninstallHandle.SetValue('DisplayVersion', $displayVersion)
    $uninstallHandle.SetValue('Publisher', $Manufacturer)
    $uninstallHandle.SetValue('InstallLocation', ('"' + $target + '"'))
    $uninstallHandle.SetValue('UninstallString', ('"' + $uninstaller + '"'))
    $uninstallHandle.SetValue('MainBinaryName', $MainBinaryName)
    $uninstallHandle.SetValue('NoModify', 1, 'DWord')
    $uninstallHandle.SetValue('NoRepair', 1, 'DWord')
} finally { $uninstallHandle.Dispose() }

foreach ($legacy in @($legacyUninstall, $legacyProduct)) {
    $value = if ($legacy -eq $legacyUninstall) { Read-RegistryValue $legacy 'InstallLocation' } else { Read-RegistryDefault $legacy }
    if ((Normalize-Path $value) -eq $target) {
        $reg.DeleteSubKey($legacy, $false)
        Write-Output ("Removed legacy key       : HKCU\{0}" -f $legacy)
    }
}

$reg.Dispose()
Write-Output ''
Write-Output 'Registration repaired. Run the installer again to complete the upgrade.'
if (-not (Test-Path -LiteralPath $uninstaller -PathType Leaf)) {
    Write-Output 'The uninstaller is still missing; the fixed installer recreates it during the upgrade.'
}
exit 0
