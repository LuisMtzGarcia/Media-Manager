[CmdletBinding()]
param([switch]$Stop)
$ErrorActionPreference='Stop'
Set-Location "$PSScriptRoot\.."
. "$PSScriptRoot\env.ps1"
. "$PSScriptRoot\service-recovery.ps1"
$env:Path="$tools\redis\Memurai;$env:Path"
$memurai=Join-Path $tools 'redis\Memurai\memurai.exe'
function New-LocalSecret { [Convert]::ToHexString([Security.Cryptography.RandomNumberGenerator]::GetBytes(32)) }
if(!(Test-Path .env)){
    if($Stop -or (Test-Path .runtime\pg)){throw 'Missing local credentials'}
    [IO.File]::WriteAllLines("$PWD\.env", @("PGPASSWORD=$(New-LocalSecret)","REDIS_PASSWORD=$(New-LocalSecret)","DASHBOARD_TOKEN=$(New-LocalSecret)"))
}
if(!$Stop -and !(Select-String -LiteralPath .env -Pattern '^OPERATOR_TOKEN=' -Quiet)){
    [IO.File]::AppendAllText("$PWD\.env", "`nOPERATOR_TOKEN=$(New-LocalSecret)`n")
}
foreach($line in Get-Content .env){
    if($line -match '^(PGPASSWORD|REDIS_PASSWORD)=([a-fA-F0-9]{64})$'){Set-Item "Env:$($Matches[1])" $Matches[2]}
}
if(!$env:PGPASSWORD -or !$env:REDIS_PASSWORD){throw 'Missing database configuration'}
$env:REDISCLI_AUTH=$env:REDIS_PASSWORD
$redisPidFile=Join-Path $PWD '.runtime\redis.pid'
if($Stop){
    if(Test-Path .runtime/pg/PG_VERSION){
        pg_ctl -D .runtime/pg status | Out-Null
        if(!$LASTEXITCODE){
            pg_ctl -D .runtime/pg -m fast -w stop
            if($LASTEXITCODE){throw 'postgres failed to stop'}
        }
    }
    if(Test-Path -LiteralPath $memurai -PathType Leaf){
        $redisExeStop=(Resolve-Path -LiteralPath $memurai).Path
        $redisProcessId=$null
        $pidInfo=Read-RecoveryPidFile -Path $redisPidFile
        if($pidInfo.Valid){
            $tracked=Get-RecoveryNativeProcessInfo $pidInfo.Value
            if(Test-RecoveryProcessIdentity -Process $tracked -ExpectedPath $redisExeStop -RequiredTokens @('local.conf')){$redisProcessId=$pidInfo.Value}
        }
        if($null -eq $redisProcessId){
            $listeners=@(Get-RecoveryNativeListeners 16379 | Where-Object { $null -ne $_ })
            $status=Get-RecoveryListenerStatus $listeners
            if($status.Present -and $status.ValidLoopback -and $status.OwnerIds.Count -eq 1){
                $ownerId=[int]$status.OwnerIds[0]
                $owner=Get-RecoveryNativeProcessInfo $ownerId
                if(Test-RecoveryProcessIdentity -Process $owner -ExpectedPath $redisExeStop -RequiredTokens @('local.conf')){$redisProcessId=$ownerId}
            }
        }
        if($null -ne $redisProcessId){
            & memurai-cli -p 16379 shutdown save | Out-Null
            $getProcessInfo=${function:Get-RecoveryNativeProcessInfo}
            $testIdentity=${function:Test-RecoveryProcessIdentity}
            $stopCheck={
                param($attempt)
                $now=& $getProcessInfo $redisProcessId
                return ($null -eq $now -or -not (& $testIdentity -Process $now -ExpectedPath $redisExeStop -RequiredTokens @('local.conf')))
            }.GetNewClosure()
            $wait=Wait-RecoveryCondition -Attempts 25 -DelayMilliseconds 200 -Check $stopCheck
            if(!$wait.Ready){
                $null=Stop-RecoveryService -ProcessId $redisProcessId -PidFile $redisPidFile -ExpectedPath $redisExeStop -RequiredTokens @('local.conf') -WaitAttempts 10 -WaitDelayMilliseconds 200
            }else{
                Remove-RecoveryPidFileIfMatch -Path $redisPidFile -ProcessId $redisProcessId
            }
        }
    }
    return
}
New-Item .runtime/queue -Type Directory -Force | Out-Null
$deploymentRoot=Get-RecoveryCanonicalPathOrFull $PWD.Path
$pgCtlPath=Get-RecoveryCanonicalPathOrFull (Join-Path $tools 'pgsql\bin\pg_ctl.exe')
if(!(Test-Path .runtime/pg/PG_VERSION)){
    Set-Content .runtime/init.password $env:PGPASSWORD -Encoding ascii
    try {
        initdb -D .runtime/pg --auth=scram-sha-256 --pwfile=.runtime/init.password -U manager --locale=C -E UTF8
        if($LASTEXITCODE){throw 'initdb failed'}
    } finally {Clear-Content -LiteralPath .runtime/init.password}
    Add-Content .runtime/pg/postgresql.conf "listen_addresses='127.0.0.1'"
    Add-Content .runtime/pg/postgresql.conf 'port=15432'
}
pg_ctl -D .runtime/pg status | Out-Null
if($LASTEXITCODE){
    $pgData=Join-Path $deploymentRoot '.runtime\pg'
    $pgLog=Join-Path $deploymentRoot '.runtime\postgres.log'
    $null=Start-RecoveryDetachedProcess -FilePath $pgCtlPath -Arguments ('-D '+(ConvertTo-RecoveryWindowsArgument $pgData)+' -l '+(ConvertTo-RecoveryWindowsArgument $pgLog)+' -w start') -WorkingDirectory $deploymentRoot
}
$pgCheck={
    param($attempt)
    try{
        & psql -h 127.0.0.1 -p 15432 -U manager -d postgres -w -c 'SELECT version()' *> $null
        return ($LASTEXITCODE -eq 0)
    }catch{return $false}
}.GetNewClosure()
$pgWait=Wait-RecoveryCondition -Attempts 10 -DelayMilliseconds 500 -Check $pgCheck
if(!$pgWait.Ready){throw 'PostgreSQL unavailable'}
if(!(Test-Path -LiteralPath $memurai -PathType Leaf)){throw 'Run scripts/services.ps1 first'}
$redisExe=Get-RecoveryCanonicalPathOrFull $memurai
$queueDir=Join-Path $PWD '.runtime\queue'
$localConf=Join-Path $queueDir 'local.conf'
$redisPassword=$env:REDIS_PASSWORD
$startRedis={
    Set-Content -LiteralPath $localConf @('bind 127.0.0.1','port 16379','protected-mode yes','appendonly yes','maxmemory-policy noeviction',("requirepass "+$redisPassword),'logfile memurai.log') -Encoding ascii
    Start-RecoveryDetachedProcess -FilePath $redisExe -Arguments 'local.conf' -WorkingDirectory $queueDir
}.GetNewClosure()
$redisProbe={
    try{
        $output=@(& memurai-cli -p 16379 ping 2>$null)
        if($LASTEXITCODE -ne 0){return $false}
        return (($output -join ' ').Trim() -eq 'PONG')
    }catch{return $false}
}.GetNewClosure()
$result=Start-RecoveryService -Name 'redis' -Port 16379 -ExpectedPath $redisExe -RequiredTokens @('local.conf') -PidFile $redisPidFile -Start $startRedis -Probe $redisProbe -StartupAttempts 15 -StartupDelayMilliseconds 500
$pong=@(& memurai-cli -p 16379 ping 2>$null)
if($LASTEXITCODE -or (($pong -join ' ').Trim() -ne 'PONG')){
    if($result.Started){$null=Stop-RecoveryService -ProcessId $result.ProcessId -PidFile $redisPidFile -ExpectedPath $redisExe -RequiredTokens @('local.conf') -WaitAttempts 10 -WaitDelayMilliseconds 200}
    throw 'Redis unavailable'
}
Write-Output 'PONG'
