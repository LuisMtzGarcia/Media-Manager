$ErrorActionPreference='Stop'
Set-Location "$PSScriptRoot\.."
. "$PSScriptRoot\service-recovery.ps1"
$exePath='.tools/FlareSolverr/flaresolverr/flaresolverr.exe'
if(!(Test-Path -LiteralPath $exePath -PathType Leaf)){throw 'Run scripts/flaresolverr-tools.ps1 first'}
$exe=(Resolve-Path -LiteralPath $exePath).Path
$folder=Join-Path $PWD '.runtime\flaresolverr'
$pidFile=Join-Path $folder 'flaresolverr.pid'
if(!(Test-Path -LiteralPath $folder)){New-Item -ItemType Directory -Path $folder | Out-Null}
$outputLog=Join-Path $folder 'flaresolverr.log'
$errorLog=Join-Path $folder 'flaresolverr-error.log'
$workingDirectory=Split-Path $exe
$start={
    $env:HOST='127.0.0.1'
    $env:PORT='8191'
    $env:LOG_LEVEL='info'
    try{
        Start-Process -FilePath $exe -WorkingDirectory $workingDirectory -WindowStyle Hidden -PassThru -RedirectStandardOutput $outputLog -RedirectStandardError $errorLog
    }finally{
        Remove-Item Env:HOST -ErrorAction SilentlyContinue
        Remove-Item Env:PORT -ErrorAction SilentlyContinue
        Remove-Item Env:LOG_LEVEL -ErrorAction SilentlyContinue
    }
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
