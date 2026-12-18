$ErrorActionPreference='Stop'
Set-Location "$PSScriptRoot\.."
& "$PSScriptRoot\volume.ps1"
$exe='C:\Program Files\qBittorrent\qbittorrent.exe'
if(!(Test-Path $exe)){throw 'qBittorrent not installed'}
if((Get-Item $exe).VersionInfo.FileVersion -ne 'v5.0.3'){throw 'Revalidate qBittorrent settings for this version'}
$folder=Join-Path $PWD '.runtime\qbittorrent'
$config=Join-Path $folder 'qBittorrent\config'
$pidFile=Join-Path $folder 'qbittorrent.pid'
$pwFile=Join-Path $folder 'password'
$ini=Join-Path $config 'qBittorrent.ini'
if(!(Test-Path -LiteralPath $config)){New-Item -ItemType Directory -Path $config -Force | Out-Null}
if(!(Test-Path -LiteralPath $ini) -or !(Test-Path -LiteralPath $pwFile)){
    $pw=[Convert]::ToHexString([Security.Cryptography.RandomNumberGenerator]::GetBytes(32)).ToLowerInvariant()
    [IO.File]::WriteAllText($pwFile,$pw)
    $salt=[Security.Cryptography.RandomNumberGenerator]::GetBytes(16)
    $key=[Security.Cryptography.Rfc2898DeriveBytes]::Pbkdf2($pw,$salt,100000,[Security.Cryptography.HashAlgorithmName]::SHA512,64)
    $hash=[Convert]::ToBase64String($salt)+':'+[Convert]::ToBase64String($key)
    @"
[BitTorrent]
Session\Port=6881
Session\DefaultSavePath=D:/MediaManager/Downloads/Incomplete
Session\TempPath=D:/MediaManager/Downloads/Incomplete
Session\TempPathEnabled=false
Session\AddTorrentStopped=false
Session\ShareLimitAction=Stop
[LegalNotice]
Accepted=true
[Network]
PortForwardingEnabled=false
[Preferences]
WebUI\Address=127.0.0.1
WebUI\Enabled=true
WebUI\Port=8081
WebUI\Username=media-manager
WebUI\Password_PBKDF2="@ByteArray($hash)"
WebUI\LocalHostAuth=true
WebUI\UseUPnP=false
General\CheckForUpdates=false
General\StartMinimized=true
AutoRun\Enabled=false
Advanced\RecheckOnCompletion=true
"@ | Set-Content -LiteralPath $ini -Encoding utf8
}
$existing=Get-NetTCPConnection -State Listen -LocalPort 8081 -ErrorAction SilentlyContinue
if(!$existing){
    $proc=Start-Process -FilePath $exe -ArgumentList ('--profile="'+$folder+'" --no-splash --confirm-legal-notice') -WindowStyle Hidden -PassThru
    Set-Content -LiteralPath $pidFile $proc.Id
    for($i=0;$i -lt 40;$i++){
        if($proc.HasExited){throw 'qBittorrent failed to start'}
        Start-Sleep -Milliseconds 600
        $existing=Get-NetTCPConnection -State Listen -LocalPort 8081 -ErrorAction SilentlyContinue
        if($existing){break}
    }
    if(!$existing){
        if(!$proc.HasExited){Stop-Process -Id $proc.Id -Force -ErrorAction SilentlyContinue}
        throw 'qBittorrent startup timeout'
    }
}
$owner=$existing.OwningProcess
if(@($existing | Where-Object {$_.LocalAddress -notin '127.0.0.1','::1'}).Count -or (Get-Process -Id $owner -ErrorAction SilentlyContinue).Path -ne $exe){throw 'Wrong qBittorrent listener'}
if(!(Test-Path -LiteralPath $pidFile) -or [int](Get-Content -LiteralPath $pidFile) -ne $owner){
    if(Test-Path -LiteralPath $pidFile){
        if([int](Get-Content -LiteralPath $pidFile) -ne $owner){throw 'Wrong qBittorrent listener'}
    }else{Set-Content -LiteralPath $pidFile $owner}
}
$origin='http://127.0.0.1:8081'
$pw=(Get-Content -Raw -LiteralPath $pwFile).Trim()
$headers=@{Origin=$origin;Referer="$origin/"}
$ok=Invoke-RestMethod "$origin/api/v2/auth/login" -Method Post -Body @{username='media-manager';password=$pw} -Headers $headers -SessionVariable auth -NoProxy -TimeoutSec 15
if($ok -ne 'Ok.'){throw 'qBittorrent authentication failed'}
$prefs=Invoke-RestMethod "$origin/api/v2/app/preferences" -Headers $headers -WebSession $auth -NoProxy -TimeoutSec 15
$save=[IO.Path]::GetFullPath($prefs.save_path).TrimEnd('\')
if($prefs.autorun_enabled -or $save -ne 'D:\MediaManager\Downloads\Incomplete'){throw 'Unexpected qBittorrent settings'}
$sid=$auth.Cookies.GetCookies([uri]$origin)['SID'].Value
if(!$sid){throw 'qBittorrent session missing'}
$lines=@()
if(Test-Path .env){$lines=@(Get-Content .env | Where-Object {$_ -notmatch '^QBIT_SID='})}
[IO.File]::WriteAllLines("$PWD\.env",@($lines)+@("QBIT_SID=$sid"))
$env:QBIT_SID=$sid
Write-Output ("Private qBittorrent session for "+$prefs.save_path)
