param(
    [switch]$Build,
    [switch]$IncludeKomgaRelay,
    [int]$WaitForVolumeSeconds=0,
    [int]$StartupLockTimeoutSeconds=120
)
$ErrorActionPreference='Stop'
Set-Location "$PSScriptRoot\.."
. "$PSScriptRoot\env.ps1"
. "$PSScriptRoot\service-recovery.ps1"
if($WaitForVolumeSeconds -lt 0 -or $WaitForVolumeSeconds -gt 86400){throw 'WaitForVolumeSeconds must be between 0 and 86400'}
if($StartupLockTimeoutSeconds -lt 0 -or $StartupLockTimeoutSeconds -gt 3600){throw 'StartupLockTimeoutSeconds must be between 0 and 3600'}
$startupLock=Enter-RecoveryLock -Name 'startup' -TimeoutMilliseconds ($StartupLockTimeoutSeconds*1000)
if($null -eq $startupLock){throw 'Another Media Manager startup is already in progress'}
try{
    if($WaitForVolumeSeconds -gt 0){
        $scriptsRoot=$PSScriptRoot
        $volumeVerify={ & (Join-Path $scriptsRoot 'volume.ps1') | Out-Null }.GetNewClosure()
        $volumeWait=Wait-RecoveryVolume -Verify $volumeVerify -WaitSeconds $WaitForVolumeSeconds -IntervalSeconds 5
        if(!$volumeWait.Ready){throw "Storage volume not verified after $WaitForVolumeSeconds seconds: $($volumeWait.Detail)"}
    }else{
        & "$PSScriptRoot\volume.ps1" | Out-Null
    }
    $node=(Get-Command node.exe).Source
    if($Build -or !(Test-Path dist/apps/manager/main.js)){
        pnpm.cmd build
        if($LASTEXITCODE){throw 'Build failed'}
    }
    if($Build -or !(Test-Path dist/studies/index.html)){
        pnpm.cmd studies:build
        if($LASTEXITCODE){throw 'Studies build failed'}
    }
    & "$PSScriptRoot\infra.ps1"
    if(Test-Path .runtime/indexer/config.xml){& "$PSScriptRoot\prowlarr.ps1"}
    node --env-file=.env dist/apps/manager/main.js migrate
    if($LASTEXITCODE){throw 'Migration failed'}
    New-Item -ItemType Directory -Force .runtime | Out-Null
    function Start-ManagerProcess([string]$Name,[string]$Arguments,[scriptblock]$Probe=$null,[int]$Port=0,[int]$Attempts=30,[int]$DelayMilliseconds=500,[int]$ConsecutiveSuccesses=1){
        $nodeSource=$node
        $argumentsCopy=$Arguments
        $workingDirectory=$PWD.Path
        $pidFile=Join-Path $PWD ".runtime\$Name.pid"
        $outputLog=Join-Path $PWD ".runtime\$Name.log"
        $errorLog=Join-Path $PWD ".runtime\$Name-error.log"
        $start={ Start-Process -FilePath $nodeSource -ArgumentList $argumentsCopy -WorkingDirectory $workingDirectory -WindowStyle Hidden -RedirectStandardOutput $outputLog -RedirectStandardError $errorLog -PassThru }.GetNewClosure()
        return Start-RecoveryService -Name $Name -Port $Port -ExpectedPath $nodeSource -RequiredTokens @($argumentsCopy) -PidFile $pidFile -Start $start -Probe $Probe -StartupAttempts $Attempts -StartupDelayMilliseconds $DelayMilliseconds -ConsecutiveSuccesses $ConsecutiveSuccesses
    }
    $studiesProbe={ Test-RecoveryHttpStatus -Url 'http://127.0.0.1:4173/' -AllowedStatusCodes @(200) -TimeoutSeconds 3 }
    $null=Start-ManagerProcess -Name 'studies' -Arguments 'node_modules/vite/bin/vite.js preview web --outDir ../dist/studies --host 127.0.0.1 --port 4173 --strictPort' -Probe $studiesProbe -Port 4173 -Attempts 45 -DelayMilliseconds 750
    $apiProbe={ Test-RecoveryHttpStatus -Url 'http://127.0.0.1:3210/v1/diagnostics' -AllowedStatusCodes @(200,401) -TimeoutSeconds 3 }
    $null=Start-ManagerProcess -Name 'api' -Arguments '--env-file=.env dist/apps/manager/main.js api' -Probe $apiProbe -Port 3210 -Attempts 40 -DelayMilliseconds 500
    & "$PSScriptRoot\komga.ps1"
    & "$PSScriptRoot\setup-komga.ps1"
    & "$PSScriptRoot\jellyfin.ps1"
    $ready=Wait-RecoveryHttp -Url 'http://127.0.0.1:18096/health' -AllowedStatusCodes @(200) -Attempts 60 -DelayMilliseconds 1000 -TimeoutSeconds 3
    if(!$ready.Ready){throw 'Timeout for http://127.0.0.1:18096/health'}
    if(!(Get-Content .env | Where-Object {$_ -like 'JELLY_KEY=*'})){& "$PSScriptRoot\setup-jellyfin.ps1"}
    & "$PSScriptRoot\qbittorrent.ps1"
    if($IncludeKomgaRelay){& "$PSScriptRoot\komga-relay.ps1"}
    $null=Start-ManagerProcess -Name 'worker' -Arguments '--env-file=.env dist/apps/manager/main.js worker' -Probe $null -Port 0 -Attempts 5 -DelayMilliseconds 600 -ConsecutiveSuccesses 3
    node --env-file=.env dist/apps/manager/main.js diag health
    if($LASTEXITCODE){throw 'Health check failed'}
    Write-Output 'Start a local conversation with .\mm.ps1'
    Write-Output 'Mock studies http://127.0.0.1:4173'
}finally{
    Exit-RecoveryLock -Mutex $startupLock
}
