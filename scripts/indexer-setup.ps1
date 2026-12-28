[CmdletBinding()]
param()
$ErrorActionPreference='Stop'
Set-Location "$PSScriptRoot\.."
if(!(Test-Path '.tools/FlareSolverr/flaresolverr/flaresolverr.exe')){& "$PSScriptRoot\flaresolverr-tools.ps1"}
& "$PSScriptRoot\prowlarr.ps1"
$headers=@{'X-Api-Key'=$env:PROWLARR_KEY}
$base='http://127.0.0.1:9696/api/v1'
$existing=Invoke-RestMethod "$base/indexer" -Headers $headers -NoProxy
$schema=Invoke-RestMethod "$base/indexer/schema" -Headers $headers -NoProxy
$profile=(Invoke-RestMethod "$base/appprofile" -Headers $headers -NoProxy)[0]
if(!$profile.id){throw 'Missing indexer profile'}
$tags=Invoke-RestMethod "$base/tag" -Headers $headers -NoProxy
$tag=@($tags | Where-Object {$_.label -eq 'flaresolverr'})[0]
if(!$tag){
    $tag=Invoke-RestMethod "$base/tag" -Headers $headers -Method Post -Body (@{label='flaresolverr'}|ConvertTo-Json) -ContentType 'application/json' -NoProxy
}
$proxies=@(Invoke-RestMethod "$base/indexerproxy" -Headers $headers -NoProxy)
$proxy=@($proxies | Where-Object {$_.implementation -eq 'FlareSolverr'})[0]
if(!$proxy){
    $definition=@(Invoke-RestMethod "$base/indexerproxy/schema" -Headers $headers -NoProxy | Where-Object {$_.implementation -eq 'FlareSolverr'})[0]
    if(!$definition){throw 'Unexpected FlareSolverr definition'}
    $body=@{name='FlareSolverr';implementation='FlareSolverr';implementationName=$definition.implementationName;configContract=$definition.configContract;infoLink=$definition.infoLink;tags=@($tag.id);fields=@(@{name='host';value='http://127.0.0.1:8191/'},@{name='requestTimeout';value=60})} | ConvertTo-Json -Depth 8
    $proxy=Invoke-RestMethod "$base/indexerproxy" -Headers $headers -Method Post -Body $body -ContentType 'application/json' -NoProxy -TimeoutSec 30
    Write-Output ("Configured FlareSolverr proxy "+$proxy.name)
}elseif(@($proxy.tags) -notcontains $tag.id){
    $settings=$proxy | ConvertTo-Json -Depth 30 | ConvertFrom-Json -AsHashtable
    $settings.tags=@($settings.tags | Where-Object {$_}) + $tag.id
    $proxy=Invoke-RestMethod "$base/indexerproxy/$($proxy.id)" -Headers $headers -Method Put -Body ($settings|ConvertTo-Json -Depth 30) -ContentType 'application/json' -NoProxy -TimeoutSec 30
    Write-Output ("Updated FlareSolverr proxy "+$proxy.name)
}
$source=$schema | Where-Object name -eq 'Nyaa.si'
if(!$source -or $source.indexerUrls[0] -ne 'https://nyaa.si/' -or !$profile.id){throw 'Unexpected indexer definition'}
if(!($existing | Where-Object name -eq 'Nyaa.si')){
    $source.appProfileId=$profile.id
    $source.fields | Where-Object name -eq 'baseUrl' | Add-Member -NotePropertyName value -NotePropertyValue 'https://nyaa.si/' -Force
    $source.fields | Where-Object name -eq 'baseSettings.queryLimit' | Add-Member -NotePropertyName value -NotePropertyValue 30 -Force
    $source.fields | Where-Object name -eq 'prefer_magnet_links' | Add-Member -NotePropertyName value -NotePropertyValue $true -Force
    $body=$source | ConvertTo-Json -Depth 40
    $saved=Invoke-RestMethod "$base/indexer" -Headers $headers -Method Post -Body $body -ContentType 'application/json' -NoProxy -TimeoutSec 45
    Write-Output ("Configured "+$saved.name)
}
$source=$schema | Where-Object name -eq '1337x'
if(!$source -or $source.indexerUrls[0] -ne 'https://1337x.to/'){throw 'Unexpected 1337x definition'}
$existing1337=@($existing | Where-Object name -eq '1337x')[0]
$settings=($existing1337 ?? $source) | ConvertTo-Json -Depth 30 | ConvertFrom-Json -AsHashtable
$settings.appProfileId=$profile.id
$settings.enable=$true
if(@($settings.tags) -notcontains $tag.id){$settings.tags=@($settings.tags | Where-Object {$_}) + $tag.id}
foreach($field in $settings.fields){
    if($field.name -eq 'baseUrl' -and !$field.value){$field.value='https://1337x.to/'}
    if($field.name -eq 'baseSettings.queryLimit'){$field.value=1000}
    if($field.name -eq 'baseSettings.queryTimeout' -and !$field.value){$field.value=60}
    if($field.name -eq 'primarydownloadlink' -and !$field.value){$field.value=1}
}
if(!$existing1337){
    $saved=Invoke-RestMethod "$base/indexer" -Headers $headers -Method Post -Body ($settings|ConvertTo-Json -Depth 30) -ContentType 'application/json' -NoProxy -TimeoutSec 120
    Write-Output ("Configured "+$saved.name+" with FlareSolverr")
    $indexerId=$saved.id
}else{
    $indexerId=$existing1337.id
    $saved=Invoke-RestMethod "$base/indexer/$indexerId" -Headers $headers -Method Put -Body ($settings|ConvertTo-Json -Depth 30) -ContentType 'application/json' -NoProxy -TimeoutSec 120
    Write-Output ("Updated "+$saved.name+" with FlareSolverr")
}
Start-Sleep -Seconds 3
$hits=Invoke-RestMethod "$base/search?query=Frieren&categories=5070&limit=30" -Headers $headers -NoProxy -TimeoutSec 45
Write-Output ("Search results "+@($hits).Count)
if(@($hits).Count){$hits[0].PSObject.Properties.Name -join ', '}
$probe=[uri]::EscapeDataString('Big Buck Bunny')
$results=Invoke-RestMethod "$base/search?query=$probe&indexerIds=$indexerId&limit=10" -Headers $headers -NoProxy -TimeoutSec 180
Write-Output ("1337x results "+@($results).Count)
if(!@($results).Count){throw '1337x search returned no results'}
