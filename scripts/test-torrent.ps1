# Only for an isolated test with generated data. No public swarm or trackers.
[CmdletBinding()]
param()
$ErrorActionPreference='Stop'
Set-Location "$PSScriptRoot\.."
. "$PSScriptRoot\env.ps1"
& "$PSScriptRoot\volume.ps1"
$exe='C:\Program Files\qBittorrent\qbittorrent.exe'
if((Get-Item $exe).VersionInfo.FileVersion -ne 'v5.0.3'){throw 'Revalidate isolated profile settings for this version'}
if((Get-Process qbittorrent -ErrorAction SilentlyContinue) -or (Get-NetTCPConnection -State Listen -LocalPort 8081,57321 -ErrorAction SilentlyContinue)){throw 'Existing process or port. Leave it alone.'}
$dir=New-Item -ItemType Directory -Path (Join-Path $PWD ('.runtime\torrent-test-'+[guid]::NewGuid().ToString('N')))
$config=New-Item -ItemType Directory -Path "$dir\qBittorrent\config"
$pw=[Convert]::ToHexString([Security.Cryptography.RandomNumberGenerator]::GetBytes(32))
$salt=[Security.Cryptography.RandomNumberGenerator]::GetBytes(16)
$key=[Security.Cryptography.Rfc2898DeriveBytes]::Pbkdf2($pw,$salt,100000,[Security.Cryptography.HashAlgorithmName]::SHA512,64)
$hash=[Convert]::ToBase64String($salt)+':'+[Convert]::ToBase64String($key)
@"
[BitTorrent]
Session\InterfaceAddress=127.0.0.1
Session\Port=57321
Session\DHTEnabled=false
Session\LSDEnabled=false
Session\PeXEnabled=false
Session\DefaultSavePath=D:/MediaManager/Downloads/Incomplete
Session\TempPath=D:/MediaManager/Downloads/Incomplete
Session\TempPathEnabled=false
[Network]
PortForwardingEnabled=false
[Preferences]
Advanced\RecheckOnCompletion=true
General\CheckForUpdates=false
General\StartMinimized=true
WebUI\Address=127.0.0.1
WebUI\Enabled=true
WebUI\Port=8081
WebUI\Username=test
WebUI\Password_PBKDF2="@ByteArray($hash)"
WebUI\LocalHostAuth=true
WebUI\UseUPnP=false
"@ | Set-Content -LiteralPath "$config\qBittorrent.ini" -Encoding utf8
$origin='http://127.0.0.1:8081'
# Upstream notice describes upload responsibility. This test uses original private files only.
$proc=Start-Process -FilePath $exe -ArgumentList ('--profile="'+$dir+'" --no-splash --confirm-legal-notice') -PassThru -WindowStyle Hidden
try{
    for($i=0;$i -lt 20;$i++){
        if($proc.HasExited){throw 'Test profile failed to start'}
        Start-Sleep -Milliseconds 600
        $ports=@(Get-NetTCPConnection -State Listen -OwningProcess $proc.Id -ErrorAction SilentlyContinue)
        if($ports | Where-Object {$_.LocalAddress -notin '127.0.0.1','::1'}){throw 'Unexpected local binding'}
        if($ports.LocalPort -contains 8081 -and $ports.LocalPort -contains 57321){break}
    }
    if($ports.LocalPort -notcontains 8081 -or $ports.LocalPort -notcontains 57321){throw 'Test listener unavailable'}
    $headers=@{Origin=$origin;Referer="$origin/"}
    $ok=Invoke-RestMethod "$origin/api/v2/auth/login" -Method Post -Body @{username='test';password=$pw} -Headers $headers -SessionVariable auth -NoProxy
    if($ok -ne 'Ok.'){throw 'Test authentication failed'}
    $env:QBIT_SID=$auth.Cookies.GetCookies([uri]$origin)['SID'].Value
    $prefs=Invoke-RestMethod "$origin/api/v2/app/preferences" -Headers $headers -WebSession $auth -NoProxy
    $prefs | Select-Object current_interface_address,dht,pex,lsd,upnp,autorun_enabled,save_path | Format-List
    if($prefs.dht -or $prefs.pex -or $prefs.lsd -or $prefs.upnp -or $prefs.autorun_enabled -or $prefs.current_interface_address -ne '127.0.0.1'){throw 'Unsafe test client settings'}
    node --env-file=.env --test dist/tests/torrent.isolated.js
    if($LASTEXITCODE){throw 'Isolated torrent test failed'}
}finally{
    $env:QBIT_SID=$null
    if(!$proc.HasExited -and $auth){
        try{Invoke-RestMethod "$origin/api/v2/app/shutdown" -Method Post -Headers $headers -WebSession $auth -NoProxy -TimeoutSec 5 | Out-Null}catch{}
        $null=$proc.WaitForExit(7000)
    }
    if(!$proc.HasExited -and $proc.Path -eq $exe){Stop-Process -InputObject $proc}
}
