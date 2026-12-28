[CmdletBinding()]
param()
$ErrorActionPreference='Stop'
Set-Location "$PSScriptRoot\.."
. "$PSScriptRoot\service-recovery.ps1"
Assert-RecoveryRehearsalUnsupported -Script 'flaresolverr.ps1' -Reason 'it uses live port 8191; use scripts/service-supervisor.ps1 -Run -DeploymentRoot <rehearsal root> instead'
$exePath='.tools/FlareSolverr/flaresolverr/flaresolverr.exe'
if(!(Test-Path -LiteralPath $exePath -PathType Leaf)){throw 'Run scripts/flaresolverr-tools.ps1 first'}
$exe=Get-RecoveryCanonicalPathOrFull $exePath
$folder=Join-Path $PWD '.runtime\flaresolverr'
$pidFile=Join-Path $folder 'flaresolverr.pid'
if(!(Test-Path -LiteralPath $folder)){New-Item -ItemType Directory -Path $folder | Out-Null}
$outputLog=Join-Path $folder 'flaresolverr.log'
$errorLog=Join-Path $folder 'flaresolverr-error.log'
$workingDirectory=Split-Path $exe
$start={
    Start-RecoveryDetachedProcess -FilePath $exe -WorkingDirectory $workingDirectory -Environment @{HOST='127.0.0.1';PORT='8191';LOG_LEVEL='info'} -StandardOutputPath $outputLog -StandardErrorPath $errorLog
}.GetNewClosure()
$probe={
    try{
        $body=@{cmd='sessions.list'} | ConvertTo-Json
        $info=Invoke-RestMethod 'http://127.0.0.1:8191/v1' -Method Post -ContentType 'application/json' -Body $body -NoProxy -TimeoutSec 3
        if($info.status -eq 'ok'){return $true}
        return @{Status='Retry';Detail='FlareSolverr unavailable'}
    }catch{return $false}
}.GetNewClosure()
$result=Start-RecoveryService -Name 'flaresolverr' -Port 8191 -ExpectedPath $exe -RequiredTokens @() -PidFile $pidFile -Start $start -Probe $probe -StartupAttempts 60 -StartupDelayMilliseconds 800
try{
    $body=@{cmd='sessions.list'} | ConvertTo-Json
    $info=Invoke-RestMethod 'http://127.0.0.1:8191/v1' -Method Post -ContentType 'application/json' -Body $body -NoProxy -TimeoutSec 15
    if($info.status -ne 'ok'){throw 'FlareSolverr unavailable'}
    Write-Output ("Private FlareSolverr "+$info.version)
}catch{
    if($result.Started){$null=Stop-RecoveryService -ProcessId $result.ProcessId -PidFile $pidFile -ExpectedPath $exe -RequiredTokens @() -WaitAttempts 10 -WaitDelayMilliseconds 300}
    throw
}
