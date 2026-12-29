[CmdletBinding()]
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
Assert-RecoveryRehearsalUnsupported -Script 'start.ps1' -Reason 'it uses live ports 3210, 3220, 4173, 18096, 25601 and 8081; use scripts/service-supervisor.ps1 -Run -DeploymentRoot <rehearsal root> instead'
if($WaitForVolumeSeconds -lt 0 -or $WaitForVolumeSeconds -gt 86400){throw 'WaitForVolumeSeconds must be between 0 and 86400'}
if($StartupLockTimeoutSeconds -lt 0 -or $StartupLockTimeoutSeconds -gt 3600){throw 'StartupLockTimeoutSeconds must be between 0 and 3600'}
$currentDeploymentRoot=Get-RecoveryCanonicalPath -Path (Join-Path $PSScriptRoot '..')
if($Build -and (Split-Path -Leaf (Split-Path -Parent $currentDeploymentRoot)) -ieq '.data' -and (Test-Path -LiteralPath (Get-RecoveryDeploymentManifestFile -DeploymentRoot $currentDeploymentRoot) -PathType Leaf)){throw 'Refusing to build into a pinned snapshot; build a new snapshot and re-pin.'}
$pinnedDeploymentRoot=Resolve-RecoveryPinnedSnapshotRoot -RepositoryRoot $currentDeploymentRoot
if(-not (Test-RecoveryPathEqual $pinnedDeploymentRoot $currentDeploymentRoot)){
    if($Build){throw 'Refusing to build into a pinned snapshot; build a new snapshot and re-pin.'}
    $snapshotStart=Join-Path (Join-Path $pinnedDeploymentRoot 'scripts') 'start.ps1'
    if(-not (Test-Path -LiteralPath $snapshotStart -PathType Leaf)){throw "Pinned deployment root is missing scripts\start.ps1: $pinnedDeploymentRoot"}
    & $snapshotStart -Build:$Build -IncludeKomgaRelay:$IncludeKomgaRelay -WaitForVolumeSeconds $WaitForVolumeSeconds -StartupLockTimeoutSeconds $StartupLockTimeoutSeconds
    return
}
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
    $deploymentRoot=Get-RecoveryCanonicalPath -Path (Join-Path $PSScriptRoot '..')
    $stoppedMarker=Join-Path $deploymentRoot '.runtime\service-supervision.stopped'
    if(Test-Path -LiteralPath $stoppedMarker -PathType Leaf){Remove-Item -LiteralPath $stoppedMarker -Force}
    $apiLaunchIdentity=Get-RecoveryDeploymentLaunchIdentity -RepositoryRoot $deploymentRoot -Role 'api'
    $workerLaunchIdentity=Get-RecoveryDeploymentLaunchIdentity -RepositoryRoot $deploymentRoot -Role 'worker'
    $node=$apiLaunchIdentity.NodePath
    $candidateProcesses=@(Get-RecoveryNativeCandidateProcesses -ExpectedPath $node)
    Assert-RecoveryDeploymentRoleAvailable -Candidates $candidateProcesses -ExpectedPath $node -EntryPath $apiLaunchIdentity.EntryPath -Role 'api' -LaunchArguments $apiLaunchIdentity.LaunchArguments -LegacyArguments $apiLaunchIdentity.LegacyArguments -DeploymentRoot $deploymentRoot
    Assert-RecoveryDeploymentRoleAvailable -Candidates $candidateProcesses -ExpectedPath $node -EntryPath $workerLaunchIdentity.EntryPath -Role 'worker' -LaunchArguments $workerLaunchIdentity.LaunchArguments -LegacyArguments $workerLaunchIdentity.LegacyArguments -DeploymentRoot $deploymentRoot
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
    function Start-ManagerProcess([string]$Name,[string]$Arguments,[scriptblock]$Probe=$null,[int]$Port=0,[int]$Attempts=30,[int]$DelayMilliseconds=500,[int]$ConsecutiveSuccesses=1,[scriptblock]$Matcher=$null,[string[]]$AllowedListenerAddresses=@('127.0.0.1','::1')){
        $nodeSource=$node
        $argumentsCopy=$Arguments
        $workingDirectory=$PWD.Path
        $pidFile=Join-Path $PWD ".runtime\$Name.pid"
        $outputLog=Join-Path $PWD ".runtime\$Name.log"
        $errorLog=Join-Path $PWD ".runtime\$Name-error.log"
        $start={ Start-RecoveryDetachedProcess -FilePath $nodeSource -Arguments $argumentsCopy -WorkingDirectory $workingDirectory -StandardOutputPath $outputLog -StandardErrorPath $errorLog }.GetNewClosure()
        return Start-RecoveryService -Name $Name -Port $Port -ExpectedPath $nodeSource -RequiredTokens @($argumentsCopy) -PidFile $pidFile -Start $start -Probe $Probe -StartupAttempts $Attempts -StartupDelayMilliseconds $DelayMilliseconds -ConsecutiveSuccesses $ConsecutiveSuccesses -ProcessMatcher $Matcher -AllowedListenerAddresses $AllowedListenerAddresses
    }
    $studiesArguments='node_modules/vite/bin/vite.js preview web --outDir ../dist/studies --host 127.0.0.1 --port 4173 --strictPort'
    $studiesMatcher=({ param($Process) Test-RecoveryCommandLineSuffix -CommandLine ([string](Get-RecoveryField $Process 'CommandLine')) -Suffix $studiesArguments }).GetNewClosure()
    $studiesProbe={ Test-RecoveryHttpStatus -Url 'http://127.0.0.1:4173/' -AllowedStatusCodes @(200) -TimeoutSeconds 3 }
    $null=Start-ManagerProcess -Name 'studies' -Arguments $studiesArguments -Probe $studiesProbe -Port 4173 -Attempts 45 -DelayMilliseconds 750 -Matcher $studiesMatcher
    $apiMatcher=({ param($Process) Test-RecoveryCommandLineSuffix -CommandLine ([string](Get-RecoveryField $Process 'CommandLine')) -Suffix $apiLaunchIdentity.LaunchArguments }).GetNewClosure()
    $apiProbe={ Test-RecoveryHttpStatus -Url 'http://127.0.0.1:3210/v1/diagnostics' -AllowedStatusCodes @(200,401) -TimeoutSeconds 3 }
    $candidateProcesses=@(Get-RecoveryNativeCandidateProcesses -ExpectedPath $node)
    Assert-RecoveryDeploymentRoleAvailable -Candidates $candidateProcesses -ExpectedPath $node -EntryPath $apiLaunchIdentity.EntryPath -Role 'api' -LaunchArguments $apiLaunchIdentity.LaunchArguments -LegacyArguments $apiLaunchIdentity.LegacyArguments -DeploymentRoot $deploymentRoot
    $null=Start-ManagerProcess -Name 'api' -Arguments $apiLaunchIdentity.LaunchArguments -Probe $apiProbe -Port 3210 -Attempts 40 -DelayMilliseconds 500 -Matcher $apiMatcher
    & "$PSScriptRoot\komga.ps1"
    & "$PSScriptRoot\setup-komga.ps1"
    & "$PSScriptRoot\jellyfin.ps1"
    $ready=Wait-RecoveryHttp -Url 'http://127.0.0.1:18096/health' -AllowedStatusCodes @(200) -Attempts 60 -DelayMilliseconds 1000 -TimeoutSeconds 3
    if(!$ready.Ready){throw 'Timeout for http://127.0.0.1:18096/health'}
    if(!(Get-Content .env | Where-Object {$_ -like 'JELLY_KEY=*'})){& "$PSScriptRoot\setup-jellyfin.ps1"}
    & "$PSScriptRoot\qbittorrent.ps1"
    if($IncludeKomgaRelay){& "$PSScriptRoot\komga-relay.ps1"}
    # Legacy relative launch tokens --env-file=.env dist/apps/manager/main.js worker are upgraded to absolute deployment-root identity via Get-RecoveryDeploymentLaunchIdentity.
    $workerMatcher=({ param($Process) Test-RecoveryCommandLineSuffix -CommandLine ([string](Get-RecoveryField $Process 'CommandLine')) -Suffix $workerLaunchIdentity.LaunchArguments }).GetNewClosure()
    $candidateProcesses=@(Get-RecoveryNativeCandidateProcesses -ExpectedPath $node)
    Assert-RecoveryDeploymentRoleAvailable -Candidates $candidateProcesses -ExpectedPath $node -EntryPath $workerLaunchIdentity.EntryPath -Role 'worker' -LaunchArguments $workerLaunchIdentity.LaunchArguments -LegacyArguments $workerLaunchIdentity.LegacyArguments -DeploymentRoot $deploymentRoot
    $null=Start-ManagerProcess -Name 'worker' -Arguments $workerLaunchIdentity.LaunchArguments -Probe $null -Port 0 -Attempts 5 -DelayMilliseconds 600 -ConsecutiveSuccesses 3 -Matcher $workerMatcher
    if(Test-RecoveryWebChatConfigured -DeploymentRoot $deploymentRoot){
        try{
            if(-not (Test-RecoveryWebChatSupported -DeploymentRoot $deploymentRoot)){throw 'This snapshot does not include the web chat server'}
            $webChatLaunchIdentity=Get-RecoveryDeploymentLaunchIdentity -RepositoryRoot $deploymentRoot -Role 'web-chat'
            $candidateProcesses=@(Get-RecoveryNativeCandidateProcesses -ExpectedPath $node)
            Assert-RecoveryDeploymentRoleAvailable -Candidates $candidateProcesses -ExpectedPath $node -EntryPath $webChatLaunchIdentity.EntryPath -Role 'web-chat' -LaunchArguments $webChatLaunchIdentity.LaunchArguments -LegacyArguments $webChatLaunchIdentity.LegacyArguments -DeploymentRoot $deploymentRoot
            $webChatMatcher=({ param($Process) Test-RecoveryCommandLineSuffix -CommandLine ([string](Get-RecoveryField $Process 'CommandLine')) -Suffix $webChatLaunchIdentity.LaunchArguments }).GetNewClosure()
            $webChatProbe={ Test-RecoveryHttpStatus -Url 'http://127.0.0.1:3220/healthz' -AllowedStatusCodes @(200) -TimeoutSeconds 3 }
            $null=Start-ManagerProcess -Name 'web-chat' -Arguments $webChatLaunchIdentity.LaunchArguments -Probe $webChatProbe -Port 3220 -Attempts 30 -DelayMilliseconds 500 -Matcher $webChatMatcher -AllowedListenerAddresses @('127.0.0.1')
            Write-Output 'Web chat loopback http://127.0.0.1:3220'
        }catch{
            $webChatError=[string]$_.Exception.Message
            Write-Warning ("Web chat did not start: "+$webChatError+" API and worker continue without it.")
            Write-Output ("Web chat not started: "+$webChatError+" (API and worker continue).")
        }
    }else{
        $webChatPidFile=Join-Path $deploymentRoot '.runtime\web-chat.pid'
        try{
            $webChatStop=Stop-RecoveryDisabledWebChat -DeploymentRoot $deploymentRoot -PidFile $webChatPidFile -Port 3220
            if($webChatStop.Status -eq 'Stopped'){
                Write-Output ("Web chat stopped (WEB_CHAT_ORIGIN is not configured): PID "+[int]$webChatStop.ProcessId)
            }elseif($webChatStop.Status -eq 'Preserved'){
                Write-Warning ("Web chat not stopped: "+[string]$webChatStop.Detail+". Preserving existing process.")
                Write-Output ("Web chat not stopped: "+[string]$webChatStop.Detail+" (WEB_CHAT_ORIGIN is not configured; preserving existing process).")
            }else{
                Write-Output 'Web chat not started: WEB_CHAT_ORIGIN is not configured.'
            }
        }catch{
            $webChatStopError=[string]$_.Exception.Message
            Write-Warning ("Web chat not stopped: "+$webChatStopError+". Preserving existing process.")
            Write-Output ("Web chat not stopped: "+$webChatStopError+" (WEB_CHAT_ORIGIN is not configured; preserving existing process).")
        }
    }
    node --env-file=.env dist/apps/manager/main.js diag health
    if($LASTEXITCODE){throw 'Health check failed'}
    Write-Output 'Start a local conversation with .\mm.ps1'
    Write-Output 'Mock studies http://127.0.0.1:4173'
}finally{
    Exit-RecoveryLock -Mutex $startupLock
}
