$ErrorActionPreference='Stop'
Set-Location "$PSScriptRoot\.."
$exe=(Resolve-Path '.tools/FlareSolverr/flaresolverr/flaresolverr.exe').Path
$folder=Join-Path $PWD '.runtime\flaresolverr'
$pidFile=Join-Path $folder 'flaresolverr.pid'
if(!(Test-Path -LiteralPath $folder)){New-Item -ItemType Directory -Path $folder | Out-Null}
$existing=Get-NetTCPConnection -State Listen -LocalPort 8191 -ErrorAction SilentlyContinue
if(!$existing){
    $env:HOST='127.0.0.1'
    $env:PORT='8191'
    $env:LOG_LEVEL='info'
    try {
        $proc=Start-Process -FilePath $exe -WorkingDirectory (Split-Path $exe) -WindowStyle Hidden -PassThru -RedirectStandardOutput "$folder\flaresolverr.log" -RedirectStandardError "$folder\flaresolverr-error.log"
    } finally {
        Remove-Item Env:HOST -ErrorAction SilentlyContinue
        Remove-Item Env:PORT -ErrorAction SilentlyContinue
        Remove-Item Env:LOG_LEVEL -ErrorAction SilentlyContinue
    }
    Set-Content -LiteralPath $pidFile $proc.Id
    for($i=0;$i -lt 75;$i++){
        if($proc.HasExited){throw 'FlareSolverr failed to start'}
        Start-Sleep -Milliseconds 800
        $existing=Get-NetTCPConnection -State Listen -LocalPort 8191 -ErrorAction SilentlyContinue
        if($existing){break}
    }
    if(!$existing){
        if(!$proc.HasExited){Stop-Process -Id $proc.Id -Force -ErrorAction SilentlyContinue}
        throw 'FlareSolverr startup timeout'
    }
}
$listener=Get-Process -Id $existing.OwningProcess -ErrorAction SilentlyContinue
if(!$existing -or @($existing | Where-Object {$_.LocalAddress -notin '127.0.0.1','::1'}).Count -or !$listener -or $listener.Path -notmatch '\.tools[\\/]FlareSolverr[\\/]flaresolverr[\\/]flaresolverr\.exe$' -or $existing.OwningProcess -ne [int](Get-Content -LiteralPath $pidFile)){throw 'Wrong FlareSolverr listener'}
$body=@{cmd='sessions.list'} | ConvertTo-Json
$info=Invoke-RestMethod 'http://127.0.0.1:8191/v1' -Method Post -ContentType 'application/json' -Body $body -NoProxy -TimeoutSec 15
if($info.status -ne 'ok'){throw 'FlareSolverr unavailable'}
Write-Output ("Private FlareSolverr "+$info.version)
