[CmdletBinding()]
param()
$ErrorActionPreference='Stop'
Set-Location "$PSScriptRoot\.."
. "$PSScriptRoot\service-recovery.ps1"
Assert-RecoveryRehearsalUnsupported -Script 'qbittorrent.ps1' -Reason 'it uses live port 8081; use scripts/service-supervisor.ps1 -Run -DeploymentRoot <rehearsal root> instead'
& "$PSScriptRoot\volume.ps1" | Out-Null
$exe='C:\Program Files\qBittorrent\qbittorrent.exe'
if(!(Test-Path -LiteralPath $exe -PathType Leaf)){throw 'qBittorrent not installed'}
if((Get-Item $exe).VersionInfo.FileVersion -ne 'v5.0.3'){throw 'Revalidate qBittorrent settings for this version'}
$exe=(Get-RecoveryCanonicalPath -Path $exe)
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
$origin='http://127.0.0.1:8081'
$headers=@{Origin=$origin;Referer="$origin/"}
$probe={
    try{
        $pw=(Get-Content -Raw -LiteralPath $pwFile).Trim()
        $ok=Invoke-RestMethod "$origin/api/v2/auth/login" -Method Post -Body @{username='media-manager';password=$pw} -Headers $headers -SessionVariable probeAuth -NoProxy -TimeoutSec 5
        if($ok -ne 'Ok.'){return @{Status='Retry';Detail='qBittorrent authentication failed'}}
        $prefs=Invoke-RestMethod "$origin/api/v2/app/preferences" -Headers $headers -WebSession $probeAuth -NoProxy -TimeoutSec 5
        $save=[IO.Path]::GetFullPath($prefs.save_path).TrimEnd('\')
        if($prefs.autorun_enabled -or $save -ne 'D:\MediaManager\Downloads\Incomplete'){
            return @{Status='Fatal';Detail='Unexpected qBittorrent settings'}
        }
        return $true
    }catch{return $false}
}.GetNewClosure()
$start={
    Start-RecoveryDetachedProcess -FilePath $exe -Arguments ('--profile="'+$folder+'" --no-splash --confirm-legal-notice') -WorkingDirectory $PWD.Path
}.GetNewClosure()
$result=Start-RecoveryService -Name 'qbittorrent' -Port 8081 -ExpectedPath $exe -RequiredTokens @('--profile=', $folder, '--confirm-legal-notice') -PidFile $pidFile -Start $start -Probe $probe -StartupAttempts 40 -StartupDelayMilliseconds 600
try{
    $pw=(Get-Content -Raw -LiteralPath $pwFile).Trim()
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
}catch{
    if($result.Started){$null=Stop-RecoveryService -ProcessId $result.ProcessId -PidFile $pidFile -ExpectedPath $exe -RequiredTokens @('--profile=', $folder, '--confirm-legal-notice') -WaitAttempts 10 -WaitDelayMilliseconds 300}
    throw
}
