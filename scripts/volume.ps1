param([switch]$Enroll)
$ErrorActionPreference='Stop'
Set-Location "$PSScriptRoot\.."
$drive=Get-Volume -DriveLetter D
$disk=Get-Partition -DriveLetter D | Get-Disk
if($drive.FileSystemLabel -cne 'ExtHDD' -or $drive.FileSystem -ne 'exFAT' -or $disk.BusType -ne 'USB' -or $disk.FriendlyName -notlike 'TOSHIBA*' -or !$disk.SerialNumber -or !$drive.UniqueId -or $drive.HealthStatus -ne 'Healthy'){throw 'Unexpected volume'}
$identity=[Text.Encoding]::UTF8.GetBytes("$($drive.UniqueId)|$($disk.SerialNumber)|$($drive.Size)")
$hash=[Convert]::ToHexString([Security.Cryptography.SHA256]::HashData($identity))
$root='D:\MediaManager'
if($Enroll -and !(Test-Path .runtime/volume.json)){
    if(Test-Path $root){throw 'Existing unmanaged root. Refusing enrollment.'}
    $marker=[guid]::NewGuid().ToString()
    New-Item -Type Directory -Path $root | Out-Null
    [IO.File]::WriteAllText("$root\.volume",$marker)
    $dev=& "$PWD\.tools\node-v24.24.0-win-x64\node.exe" -p "require('node:fs').statSync('D:/MediaManager').dev"
    @{hash=$hash;marker=$marker;dev=$dev} | ConvertTo-Json | Set-Content .runtime/volume.json
}
$expected=Get-Content -Raw .runtime/volume.json | ConvertFrom-Json
if($hash -cne $expected.hash -or (Get-Item -LiteralPath $root).LinkType -or [IO.File]::ReadAllText("$root\.volume") -cne $expected.marker){throw 'Volume mismatch'}
if($Enroll){
    foreach($path in 'Downloads','Downloads\Incomplete','Downloads\Complete','Processing','Quarantine','Library','Library\Movies','Library\TV Shows','Library\Anime Movies','Library\Anime Shows','Library\Comics','Library\Manga','Artwork'){
        $folder=Join-Path $root $path
        if(!(Test-Path -LiteralPath $folder)){New-Item -Type Directory -Path $folder | Out-Null}
        if((Get-Item -LiteralPath $folder).LinkType){throw 'Unsafe path'}
    }
}
'OK'
