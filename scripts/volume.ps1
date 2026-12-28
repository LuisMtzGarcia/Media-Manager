[CmdletBinding()]
param([switch]$Enroll)
$ErrorActionPreference='Stop'
Set-Location "$PSScriptRoot\.."
. "$PSScriptRoot\service-recovery.ps1"
try{$drive=Get-Volume -DriveLetter D -ErrorAction Stop}catch{throw 'Storage drive D: unavailable'}
try{$disk=Get-Partition -DriveLetter D -ErrorAction Stop | Get-Disk -ErrorAction Stop}catch{throw 'Storage disk for D: unavailable'}
if(!(Test-RecoveryVolumeShape -Drive $drive -Disk $disk)){throw 'Unexpected volume'}
$hash=Get-RecoveryVolumeHash -UniqueId ([string]$drive.UniqueId) -SerialNumber ([string]$disk.SerialNumber) -Size $drive.Size
$root='D:\MediaManager'
$stateFile=Join-Path $PWD '.runtime\volume.json'
if($Enroll -and !(Test-Path -LiteralPath $stateFile)){
    if(Test-Path -LiteralPath $root){throw 'Existing unmanaged root. Refusing enrollment.'}
    $nodePath=Join-Path $PWD '.tools\node-v24.24.0-win-x64\node.exe'
    if(!(Test-Path -LiteralPath $nodePath)){throw 'Bundled node unavailable for enrollment'}
    $marker=[guid]::NewGuid().ToString()
    New-Item -Type Directory -Path $root | Out-Null
    [IO.File]::WriteAllText("$root\.volume",$marker)
    $dev=& $nodePath -p "require('node:fs').statSync('D:/MediaManager').dev"
    if($LASTEXITCODE -or [string]::IsNullOrWhiteSpace([string]$dev)){throw 'Volume device check failed'}
    @{hash=$hash;marker=$marker;dev=$dev} | ConvertTo-Json | Set-Content -LiteralPath $stateFile
}
if(!(Test-Path -LiteralPath $stateFile -PathType Leaf)){throw 'Volume not enrolled'}
try{$expected=Get-Content -Raw -LiteralPath $stateFile | ConvertFrom-Json}catch{throw 'Invalid volume enrollment'}
$rootItem=Get-Item -LiteralPath $root -ErrorAction SilentlyContinue
if($null -eq $rootItem){throw 'Volume mismatch'}
$markerPath=Join-Path $root '.volume'
if(!(Test-Path -LiteralPath $markerPath -PathType Leaf)){throw 'Volume mismatch'}
$marker=[IO.File]::ReadAllText($markerPath)
if(!(Test-RecoveryVolumeEnrollment -Hash $hash -ExpectedHash ([string]$expected.hash) -Marker $marker -ExpectedMarker ([string]$expected.marker) -LinkType ([string]$rootItem.LinkType))){throw 'Volume mismatch'}
if($Enroll){
    foreach($path in 'Downloads','Downloads\Incomplete','Downloads\Complete','Processing','Quarantine','Library','Library\Movies','Library\TV Shows','Library\Anime Movies','Library\Anime Shows','Library\Comics','Library\Manga','Artwork'){
        $folder=Join-Path $root $path
        if(!(Test-Path -LiteralPath $folder)){New-Item -Type Directory -Path $folder | Out-Null}
        if((Get-Item -LiteralPath $folder).LinkType){throw 'Unsafe path'}
    }
}
'OK'
