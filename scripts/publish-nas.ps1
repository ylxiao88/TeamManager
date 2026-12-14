# Run on the trusted Windows signing host. Only the public build profile goes to Ubuntu.
[CmdletBinding(DefaultParameterSetName='Build')]
param(
 [Parameter(Mandatory)][string]$Updates,
 [Parameter(Mandatory)][ValidatePattern('^\d+\.\d+\.\d+$')][string]$Version,
 [Parameter(Mandatory)][ValidatePattern('^[A-Z2-7]{52}$')][string]$Publisher,
 [uri]$ReadbackUrl,
 [ValidateSet('stable','beta')][string]$Channel='stable',
 [Parameter(Mandatory,ParameterSetName='Build')][ValidatePattern('^[a-f0-9]{40}$')][string]$Commit,
 [Parameter(Mandatory,ParameterSetName='Build')][ValidatePattern('^[a-zA-Z0-9][a-zA-Z0-9.-]*$')][string]$UbuntuHost,
 [Parameter(Mandatory,ParameterSetName='Build')][Parameter(ParameterSetName='Existing')][Parameter(ParameterSetName='Rollback')][string]$PublicProfile,
 [Parameter(Mandatory,ParameterSetName='Existing')][string]$SignedDirectory,
 [Parameter(Mandatory,ParameterSetName='Rollback')][switch]$Rollback
)
$ErrorActionPreference='Stop'
$repo=Split-Path -Parent $PSScriptRoot
$share=(Resolve-Path -LiteralPath $Updates).Path
$out=Join-Path $repo "target/nas-publish/$Channel/$Version"
New-Item -ItemType Directory -Force -Path $out | Out-Null
$vars=@('TM_NAS_PUBLIC_PROFILE','TM_OTA_PUBLIC_KEY','TM_NAS_UPDATE_CHANNEL','TM_TEST_BUILD_LABEL','TM_INCLUDE_OFFICE_PROTOTYPE','GOOS','GOARCH','TM_SIGNED_SHA','TM_SIGNED_LINUX_SHA','TM_READBACK_SNAPSHOT','TM_READBACK_URL')
$saved=@{}
foreach($v in $vars){$saved[$v]=[Environment]::GetEnvironmentVariable($v)}
function Assert-ReleaseExit([string]$Phase){if($LASTEXITCODE -ne 0){throw "Failed at $Phase ($LASTEXITCODE)"}}
Push-Location $repo
try {
 $env:GOOS='windows'
 $env:GOARCH='amd64'
 $tool=Join-Path $out 'publisher.exe'
 if($PublicProfile){
   if(!$ReadbackUrl -or $ReadbackUrl.Scheme -ne 'https' -or $ReadbackUrl.UserInfo -or $ReadbackUrl.Query -or $ReadbackUrl.Fragment){throw 'Specify the HTTPS NAS origin with -ReadbackUrl'}
   $env:TM_READBACK_URL=$ReadbackUrl.AbsoluteUri
   $PublicProfile=(Resolve-Path -LiteralPath $PublicProfile).Path
 }elseif($ReadbackUrl){throw 'Live verification requires -PublicProfile'}
 if($PSCmdlet.ParameterSetName -eq 'Build'){
   $actual=git rev-parse HEAD
   Assert-ReleaseExit 'git'
   $dirty=git status --porcelain --untracked-files=normal
   Assert-ReleaseExit 'git status'
   if($actual -cne $Commit -or $dirty){throw 'Build requires a clean approved Git commit'}
   $meta=Get-Content -Raw apps/desktop/src-tauri/tauri.conf.json|ConvertFrom-Json
   if($meta.version -cne $Version){throw 'Version does not match Git'}
   $env:TM_NAS_PUBLIC_PROFILE=(Get-Content -LiteralPath $PublicProfile -Raw).Trim()
   $profile=$env:TM_NAS_PUBLIC_PROFILE|ConvertFrom-Json
   if(@($profile.PSObject.Properties.Name|Where-Object {$_ -notin @('group','admin','service','addresses','ca')}).Count -or !$profile.service -or !$profile.group -or !$profile.admin -or !$profile.addresses -or !$profile.ca -or $env:TM_NAS_PUBLIC_PROFILE.Contains('PRIVATE KEY')){throw 'Expected public NAS profile only'}
   $env:TM_NAS_UPDATE_CHANNEL=$Channel
   $env:TM_TEST_BUILD_LABEL=$null
   $env:TM_INCLUDE_OFFICE_PROTOTYPE=$null
   npm.cmd --prefix apps/desktop ci --offline --no-audit --no-fund
   Assert-ReleaseExit 'Windows frontend dependencies'
   npm.cmd --prefix apps/desktop run build
   Assert-ReleaseExit 'Windows frontend'
   $pin=cargo run --offline --locked --quiet -p tm-desktop --example ota_release -- public-key
   Assert-ReleaseExit 'local publisher'
   if($pin -cne $Publisher){throw 'Publisher mismatch'}
   $env:TM_OTA_PUBLIC_KEY=$Publisher
   cargo test --locked --offline -p tm-workgroup --features test-support --lib --test nas_bulk --example nas_direct
   Assert-ReleaseExit 'transport tests'
   $bundle=Join-Path $out 'source.tar.gz'
   git archive --format=tar.gz "--output=$bundle" $Commit Cargo.toml Cargo.lock rust-toolchain.toml crates apps/desktop deploy/nas/build-ubuntu-client.sh
   Assert-ReleaseExit 'archive'
   $sshOptions=@('-o','BatchMode=yes','-o','StrictHostKeyChecking=yes')
   $remote=ssh.exe @sshOptions $UbuntuHost 'mktemp -d'
   Assert-ReleaseExit 'builder'
   if($remote -cnotmatch '^/tmp/tmp\.[A-Za-z0-9]+$'){throw 'Unexpected staging path'}
   $profileFile=Join-Path $out 'profile.json'
   [IO.File]::WriteAllText($profileFile,$env:TM_NAS_PUBLIC_PROFILE)
   scp.exe @sshOptions $bundle $profileFile ("${UbuntuHost}:"+$remote+'/')
   Assert-ReleaseExit 'stage'
   $hash=(Get-FileHash $bundle).Hash.ToLowerInvariant()
   ssh.exe @sshOptions $UbuntuHost "cd $remote && echo '$hash  source.tar.gz' | sha256sum -c - && tar xzf source.tar.gz && bash deploy/nas/build-ubuntu-client.sh $Version $Channel $Publisher"
   Assert-ReleaseExit 'Ubuntu build'
   New-Item -ItemType Directory -Force target/ubuntu |Out-Null
   $deb="TeamManager_${Version}_amd64.deb"
   scp.exe @sshOptions ("${UbuntuHost}:"+$remote+'/'+$deb) ("${UbuntuHost}:"+$remote+'/'+$deb+'.sha256') $out
   Assert-ReleaseExit 'collect'
   if((Get-FileHash "$out/$deb").Hash -ne ((Get-Content "$out/$deb.sha256") -split ' ')[0]){throw 'Ubuntu transfer mismatch'}
   Copy-Item -LiteralPath "$out/$deb" -Destination "target/ubuntu/$deb"
   & "$PSScriptRoot/build-ota-release.ps1"
   & "$PSScriptRoot/build-ota-release.ps1" -Ubuntu
   $SignedDirectory=Join-Path $out 'signed'
   New-Item -ItemType Directory -Path "$SignedDirectory/linux-x86_64" -Force|Out-Null
   Copy-Item "target/ota/$Version-x64/release.tmupdate" $SignedDirectory
   Copy-Item "target/ota/$Version-linux-amd64/release.tmupdate" "$SignedDirectory/linux-x86_64"
 }
 Push-Location deploy/nas/server
 try{
   go test ./...
   Assert-ReleaseExit 'NAS tests'
   go build -trimpath -o $tool .
   Assert-ReleaseExit 'publisher build'
 }finally{Pop-Location}
 $opts=@('publish','--root',$share,'--version',$Version,'--channel',$Channel,'--publisher',$Publisher)
 if($Rollback){$opts+='--rollback'}else{$opts+=@('--source',(Resolve-Path -LiteralPath $SignedDirectory).Path)}
 if($PublicProfile){
   $env:TM_NAS_PUBLIC_PROFILE=(Get-Content -LiteralPath $PublicProfile -Raw).Trim()
   $env:TM_NAS_UPDATE_CHANNEL=$Channel
   $env:TM_OTA_PUBLIC_KEY=$Publisher
   $env:TM_READBACK_SNAPSHOT=$null
   $env:TM_SIGNED_SHA='preflight'
   $preflight=cargo test --locked --offline -p tm-desktop --lib nas::signed_production_readback -- --ignored --exact
   Assert-ReleaseExit 'NAS administrator and HTTPS preflight'
   if(!($preflight -match 'test result: ok. 1 passed')){throw 'Missing NAS preflight before publication'}
 }
 & $tool @opts
 Assert-ReleaseExit 'publish'
 if($PublicProfile){
   $record=Get-Content -LiteralPath (Join-Path $share "$Channel.json") -Raw|ConvertFrom-Json
   if($record.version -cne $Version){throw 'Published version changed before readback'}
   $env:TM_SIGNED_SHA=$record.windows
   $env:TM_SIGNED_LINUX_SHA=$record.linux
   $report=cargo test --locked --offline -p tm-desktop --lib nas::signed_production_readback -- --ignored --exact
   Assert-ReleaseExit 'files switched but live NAS readback failed'
   if(!($report -match 'test result: ok. 1 passed')){throw 'Expected exactly one authenticated readback'}
   Write-Output "NAS readback passed for both platforms ($Channel $Version)"
 }else{Write-Warning 'Files verified on disk only. Live NAS readback not performed.'}
}finally{
 foreach($v in $vars){[Environment]::SetEnvironmentVariable($v,$saved[$v])}
 Pop-Location
}
