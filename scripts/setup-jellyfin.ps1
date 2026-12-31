[CmdletBinding()]
param()
$ErrorActionPreference='Stop'
Set-Location "$PSScriptRoot\.."
. "$PSScriptRoot\service-recovery.ps1"
. "$PSScriptRoot\jellyfin-network.ps1"
Assert-RecoveryRehearsalUnsupported -Script 'setup-jellyfin.ps1' -Reason 'it uses live port 18096; use scripts/service-supervisor.ps1 -Run -DeploymentRoot <rehearsal root> instead'
& "$PSScriptRoot\volume.ps1" | Out-Null
$jellyfinPath=Join-Path $PWD '.tools\jellyfin\jellyfin.exe'
if(!(Test-Path -LiteralPath $jellyfinPath -PathType Leaf)){throw 'Unexpected server'}
$jellyfinPath=Get-RecoveryCanonicalPathOrFull $jellyfinPath
$jellyfinAllowed=@(Get-JellyfinAllowedAddresses -LanAddress (Get-JellyfinLanAddress -RepositoryRoot $PWD -EnvironmentValue $env:JELLYFIN_LAN_ADDRESS))
try{
    $null=Assert-RecoveryServiceListener -Name 'Jellyfin' -Port 18096 -PidFile (Join-Path $PWD '.runtime\jellyfin.pid') -ExpectedPath $jellyfinPath -RequiredTokens @('--datadir','--configdir','--nonetchange') -AllowedListenerAddresses $jellyfinAllowed
}catch{throw 'Unexpected server'}
$j='http://127.0.0.1:18096'
$h=@{Authorization='MediaBrowser Client="MediaManager", Device="Local", DeviceId="mm-dev", Version="1.0"'}
function Invoke-LibraryPost($path,$data){
    Invoke-RestMethod "$j/$path" -Method Post -ContentType 'application/json' -Headers $h -Body ($data|ConvertTo-Json -Depth 32 -Compress)
}
$secret=(Get-Content .env | Where-Object {$_ -like 'JELLY_PASSWORD=*'}) -replace '^JELLY_PASSWORD=',''
if(!(Invoke-RestMethod "$j/System/Info/Public").StartupWizardCompleted){
    if(!$secret){
        $secret=[Convert]::ToHexString([Security.Cryptography.RandomNumberGenerator]::GetBytes(24))
        Add-Content .env "JELLY_PASSWORD=$secret"
    }
    Invoke-LibraryPost 'Startup/Configuration' @{ServerName='Media Manager';UICulture='en-US';MetadataCountryCode='MX';PreferredMetadataLanguage='en'} | Out-Null
    Invoke-RestMethod "$j/Startup/User" -Headers $h | Out-Null
    Invoke-LibraryPost 'Startup/User' @{Name='manager';Password=$secret} | Out-Null
    Invoke-LibraryPost 'Startup/RemoteAccess' @{EnableRemoteAccess=$false;EnableAutomaticPortMapping=$false} | Out-Null
    Invoke-LibraryPost 'Startup/Complete' @{} | Out-Null
}
$auth=Invoke-LibraryPost 'Users/AuthenticateByName' @{Username='manager';Pw=$secret}
$h.Authorization+=', Token="'+$auth.AccessToken+'"'
$config=Invoke-RestMethod "$j/System/Configuration" -Headers $h
New-Item -ItemType Directory -Force 'D:\MediaManager\Artwork\Jellyfin' | Out-Null
$config.MetadataPath='D:\MediaManager\Artwork\Jellyfin'
Invoke-LibraryPost 'System/Configuration' $config | Out-Null
$tasks=Invoke-RestMethod "$j/ScheduledTasks" -Headers $h
foreach($task in $tasks){
    if($task.Key -match 'RefreshLibrary|ScanMediaLibrary'){
        Invoke-RestMethod "$j/ScheduledTasks/$($task.Id)/Triggers" -Headers $h -ContentType 'application/json' -Method Post -Body '[]' | Out-Null
    }
}
$tasks=Invoke-RestMethod "$j/ScheduledTasks" -Headers $h
$scan=$tasks | Where-Object Key -Match 'RefreshLibrary|ScanMediaLibrary'
if(!$scan -or $scan.Triggers.Count){throw 'Scan schedule unsafe'}
$libs=Invoke-RestMethod "$j/Library/VirtualFolders" -Headers $h
foreach($name in 'Movies','TV Shows','Anime Movies','Anime Shows'){
    $type=if($name.EndsWith('Movies')){'movies'}else{'tvshows'}
    $path=[Uri]::EscapeDataString("D:\MediaManager\Library\$name")
    $slug=[Uri]::EscapeDataString($name)
    if($name -notin $libs.Name){
        Invoke-LibraryPost "Library/VirtualFolders?name=$slug&collectionType=$type&paths=$path&refreshLibrary=false" @{LibraryOptions=@{EnableRealtimeMonitor=$false;EnableInternetProviders=$false;AutomaticRefreshIntervalDays=0;EnableChapterImageExtraction=$false;EnableTrickplayImageExtraction=$false;EnableLUFSScan=$false}} | Out-Null
    }
}
if(!(Get-Content .env | Where-Object {$_ -like 'JELLY_KEY=*'})){
    Invoke-LibraryPost 'Auth/Keys?app=MediaManager' @{} | Out-Null
    $keys=(Invoke-RestMethod "$j/Auth/Keys" -Headers $h).Items
    $key=($keys | Where-Object AppName -EQ 'MediaManager' | Select-Object -First 1).AccessToken
    if(!$key){throw 'API key unavailable'}
    Add-Content .env "JELLY_KEY=$key"
}
(Invoke-RestMethod "$j/Library/VirtualFolders" -Headers $h) | Select-Object Name,Locations,@{n='Watch';e={$_.LibraryOptions.EnableRealtimeMonitor}} | Format-Table
