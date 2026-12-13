$ErrorActionPreference='Stop'
Set-Location "$PSScriptRoot\.."
& "$PSScriptRoot\prowlarr.ps1"
$headers=@{'X-Api-Key'=$env:PROWLARR_KEY}
$base='http://127.0.0.1:9696/api/v1'
$existing=Invoke-RestMethod "$base/indexer" -Headers $headers -NoProxy
$schema=Invoke-RestMethod "$base/indexer/schema" -Headers $headers -NoProxy
$profile=(Invoke-RestMethod "$base/appprofile" -Headers $headers -NoProxy)[0]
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
Start-Sleep -Seconds 6
$hits=Invoke-RestMethod "$base/search?query=Frieren&categories=5070&limit=30" -Headers $headers -NoProxy -TimeoutSec 45
Write-Output ("Search results "+@($hits).Count)
if(@($hits).Count){$hits[0].PSObject.Properties.Name -join ', '}
