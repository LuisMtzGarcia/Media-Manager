[CmdletBinding()]
param()
$ErrorActionPreference='Stop'
Set-Location "$PSScriptRoot\.."
. "$PSScriptRoot\service-recovery.ps1"
Assert-RecoveryRehearsalUnsupported -Script 'prowlarr.ps1' -Reason 'it uses live port 9696; use scripts/service-supervisor.ps1 -Run -DeploymentRoot <rehearsal root> instead'
if(!(Test-Path '.tools/FlareSolverr/flaresolverr/flaresolverr.exe')){& "$PSScriptRoot\flaresolverr-tools.ps1"}
& "$PSScriptRoot\flaresolverr.ps1"
$exePath='.tools/Prowlarr/Prowlarr.Console.exe'
if(!(Test-Path -LiteralPath $exePath -PathType Leaf)){throw 'Run scripts/prowlarr-tools.ps1 first'}
$exe=Get-RecoveryCanonicalPathOrFull $exePath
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
$workingDirectory=Split-Path $exe
$outputLog=Join-Path $folder 'stdout.log'
$errorLog=Join-Path $folder 'stderr.log'
$start={
    Start-RecoveryDetachedProcess -FilePath $exe -Arguments ('-nobrowser -data="'+$folder+'"') -WorkingDirectory $workingDirectory -StandardOutputPath $outputLog -StandardErrorPath $errorLog
}.GetNewClosure()
$apiKey=[string]$xml.ApiKey
$headers=@{'X-Api-Key'=$apiKey}
$probe={
    try{
        $info=Invoke-RestMethod 'http://127.0.0.1:9696/api/v1/system/status' -Headers $headers -TimeoutSec 3 -NoProxy
        if([string]$info.appData -notmatch '[\\/]\.runtime[\\/]indexer$'){
            return @{Status='Fatal';Detail='Prowlarr profile mismatch'}
        }
        if(!$info.version){return @{Status='Retry';Detail='Prowlarr status unavailable'}}
        return $true
    }catch{return $false}
}.GetNewClosure()
$result=Start-RecoveryService -Name 'prowlarr' -Port 9696 -ExpectedPath $exe -RequiredTokens @('-nobrowser', $folder) -PidFile $pidFile -Start $start -Probe $probe -StartupAttempts 45 -StartupDelayMilliseconds 800
try{
    $info=Invoke-RestMethod 'http://127.0.0.1:9696/api/v1/system/status' -Headers $headers -TimeoutSec 15 -NoProxy
    if([string]$info.appData -notmatch '[\\/]\.runtime[\\/]indexer$'){throw 'Prowlarr profile mismatch'}
    $env:PROWLARR_KEY=$xml.ApiKey
    Write-Output ("Private Prowlarr "+$info.version)
}catch{
    if($result.Started){$null=Stop-RecoveryService -ProcessId $result.ProcessId -PidFile $pidFile -ExpectedPath $exe -RequiredTokens @('-nobrowser', $folder) -WaitAttempts 10 -WaitDelayMilliseconds 300}
    throw
}
