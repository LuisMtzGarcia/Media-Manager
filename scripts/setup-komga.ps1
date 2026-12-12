$ErrorActionPreference='Stop'
Set-Location "$PSScriptRoot\.."
& "$PSScriptRoot\volume.ps1"
$listener=Get-NetTCPConnection -LocalPort 25601 -State Listen
if($listener.LocalAddress -ne '127.0.0.1' -or $listener.OwningProcess -ne (Get-Content .runtime/komga.pid)){throw 'Unexpected server'}
$base='http://127.0.0.1:25601/api/v1'
$email='manager@localhost.invalid'
$secret=(Get-Content .env | Where-Object {$_ -like 'KOMGA_PASSWORD=*'}) -replace '^KOMGA_PASSWORD=',''
if(!(Invoke-RestMethod "$base/claim").isClaimed){
    if(!$secret){
        $secret=[Convert]::ToHexString([Security.Cryptography.RandomNumberGenerator]::GetBytes(24))
        Add-Content .env "KOMGA_PASSWORD=$secret"
    }
    Invoke-RestMethod "$base/claim" -Method Post -Headers @{'X-Komga-Email'=$email;'X-Komga-Password'=$secret} | Out-Null
}
$headers=@{Authorization='Basic '+[Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes($email+':'+$secret))}
$libs=Invoke-RestMethod "$base/libraries" -Headers $headers
foreach($name in 'Comics','Manga'){
    if($name -notin $libs.name){
        $body=@{name=$name;root="D:\MediaManager\Library\$name";scanInterval='DISABLED';scanOnStartup=$false;emptyTrashAfterScan=$false;convertToCbz=$false;repairExtensions=$false;importComicInfoBook=$true;importComicInfoSeries=$true;importLocalArtwork=$true;scanCbx=$true;scanPdf=$false;scanEpub=$false;hashFiles=$true;importComicInfoSeriesAppendVolume=$false}
        Invoke-RestMethod "$base/libraries" -Headers $headers -Method Post -ContentType 'application/json' -Body ($body|ConvertTo-Json) | Out-Null
    }
}
(Invoke-RestMethod "$base/libraries" -Headers $headers) | Select-Object name,root,scanInterval,scanOnStartup,emptyTrashAfterScan | Format-Table
