param([switch]$Stop)
$ErrorActionPreference='Stop'
Set-Location "$PSScriptRoot\.."
. "$PSScriptRoot\env.ps1"
$env:Path="$tools\redis\Memurai;$env:Path"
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
if($Stop){
    pg_ctl -D .runtime/pg -m fast -w stop
    if(Test-Path .runtime/redis.pid){
        $process=Get-Process -Id (Get-Content .runtime/redis.pid) -ErrorAction SilentlyContinue
        if($process -and $process.Path -eq "$tools\redis\Memurai\memurai.exe"){memurai-cli -p 16379 shutdown save}
    }
    return
}
New-Item .runtime/queue -Type Directory -Force | Out-Null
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
    pg_ctl -D .runtime/pg -l .runtime/postgres.log -w start
    if($LASTEXITCODE){throw 'postgres failed'}
}
psql -h 127.0.0.1 -p 15432 -U manager -d postgres -w -c 'SELECT version()'
if($LASTEXITCODE){throw 'PostgreSQL unavailable'}
if(!(Test-NetConnection 127.0.0.1 -Port 16379 -InformationLevel Quiet -WarningAction SilentlyContinue)){
    Set-Content .runtime/queue/local.conf @('bind 127.0.0.1','port 16379','protected-mode yes','appendonly yes','maxmemory-policy noeviction',"requirepass $env:REDIS_PASSWORD",'logfile memurai.log') -Encoding ascii
    $proc=Start-Process "$tools\redis\Memurai\memurai.exe" -WorkingDirectory "$PWD\.runtime\queue" -ArgumentList 'local.conf' -WindowStyle Hidden -PassThru
    Set-Content .runtime/redis.pid $proc.Id
    Start-Sleep 2
}
memurai-cli -p 16379 ping
