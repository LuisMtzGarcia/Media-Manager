[CmdletBinding()]
param()
$ErrorActionPreference='Stop'
Set-Location "$PSScriptRoot\.."
. "$PSScriptRoot\service-recovery.ps1"
Assert-RecoveryRehearsalUnsupported -Script 'setup-komga.ps1' -Reason 'it uses live port 25601; use scripts/service-supervisor.ps1 -Run -DeploymentRoot <rehearsal root> instead'
. "$PSScriptRoot\device-setup.ps1"
& "$PSScriptRoot\volume.ps1" | Out-Null
$javaPath=Join-Path $PWD '.tools\java\bin\java.exe'
if(!(Test-Path -LiteralPath $javaPath -PathType Leaf)){throw 'Unexpected server'}
$javaPath=(Resolve-Path -LiteralPath $javaPath).Path
$relayNode=Join-Path $PWD '.tools\node-v24.24.0-win-x64\node.exe'
if(Test-Path -LiteralPath $relayNode -PathType Leaf){$relayNode=(Resolve-Path -LiteralPath $relayNode).Path}
$adapters=New-KomgaListenerAdapters -GetAllListeners ${function:Get-RecoveryNativeListeners} -GetProcess ${function:Get-RecoveryNativeProcessInfo} -ExpectedNodePath $relayNode
try{
    $null=Assert-RecoveryServiceListener -Name 'Komga' -Port 25601 -PidFile (Join-Path $PWD '.runtime\komga.pid') -ExpectedPath $javaPath -RequiredTokens @('komga.jar','--server.port=25601') -Adapters $adapters -RequirePidMatch
}catch{throw 'Unexpected server'}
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
