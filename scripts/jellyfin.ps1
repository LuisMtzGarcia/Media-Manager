[CmdletBinding()]
param()
$ErrorActionPreference='Stop'
Set-Location "$PSScriptRoot\.."
. "$PSScriptRoot\service-recovery.ps1"
Assert-RecoveryRehearsalUnsupported -Script 'jellyfin.ps1' -Reason 'it uses live port 18096; use scripts/service-supervisor.ps1 -Run -DeploymentRoot <rehearsal root> instead'
& "$PSScriptRoot\volume.ps1"
New-Item -Type Directory -Force .runtime/jellyfin/config | Out-Null
if(!(Test-Path .runtime/jellyfin/config/network.xml)){
Set-Content .runtime/jellyfin/config/network.xml @'
<NetworkConfiguration>
  <InternalHttpPort>18096</InternalHttpPort>
  <PublicHttpPort>18096</PublicHttpPort>
  <EnableRemoteAccess>false</EnableRemoteAccess>
  <EnableIPv6>false</EnableIPv6>
  <EnableUPnP>false</EnableUPnP>
  <AutoDiscovery>false</AutoDiscovery>
  <LocalNetworkAddresses><string>127.0.0.1</string><string>192.168.1.108</string></LocalNetworkAddresses>
</NetworkConfiguration>
'@
}
if(!(Get-NetTCPConnection -LocalPort 18096 -State Listen -ErrorAction SilentlyContinue)){
    $proc=Start-Process "$PWD\.tools\jellyfin\jellyfin.exe" -WorkingDirectory "$PWD\.tools\jellyfin" -ArgumentList '--datadir "../../.runtime/jellyfin" --configdir "../../.runtime/jellyfin/config" --cachedir "D:\MediaManager\Processing\JellyfinCache" --webdir "jellyfin-web" --ffmpeg "ffmpeg.exe" --nonetchange' -WindowStyle Hidden -RedirectStandardOutput "$PWD\.runtime\jellyfin.log" -RedirectStandardError "$PWD\.runtime\jellyfin-error.log" -PassThru
    Set-Content .runtime/jellyfin.pid $proc.Id
    for($i=0;$i -lt 30;$i++){
        Start-Sleep 1
        if($proc.HasExited){throw 'Startup failed'}
        $ports=Get-NetTCPConnection -State Listen -OwningProcess $proc.Id -ErrorAction SilentlyContinue
        if($ports){
            if($ports | Where-Object { $_.LocalPort -ne 18096 -or $_.LocalAddress -notin @('127.0.0.1','192.168.1.108') }){
                if((Test-RecoveryRehearsalMode) -and (Test-RecoveryProcessOwnsLivePort -ProcessId $proc.Id -GetListeners ${function:Get-RecoveryNativeListeners})){
                    throw 'Rehearsal mode refuses to stop Jellyfin on a live port'
                }
                Stop-Process -InputObject $proc
                throw 'Unexpected binding, shut down this new instance'
            }
            break
        }
    }
}
Get-NetTCPConnection -LocalPort 18096 -State Listen | Select-Object LocalAddress,LocalPort
