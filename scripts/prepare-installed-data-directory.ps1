#Requires -Version 5.1
#Requires -PSEdition Desktop
#Requires -RunAsAdministrator
param(
    [Parameter(Mandatory)]
    [string]$ExpectedUserSid,
    [Parameter(Mandatory)]
    [string]$ExpectedInstallPath
)

$ErrorActionPreference = 'Stop'
$userSid = [Security.Principal.WindowsIdentity]::GetCurrent().User
if ($userSid.Value -ne $ExpectedUserSid) {
    throw 'Use elevation for the same Windows account that runs TeamManager.'
}

$registration = Get-Item -LiteralPath 'HKCU:\Software\team\TeamManager'
$registeredPath = [string]$registration.GetValue('')
if ($registeredPath -notmatch '^[A-Za-z]:\\[^:]+$') {
    throw 'TeamManager does not have a registered local installation.'
}
$install = [IO.Path]::GetFullPath($registeredPath).TrimEnd('\')
if ($install -ne $ExpectedInstallPath) {
    throw 'The registered installation path differs from the path approved for migration.'
}
$entry = Get-ItemProperty -LiteralPath 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Uninstall\TeamManager'
$expectedLocation = '"' + $install + '"'
if ($entry.MainBinaryName -ne 'tm-desktop.exe' -or $entry.InstallLocation -ne $expectedLocation) {
    throw 'The Windows installation records for TeamManager do not agree.'
}

for ($folder = [IO.DirectoryInfo]::new($install); $null -ne $folder; $folder = $folder.Parent) {
    if (!$folder.Exists -or ($folder.Attributes -band [IO.FileAttributes]::ReparsePoint)) {
        throw 'The installation must use real local directories.'
    }
}
$app = Get-Item -LiteralPath (Join-Path $install 'tm-desktop.exe')
if ($app.PSIsContainer -or ($app.Attributes -band [IO.FileAttributes]::ReparsePoint)) {
    throw 'The registered executable is invalid.'
}

$data = Join-Path $install 'data'
if (Test-Path -LiteralPath $data) {
    throw 'The data directory already exists. Its permissions and contents were left intact.'
}

$system = [Security.Principal.SecurityIdentifier]::new('S-1-5-18')
$administrators = [Security.Principal.SecurityIdentifier]::new('S-1-5-32-544')
$security = [Security.AccessControl.DirectorySecurity]::new()
$security.SetOwner($administrators)
$security.SetAccessRuleProtection($true, $false)
$inheritance = [Security.AccessControl.InheritanceFlags]'ContainerInherit,ObjectInherit'
$allow = [Security.AccessControl.AccessControlType]::Allow
$propagation = [Security.AccessControl.PropagationFlags]::None
foreach ($principal in @($system, $administrators)) {
    $security.AddAccessRule([Security.AccessControl.FileSystemAccessRule]::new(
        $principal, [Security.AccessControl.FileSystemRights]::FullControl, $inheritance, $propagation, $allow
    ))
}
$security.AddAccessRule([Security.AccessControl.FileSystemAccessRule]::new(
    $userSid, [Security.AccessControl.FileSystemRights]::Modify, $inheritance, $propagation, $allow
))

# Create with the private ACL in the same operation, before the application can copy any data.
[void][IO.Directory]::CreateDirectory($data, $security)
$created = Get-Item -LiteralPath $data -Force
if (!$created.PSIsContainer -or ($created.Attributes -band [IO.FileAttributes]::ReparsePoint)) {
    throw 'The data path is not a real directory.'
}
$actualAcl = Get-Acl -LiteralPath $data
$sidType = [Security.Principal.SecurityIdentifier]
$expectedRules = $security.GetAccessRules($true, $true, $sidType)
$actualRules = $actualAcl.GetAccessRules($true, $true, $sidType)
if (!$actualAcl.AreAccessRulesProtected -or $actualAcl.GetOwner($sidType) -ne $administrators -or
    $actualRules.Count -ne $expectedRules.Count) {
    throw 'The data directory does not have the expected private permissions.'
}
foreach ($rule in $expectedRules) {
    $matching = $actualRules | Where-Object {
        $_.IdentityReference -eq $rule.IdentityReference -and
        $_.FileSystemRights -eq $rule.FileSystemRights -and
        $_.AccessControlType -eq $rule.AccessControlType -and
        $_.InheritanceFlags -eq $rule.InheritanceFlags -and
        $_.PropagationFlags -eq $rule.PropagationFlags -and !$_.IsInherited
    }
    if (!$matching) { throw 'The data directory does not have the expected private permissions.' }
}
Write-Output $data
