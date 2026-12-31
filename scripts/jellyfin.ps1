[CmdletBinding()]
param()
$ErrorActionPreference='Stop'
Set-Location "$PSScriptRoot\.."
. "$PSScriptRoot\service-recovery.ps1"
Assert-RecoveryRehearsalUnsupported -Script 'jellyfin.ps1' -Reason 'it uses live port 18096; use scripts/service-supervisor.ps1 -Run -DeploymentRoot <rehearsal root> instead'
. "$PSScriptRoot\jellyfin-network.ps1"
& "$PSScriptRoot\volume.ps1"
New-Item -Type Directory -Force .runtime/jellyfin/config | Out-Null
$lanAddress=Get-JellyfinLanAddress -RepositoryRoot $PWD -EnvironmentValue $env:JELLYFIN_LAN_ADDRESS
$allowed=@(Get-JellyfinAllowedAddresses -LanAddress $lanAddress)
$configPath=Join-Path $PWD '.runtime/jellyfin/config/network.xml'
$null=Sync-JellyfinNetworkConfiguration -Path $configPath -AllowedAddresses $allowed
function Get-JellyfinListeners {
    return @(Get-NetTCPConnection -LocalPort 18096 -State Listen -ErrorAction SilentlyContinue)
}
function Assert-JellyfinListeners {
    param([Parameter(Mandatory=$true)][object[]]$Listeners)
    foreach($listener in $Listeners){
        if($listener.LocalPort -ne 18096 -or $listener.LocalAddress -notin $allowed){
            throw ("Unexpected Jellyfin listener {0}:{1}; configured addresses: {2}" -f $listener.LocalAddress,$listener.LocalPort,($allowed -join ', '))
        }
    }
}
function Test-JellyfinListenersComplete {
    param([Parameter(Mandatory=$true)][object[]]$Listeners)
    $actual=@($Listeners | ForEach-Object { [string]$_.LocalAddress } | Sort-Object -Unique)
    foreach($address in $allowed){
        if($actual -notcontains $address){return $false}
    }
    return $true
}
$listeners=@(Get-JellyfinListeners)
if(!$listeners){
    $proc=Start-Process "$PWD\.tools\jellyfin\jellyfin.exe" -WorkingDirectory "$PWD\.tools\jellyfin" -ArgumentList '--datadir "../../.runtime/jellyfin" --configdir "../../.runtime/jellyfin/config" --cachedir "D:\MediaManager\Processing\JellyfinCache" --webdir "jellyfin-web" --ffmpeg "ffmpeg.exe" --nonetchange' -WindowStyle Hidden -RedirectStandardOutput "$PWD\.runtime\jellyfin.log" -RedirectStandardError "$PWD\.runtime\jellyfin-error.log" -PassThru
    Set-Content .runtime/jellyfin.pid $proc.Id
    $ready=$false
    for($i=0;$i -lt 30;$i++){
        Start-Sleep 1
        if($proc.HasExited){throw 'Startup failed'}
        $ports=@(Get-NetTCPConnection -State Listen -OwningProcess $proc.Id -ErrorAction SilentlyContinue)
        if($ports){
            try{Assert-JellyfinListeners -Listeners $ports}catch{
                if((Test-RecoveryRehearsalMode) -and (Test-RecoveryProcessOwnsLivePort -ProcessId $proc.Id -GetListeners ${function:Get-RecoveryNativeListeners})){
                    throw 'Rehearsal mode refuses to stop Jellyfin on a live port'
                }
                Stop-Process -InputObject $proc -ErrorAction SilentlyContinue
                throw
            }
            if(Test-JellyfinListenersComplete -Listeners $ports){$ready=$true;break}
        }
    }
    if(!$ready){
        if((Test-RecoveryRehearsalMode) -and (Test-RecoveryProcessOwnsLivePort -ProcessId $proc.Id -GetListeners ${function:Get-RecoveryNativeListeners})){
            throw 'Rehearsal mode refuses to stop Jellyfin on a live port'
        }
        Stop-Process -InputObject $proc -ErrorAction SilentlyContinue
        throw 'Jellyfin did not bind all configured addresses'
    }
}else{
    Assert-JellyfinListeners -Listeners $listeners
    if(!(Test-JellyfinListenersComplete -Listeners $listeners)){
        throw 'Jellyfin is not listening on all configured addresses; restart Jellyfin to apply network.xml'
    }
}
Get-JellyfinListeners | Select-Object LocalAddress,LocalPort
