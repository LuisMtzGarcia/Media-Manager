$ErrorActionPreference='Stop'
Set-Location "$PSScriptRoot\.."
if(!(Test-Path '.tools/FlareSolverr/flaresolverr/flaresolverr.exe')){& "$PSScriptRoot\flaresolverr-tools.ps1"}
& "$PSScriptRoot\flaresolverr.ps1"
$exe=(Resolve-Path '.tools/Prowlarr/Prowlarr.Console.exe').Path
$folder=Join-Path $PWD '.runtime\indexer'
$pidFile=Join-Path $folder 'profile.pid'
$cfg=Join-Path $folder 'config.xml'
if(!(Test-Path -LiteralPath $folder)){
    New-Item -ItemType Directory -Path $folder | Out-Null
    $secret=[Convert]::ToHexString([Security.Cryptography.RandomNumberGenerator]::GetBytes(16)).ToLowerInvariant()
    @"
<Config>
  <BindAddress>127.0.0.1</BindAddress>
  <Port>9696</Port>
  <EnableSsl>False</EnableSsl>
  <ApiKey>$secret</ApiKey>
  <LaunchBrowser>False</LaunchBrowser>
  <AuthenticationMethod>Forms</AuthenticationMethod>
  <AuthenticationRequired>Enabled</AuthenticationRequired>
  <AnalyticsEnabled>False</AnalyticsEnabled>
  <UpdateAutomatically>False</UpdateAutomatically>
  <LogLevel>warn</LogLevel>
</Config>
"@ | Set-Content -LiteralPath $cfg -Encoding utf8
}
$xml=([xml](Get-Content -Raw -LiteralPath $cfg)).Config
if($xml.BindAddress -ne '127.0.0.1' -or $xml.Port -ne '9696' -or $xml.ApiKey -notmatch '^[a-f0-9]{32}$' -or $xml.AuthenticationMethod -ne 'Forms' -or $xml.AuthenticationRequired -ne 'Enabled'){throw 'Check private indexer settings'}
$existing=Get-NetTCPConnection -State Listen -LocalPort 9696 -ErrorAction SilentlyContinue
if(!$existing){
    $proc=Start-Process -FilePath $exe -ArgumentList ('-nobrowser -data="'+$folder+'"') -WindowStyle Hidden -WorkingDirectory (Split-Path $exe) -PassThru -RedirectStandardOutput "$folder\stdout.log" -RedirectStandardError "$folder\stderr.log"
    Set-Content -LiteralPath $pidFile $proc.Id
    for($i=0;$i -lt 30;$i++){
        if($proc.HasExited){throw 'Prowlarr failed to start'}
        Start-Sleep -Milliseconds 800
        $existing=Get-NetTCPConnection -State Listen -LocalPort 9696 -ErrorAction SilentlyContinue
        if($existing){break}
    }
}
$listener=Get-Process -Id $existing.OwningProcess -ErrorAction SilentlyContinue
if(!$existing -or @($existing | Where-Object {$_.LocalAddress -notin '127.0.0.1','::1'}).Count -or $existing.OwningProcess -ne [int](Get-Content -LiteralPath $pidFile) -or !$listener -or $listener.Path -notmatch '\.tools[\\/]Prowlarr[\\/]Prowlarr\.Console\.exe$'){throw 'Wrong indexer listener'}
$headers=@{'X-Api-Key'=$xml.ApiKey}
$info=Invoke-RestMethod 'http://127.0.0.1:9696/api/v1/system/status' -Headers $headers -TimeoutSec 15 -NoProxy
if($info.appData -notmatch '[\\/]\.runtime[\\/]indexer$'){throw 'Prowlarr profile mismatch'}
$env:PROWLARR_KEY=$xml.ApiKey
Write-Output ("Private Prowlarr "+$info.version)
