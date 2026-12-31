[CmdletBinding()]
param()
$ErrorActionPreference='Stop'
function Get-JellyfinManagedLibraries {
    param([string]$LibraryRoot='D:\MediaManager\Library')
    $root=([string]$LibraryRoot).Trim().TrimEnd([char[]]@('\','/'))
    return @(
        [pscustomobject]@{Name='Movies';CollectionType='movies';Path=(Join-Path $root 'Movies')}
        [pscustomobject]@{Name='TV Shows';CollectionType='tvshows';Path=(Join-Path $root 'TV Shows')}
        [pscustomobject]@{Name='Anime Movies';CollectionType='movies';Path=(Join-Path $root 'Anime Movies')}
        [pscustomobject]@{Name='Anime Shows';CollectionType='tvshows';Path=(Join-Path $root 'Anime Shows')}
    )
}
function Get-JellyfinLibraryState {
    param($Libraries,[string]$LibraryRoot='D:\MediaManager\Library')
    $expected=@(Get-JellyfinManagedLibraries -LibraryRoot $LibraryRoot)
    $problems=@()
    $missing=@()
    $seen=@{}
    foreach($library in @($Libraries)){
        if($null -eq $library){continue}
        $name=[string]$library.Name
        $match=$expected | Where-Object { $_.Name -ieq $name } | Select-Object -First 1
        if($null -eq $match){
            $problems+="Unexpected Jellyfin library: $name"
            continue
        }
        if($seen.ContainsKey($match.Name)){
            $problems+="Duplicate Jellyfin library: $name"
            continue
        }
        $seen[$match.Name]=$true
        $locations=@($library.Locations | Where-Object { $null -ne $_ } | ForEach-Object { ([string]$_).Trim().TrimEnd([char[]]@('\','/')) })
        if($locations.Count -ne 1 -or -not [string]::Equals($locations[0],$match.Path,[StringComparison]::OrdinalIgnoreCase)){
            $problems+="Unsafe Jellyfin library root: $name"
        }
        $collection=$library.PSObject.Properties['CollectionType']
        if($null -ne $collection -and -not [string]::IsNullOrWhiteSpace([string]$collection.Value) -and -not [string]::Equals([string]$collection.Value,$match.CollectionType,[StringComparison]::OrdinalIgnoreCase)){
            $problems+="Unsafe Jellyfin library type: $name"
        }
        $options=$library.LibraryOptions
        if($null -ne $options){
            $watch=$options.PSObject.Properties['EnableRealtimeMonitor']
            if($null -ne $watch -and [bool]$watch.Value){
                $problems+="Unsafe Jellyfin library watch setting: $name"
            }
        }
    }
    foreach($item in $expected){
        if(-not $seen.ContainsKey($item.Name)){ $missing+=$item.Name }
    }
    return [pscustomobject]@{
        Problems=@($problems)
        Missing=@($missing)
        Safe=($problems.Count -eq 0)
        Complete=(($problems.Count -eq 0) -and ($missing.Count -eq 0))
    }
}
if($MyInvocation.InvocationName -eq '.'){ return }
Set-Location "$PSScriptRoot\.."
. "$PSScriptRoot\service-recovery.ps1"
Assert-RecoveryRehearsalUnsupported -Script 'setup-jellyfin.ps1' -Reason 'it uses live port 18096; use scripts/service-supervisor.ps1 -Run -DeploymentRoot <rehearsal root> instead'
. "$PSScriptRoot\jellyfin-network.ps1"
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
$libs=@(Invoke-RestMethod "$j/Library/VirtualFolders" -Headers $h)
$state=Get-JellyfinLibraryState -Libraries $libs
if($state.Problems.Count -gt 0){throw ('Unsafe Jellyfin libraries: '+($state.Problems -join '; '))}
foreach($entry in @(Get-JellyfinManagedLibraries)){
    if($entry.Name -notin $state.Missing){continue}
    $type=$entry.CollectionType
    $path=[Uri]::EscapeDataString($entry.Path)
    $slug=[Uri]::EscapeDataString($entry.Name)
    Invoke-LibraryPost "Library/VirtualFolders?name=$slug&collectionType=$type&paths=$path&refreshLibrary=false" @{LibraryOptions=@{EnableRealtimeMonitor=$false;EnableInternetProviders=$false;AutomaticRefreshIntervalDays=0;EnableChapterImageExtraction=$false;EnableTrickplayImageExtraction=$false;EnableLUFSScan=$false}} | Out-Null
}
$libs=@(Invoke-RestMethod "$j/Library/VirtualFolders" -Headers $h)
$final=Get-JellyfinLibraryState -Libraries $libs
if($final.Problems.Count -gt 0){throw ('Unsafe Jellyfin libraries: '+($final.Problems -join '; '))}
if($final.Missing.Count -gt 0){throw ('Jellyfin libraries missing: '+($final.Missing -join ', '))}
if(!(Get-Content .env | Where-Object {$_ -like 'JELLY_KEY=*'})){
    Invoke-LibraryPost 'Auth/Keys?app=MediaManager' @{} | Out-Null
    $keys=(Invoke-RestMethod "$j/Auth/Keys" -Headers $h).Items
    $key=($keys | Where-Object AppName -EQ 'MediaManager' | Select-Object -First 1).AccessToken
    if(!$key){throw 'API key unavailable'}
    Add-Content .env "JELLY_KEY=$key"
}
(Invoke-RestMethod "$j/Library/VirtualFolders" -Headers $h) | Select-Object Name,Locations,@{n='Watch';e={$_.LibraryOptions.EnableRealtimeMonitor}} | Format-Table
